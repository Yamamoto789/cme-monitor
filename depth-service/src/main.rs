mod book;
use axum::{
    extract::{Query, Request, State},
    http::{header, StatusCode},
    middleware::{self, Next},
    response::{Html, IntoResponse, Response},
    routing::get,
    Json, Router,
};
use book::{Book, Diff, ROW};
use futures_util::StreamExt;
use rusqlite::{params, Connection};
use serde::Deserialize;
use std::{
    net::SocketAddr,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::time::{sleep, timeout, timeout_at, Instant};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;
const DAY: i64 = 86400000;
fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}
#[derive(Clone)]
struct App {
    db: Arc<Mutex<Connection>>,
    html: Arc<String>,
    status: Arc<Mutex<&'static str>>,
    port: u16,
}
fn init(db: &Connection) -> Result<()> {
    db.execute_batch(
        "PRAGMA journal_mode=WAL;
         CREATE TABLE IF NOT EXISTS btcusdt_usdm (
             second INTEGER PRIMARY KEY,
             ms INTEGER NOT NULL,
             data BLOB NOT NULL CHECK(length(data)=1032)
         );
         CREATE INDEX IF NOT EXISTS btcusdt_ms ON btcusdt_usdm(ms);",
    )?;
    prune(db)?;
    Ok(())
}
fn prune(db: &Connection) -> Result<()> {
    db.execute("DELETE FROM btcusdt_usdm WHERE ms<?", [now() - DAY])?;
    Ok(())
}
fn save(app: &App, ms: i64, row: Vec<u8>) -> Result<()> {
    let db = app.db.lock().unwrap();
    let tx = db.unchecked_transaction()?;
    tx.execute(
        "INSERT INTO btcusdt_usdm(second, ms, data) VALUES(?,?,?)
         ON CONFLICT(second) DO NOTHING",
        params![ms / 1000, ms, row],
    )?;
    prune(&tx)?;
    tx.commit()?;
    Ok(())
}
#[derive(Deserialize)]
struct Range {
    from: i64,
    to: i64,
}
async fn depth(State(app): State<App>, Query(r): Query<Range>) -> Response {
    if r.from < 0 || r.to <= r.from || r.to - r.from > 3600000 {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let result = tokio::task::spawn_blocking(move || -> Result<Vec<u8>> {
        let db = app.db.lock().unwrap();
        let mut stmt =
            db.prepare("SELECT data FROM btcusdt_usdm WHERE ms>=? AND ms<? ORDER BY ms")?;
        let mut rows = stmt.query(params![r.from.max(now() - DAY), r.to])?;
        let mut data = Vec::new();
        while let Some(row) = rows.next()? {
            let bytes = row.get_ref(0)?.as_blob()?;
            if bytes.len() != ROW {
                return Err("invalid row".into());
            }
            data.extend(bytes)
        }
        Ok(data)
    })
    .await;
    match result {
        Ok(Ok(data)) => (
            [
                (header::CONTENT_TYPE, "application/octet-stream"),
                (header::CACHE_CONTROL, "no-store"),
            ],
            data,
        )
            .into_response(),
        _ => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}
async fn health(State(app): State<App>) -> Response {
    let result = tokio::task::spawn_blocking(move || -> Result<_> {
        let db = app.db.lock().unwrap();
        let (count, first, last): (i64, Option<i64>, Option<i64>) = db.query_row(
            "SELECT count(*), min(ms), max(ms) FROM btcusdt_usdm WHERE ms>=?",
            [now() - DAY],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        Ok(serde_json::json!({
            "symbol": "BTCUSDT", "market": "USD-M perpetual",
            "status": *app.status.lock().unwrap(),
            "rows": count, "first_ms": first, "last_ms": last
        }))
    })
    .await;
    match result {
        Ok(Ok(v)) => ([(header::CACHE_CONTROL, "no-store")], Json(v)).into_response(),
        _ => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}
async fn host(State(app): State<App>, req: Request, next: Next) -> Response {
    let host = req
        .headers()
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if !["localhost", "127.0.0.1"]
        .iter()
        .any(|h| host == format!("{h}:{}", app.port) || app.port == 80 && host == *h)
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    next.run(req).await
}
async fn session(app: &App, client: &reqwest::Client) -> Result<()> {
    use tokio_tungstenite::tungstenite::Message;
    let (mut ws, _) = timeout(
        Duration::from_secs(12),
        tokio_tungstenite::connect_async("wss://fstream.binance.com/public/ws/btcusdt@depth@100ms"),
    )
    .await??;
    let read = async |ws: &mut tokio_tungstenite::WebSocketStream<_>| -> Result<Diff> {
        loop {
            match ws.next().await.ok_or("socket ended")?? {
                Message::Text(t) => return Ok(serde_json::from_str(&t)?),
                Message::Close(_) => return Err("socket closed".into()),
                _ => continue,
            }
        }
    };
    let mut pending = vec![timeout(Duration::from_secs(5), read(&mut ws)).await??];
    let snapshot = async {
        let response = client
            .get("https://fapi.binance.com/fapi/v1/depth?symbol=BTCUSDT&limit=1000")
            .send()
            .await?
            .error_for_status()?
            .bytes()
            .await?;
        Ok::<_, Box<dyn std::error::Error + Send + Sync>>(serde_json::from_slice(&response)?)
    };
    tokio::pin!(snapshot);
    let mut book = loop {
        tokio::select! {
            result=&mut snapshot=>break Book::new(result?)?,
            result=read(&mut ws)=>{if pending.len()>=4096{return Err("sync buffer full".into())}pending.push(result?)}
        }
    };
    // Replay in arrival order. Only advancing events keep the session alive.
    let mut pending = pending.into_iter();
    let mut last = -1;
    let mut deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let d = match pending.next() {
            Some(d) => d,
            None => timeout_at(deadline, read(&mut ws)).await??,
        };
        let ms = d.ms;
        if !book.update(d)? {
            continue;
        }
        deadline = Instant::now() + Duration::from_secs(5);
        if ms / 1000 > last {
            save(app, ms, book.row(ms)?)?;
            last = ms / 1000;
            *app.status.lock().unwrap() = "live";
        }
    }
}
fn local_ui(html: String) -> Result<String> {
    let i = html
        .find("<meta ")
        .or_else(|| html.find("</head>"))
        .ok_or("UI head missing")?;
    let mut html = html;
    html.insert_str(i, "<meta name=\"depth-history\" content=\"v1\">\n");
    if !html.contains("connect-src ") {
        return Err("expected UI connect-src policy".into());
    }
    Ok(html.replacen("connect-src ", "connect-src 'self' ", 1))
}
#[tokio::main]
async fn main() -> Result<()> {
    let mut db = PathBuf::from("btc-depth.sqlite");
    let mut ui = PathBuf::from("../cme-monitor-demo/index.html");
    let mut port = 8787u16;
    let mut offline = false;
    let mut args = std::env::args().skip(1);
    while let Some(k) = args.next() {
        match k.as_str() {
            "--offline" => offline = true,
            "--db" => db = args.next().ok_or("missing db")?.into(),
            "--ui" => ui = args.next().ok_or("missing ui")?.into(),
            "--port" => port = args.next().ok_or("missing port")?.parse()?,
            _ => return Err(format!("unknown argument {k}").into()),
        }
    }
    let html = local_ui(std::fs::read_to_string(ui)?)?;
    let conn = Connection::open(db)?;
    init(&conn)?;
    let listener = tokio::net::TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], port))).await?;
    let app = App {
        port: listener.local_addr()?.port(),
        db: Arc::new(Mutex::new(conn)),
        html: Arc::new(html),
        status: Arc::new(Mutex::new(if offline { "offline" } else { "connecting" })),
    };
    let collector = app.clone();
    if !offline {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(12))
            .build()?;
        tokio::spawn(async move {
            loop {
                if let Err(e) = session(&collector, &client).await {
                    eprintln!("depth reconnect: {e}");
                }
                *collector.status.lock().unwrap() = "reconnecting";
                sleep(Duration::from_secs(5)).await;
            }
        });
    }
    let gc = app.clone();
    tokio::spawn(async move {
        loop {
            sleep(Duration::from_secs(60)).await;
            if let Err(e) = prune(&gc.db.lock().unwrap()) {
                eprintln!("retention: {e}")
            }
        }
    });
    let router = Router::new()
        .route(
            "/",
            get(|State(app): State<App>| async move { Html((*app.html).clone()) }),
        )
        .route("/api/depth", get(depth))
        .route("/api/health", get(health))
        .layer(middleware::from_fn_with_state(app.clone(), host))
        .with_state(app);
    eprintln!("Listening on {}", listener.local_addr()?);
    axum::serve(listener, router)
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await?;
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    fn app(path: &std::path::Path) -> App {
        let conn = Connection::open(path).unwrap();
        init(&conn).unwrap();
        App {
            db: Arc::new(Mutex::new(conn)),
            html: Arc::new(String::new()),
            port: 8787,
            status: Arc::new(Mutex::new("offline")),
        }
    }
    #[tokio::test]
    async fn health_retention_and_binary_contract() {
        let a = app(std::path::Path::new(":memory:"));
        let t = now() - 30_000;
        save(&a, t - DAY, vec![1; ROW]).unwrap();
        save(&a, t, vec![2; ROW]).unwrap();
        assert!(save(&a, t + 1000, vec![3; ROW - 1]).is_err());
        let response = health(State(a.clone())).await;
        let bytes = axum::body::to_bytes(response.into_body(), 2048)
            .await
            .unwrap();
        let json: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(json["rows"], 1);
        assert_eq!(json["status"], "offline");
        assert_eq!(json["first_ms"], t);
        assert_eq!(json["last_ms"], t);
        for (offset, expected) in [(0, ROW), (1, 0)] {
            let from = t + offset;
            let r = depth(
                State(a.clone()),
                Query(Range {
                    from,
                    to: from + 3_600_000,
                }),
            )
            .await;
            assert_eq!(r.status(), StatusCode::OK);
            assert_eq!(
                r.headers()[header::CONTENT_TYPE],
                "application/octet-stream"
            );
            assert_eq!(r.headers()[header::CACHE_CONTROL], "no-store");
            let bytes = axum::body::to_bytes(r.into_body(), ROW).await.unwrap();
            assert_eq!(bytes.len(), expected);
        }
    }
    #[tokio::test]
    async fn restart_retains_samples_gaps_and_half_open_range() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("history.sqlite");
        let t = now() / 1000 * 1000 - 10000;
        {
            let a = app(&path);
            for (ms, byte) in [(t + 2000, 3), (t, 1), (t + 1, 2)] {
                save(&a, ms, vec![byte; ROW]).unwrap();
            }
            // Simulate a row expiring while the service is stopped.
            a.db.lock()
                .unwrap()
                .execute(
                    "INSERT INTO btcusdt_usdm VALUES(?,?,?)",
                    params![(t - DAY) / 1000, t - DAY, vec![4u8; ROW]],
                )
                .unwrap();
        }
        let a = app(&path);
        let count: i64 =
            a.db.lock()
                .unwrap()
                .query_row("SELECT count(*) FROM btcusdt_usdm", [], |r| r.get(0))
                .unwrap();
        assert_eq!(count, 2);
        for (end, count) in [(t + 2000, 1), (t + 2001, 2)] {
            let response = depth(State(a.clone()), Query(Range { from: t, to: end })).await;
            assert_eq!(response.status(), StatusCode::OK);
            let bytes = axum::body::to_bytes(response.into_body(), 2 * ROW)
                .await
                .unwrap();
            assert_eq!(bytes.len(), count * ROW);
            assert_eq!(bytes[0], 1);
            if count == 2 {
                assert_eq!(bytes[ROW], 3);
            }
        }
        for (from, to) in [(t, t), (0, i64::MAX), (-1, i64::MAX)] {
            assert_eq!(
                depth(State(a.clone()), Query(Range { from, to }))
                    .await
                    .status(),
                StatusCode::BAD_REQUEST
            );
        }
    }
    #[test]
    fn local_ui_supports_implicit_head() {
        let html = local_ui(
            "<html><meta charset=utf-8><meta content=\"connect-src wss://example.test\">".into(),
        )
        .unwrap();
        assert!(html.contains("<meta name=\"depth-history\" content=\"v1\">"));
        assert!(html.contains("connect-src 'self' wss://example.test"));
    }
}
