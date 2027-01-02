mod atas;
mod push;
use crate::{feed::Feed, network::*, now, Args, Result};
use crate::{tape, Mode};
use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::{Html, IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use serde_json::json;
use std::{
    io::Write,
    process::{Command, Stdio},
    sync::{Arc, Mutex},
    time::Duration,
};
use subtle::ConstantTimeEq;
use tokio::{
    net::TcpListener,
    sync::watch,
    time::{self, Instant},
};

struct Session {
    feed: Feed,
    epoch: u64,
    status: &'static str,
    last: Instant,
    error: bool,
    stats: push::Stats,
    player: Option<push::Player>,
}
impl Session {
    fn clear(&mut self, status: &'static str) {
        if !self.feed.0.is_empty() {
            if let Some(rec) = &self.feed.1 {
                rec.push(tape::CLEAR, now(), &[]);
            }
        }
        self.feed.0.clear();
        self.stats.reset_window();
        self.epoch += 1;
        self.status = status;
    }
}
fn sweep_study(args: &Args) -> bool {
    args.mode == Mode::Atas
        && args.atas_root == "NQ"
        && args.audit
        && args.session_seconds.is_some()
        && std::env::var("CME_SWEEP_STUDY").as_deref() == Ok("1")
}

struct App {
    study: Mutex<Option<serde_json::Value>>,
    session: Mutex<Session>,
    args: Args,
    host: String,
    token: String,
    html: String,
    started: watch::Sender<bool>,
    stop: watch::Sender<bool>,
}
type Shared = Arc<App>;
fn one<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    let mut values = headers.get_all(name).iter();
    let first = values.next()?.to_str().ok()?;
    if values.next().is_some() {
        None
    } else {
        Some(first)
    }
}
impl App {
    fn allowed(&self, h: &HeaderMap, auth: bool, post: bool) -> bool {
        if one(h, "host") != Some(&self.host) {
            return false;
        }
        if (post || h.contains_key("origin"))
            && one(h, "origin") != Some(format!("http://{}", self.host).as_str())
        {
            return false;
        }
        !auth
            || one(h, "authorization").is_some_and(|a| {
                bool::from(
                    a.as_bytes()
                        .ct_eq(format!("Bearer {}", self.token).as_bytes()),
                )
            })
    }
}
async fn root(State(a): State<Shared>, h: HeaderMap) -> Response {
    if !a.allowed(&h, false, false) {
        return StatusCode::FORBIDDEN.into_response();
    }
    Html(a.html.clone()).into_response()
}
async fn stop(State(a): State<Shared>, h: HeaderMap) -> StatusCode {
    if !a.allowed(&h, true, true) {
        return StatusCode::FORBIDDEN;
    }
    a.stop.send_replace(true);
    StatusCode::OK
}
async fn data(
    State(a): State<Shared>,
    Path((root, epoch, cursor)): Path<(String, u64, u64)>,
    h: HeaderMap,
) -> Response {
    if !a.allowed(&h, true, false) {
        return StatusCode::FORBIDDEN.into_response();
    }
    if !matches!(root.as_str(), "ES" | "NQ") || epoch > 9_999_999_999 || cursor > 999_999_999_999 {
        return StatusCode::NOT_FOUND.into_response();
    }
    let symbol = format!("{root}{}", a.args.contract);
    let mut s = a.session.lock().unwrap();
    s.last = Instant::now();
    a.started.send_replace(true);
    let snapshot = s
        .feed
        .0
        .get(&symbol)
        .map(|m| m.deferred_view(if s.epoch == epoch { cursor } else { 0 }));
    let props = json!({"connection":s.status,"epoch":s.epoch,"system":a.args.system(),"engine":"Rust",
        "stopped":s.error,"limit":a.args.levels});
    drop(s);
    let mut response = snapshot
        .map(|encode| encode())
        .unwrap_or_else(|| json!({"symbol":symbol}));
    response
        .as_object_mut()
        .unwrap()
        .extend(props.as_object().unwrap().clone());
    Json(response).into_response()
}
// Local NQ audit only. Hold aggregate scores in memory, never serve the database.
async fn study_summary(State(a): State<Shared>, h: HeaderMap) -> Response {
    if !a.allowed(&h, true, false) {
        return StatusCode::FORBIDDEN.into_response();
    }
    if !sweep_study(&a.args) {
        return StatusCode::NOT_FOUND.into_response();
    }
    Json(a.study.lock().unwrap().clone()).into_response()
}

async fn publish_study(State(a): State<Shared>, h: HeaderMap, body: String) -> StatusCode {
    if !a.allowed(&h, true, true) {
        return StatusCode::FORBIDDEN;
    }
    if !sweep_study(&a.args) {
        return StatusCode::NOT_FOUND;
    }
    if !body.is_empty() {
        if body.len() > 131072 {
            return StatusCode::PAYLOAD_TOO_LARGE;
        }
        let Ok(summary) = serde_json::from_str::<serde_json::Value>(&body) else {
            return StatusCode::BAD_REQUEST;
        };
        *a.study.lock().unwrap() = Some(summary);
    }
    StatusCode::NO_CONTENT
}

fn router(a: Shared) -> Router {
    Router::new()
        .route("/", get(root))
        .route("/sweep-study", get(study_summary).post(publish_study))
        .route("/feed/{root}/{epoch}/{cursor}", get(data))
        .route("/stream/{root}", get(push::upgrade))
        .route("/stream-worker.js", get(push::script))
        .route("/player/{op}", post(push::control))
        .route("/stop", post(stop))
        .layer(axum::middleware::map_response(
            |mut r: Response| async move {
                for (k, v) in [
                    ("cache-control", "no-store"),
                    ("x-content-type-options", "nosniff"),
                    ("referrer-policy", "no-referrer"),
                    ("x-frame-options", "DENY"),
                ] {
                    r.headers_mut().insert(k, v.parse().unwrap());
                }
                r
            },
        ))
        .with_state(a)
}
async fn stream(a: &App, ws: &mut Wire, heartbeat: Duration) -> Result<()> {
    let packets = {
        let mut s = a.session.lock().unwrap();
        s.status = "已登入";
        s.stats.rev += 1;
        s.feed.open(&a.args.contract, a.args.levels)
    };
    dispatch(ws, packets).await?;
    let mut beat = time::interval_at(Instant::now() + heartbeat, heartbeat);
    let mut reconcile = time::interval(Duration::from_millis(300));
    beat.set_missed_tick_behavior(time::MissedTickBehavior::Skip);
    reconcile.set_missed_tick_behavior(time::MissedTickBehavior::Skip);
    let mut last = Instant::now();
    loop {
        let packets = tokio::select! {
            _=time::sleep_until(last+Duration::from_secs(20))=>return Err(NETWORK),
            _=beat.tick()=>vec![heartbeat_packet()],
            _=reconcile.tick()=>{let mut s=a.session.lock().unwrap();s.stats.rev+=1;s.feed.reconcile(now())},
            frame=recv(ws)=>{let bytes=frame?; last=Instant::now();let mut s=a.session.lock().unwrap();let acquired=Instant::now();let out=s.feed.accept(&bytes,now())?;s.stats.timed(last,acquired);out}
        };
        dispatch(ws, packets).await?;
    }
}
use crate::network::heartbeat as heartbeat_packet;
async fn run(a: Shared, credentials: Login) {
    let mut start = a.started.subscribe();
    let mut stop = a.stop.subscribe();
    tokio::select! {_=start.wait_for(|x|*x)=>{},_=stop.wait_for(|x|*x)=>return}
    for attempt in 0..4 {
        let result = tokio::select! {
            _=stop.wait_for(|x|*x)=>return,
            result=async{
                if attempt>0{
                    time::sleep(Duration::from_secs(1<<attempt)).await;
                    discover(&a.args).await?;
                }
                login(&a.args,&credentials).await
            }=>result
        };
        let err = match result {
            Ok((mut ws, period)) => {
                let result = tokio::select! {
                    _=stop.wait_for(|x|*x)=>Ok(()),
                    r=stream(&a,&mut ws,period)=>r,
                };
                if result.is_err() {
                    a.session.lock().unwrap().clear("連線中斷 · 舊簿已清除");
                }
                logout(&mut ws).await;
                match result {
                    Ok(()) => return,
                    Err(e) => e,
                }
            }
            Err(e) => e,
        };
        if err != NETWORK || attempt == 3 {
            let mut s = a.session.lock().unwrap();
            s.clear(err);
            s.error = true;
            eprintln!("{err}");
            return;
        }
    }
}
async fn create(args: Args, html: String) -> Result<(TcpListener, Shared)> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|_| "無法開啟本機埠")?;
    let host = listener
        .local_addr()
        .map_err(|_| "無法取得本機位址")?
        .to_string();
    let app = Arc::new(App {
        study: Mutex::new(None),
        host,
        token: rand::random::<[u8; 32]>()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect(),
        html,
        args,
        session: Mutex::new(Session {
            feed: Feed::default(),
            epoch: 1,
            status: "連線中",
            last: Instant::now(),
            error: false,
            stats: push::Stats::default(),
            player: None,
        }),
        stop: watch::channel(false).0,
        started: watch::channel(false).0,
    });
    Ok((listener, app))
}
pub async fn serve(mut args: Args, credentials: Option<Login>, html: String) -> Result<()> {
    let tape = args.file.as_deref().map(tape::Reader::open).transpose()?;
    if let Some(reader) = &tape {
        args.contract = reader.month.clone();
        args.levels = reader.limit;
    }
    let recorder = args
        .record
        .as_deref()
        .map(|path| tape::Recorder::new(path, &args.contract, args.levels))
        .transpose()?;
    let bridge = if args.mode == Mode::Atas {
        Some(atas::Bridge::bind()?)
    } else {
        None
    };
    let html = if bridge.is_some() {
        html.replacen(
            "<html lang=\"zh-Hant\">",
            &format!("<html lang=\"zh-Hant\" data-atas=\"{}\">", args.atas_root),
            1,
        )
        .replace(
            "<title>CME Monitor · Rithmic</title>",
            "<title>CME Monitor · ATAS X</title>",
        )
    } else {
        html
    };
    let study = sweep_study(&args);
    let html = if study {
        html.replacen("<title>", "<meta name=\"nq-study\"><title>", 1)
    } else {
        html
    };
    let (listener, a) = create(args, html).await?;
    a.session.lock().unwrap().feed.1 = recorder;
    let url = format!("http://{}/#{}", a.host, a.token);
    let mut browser = None;
    if a.args.mode != Mode::UiTest && (!a.args.audit || study) {
        crate::launch(&url)?;
    }
    let worker = if let Some(bridge) = bridge {
        Some(tokio::spawn(bridge.run(a.clone())))
    } else if let Some(reader) = tape {
        Some(tokio::spawn(push::playback(a.clone(), reader)))
    } else if let Some(login) = credentials {
        Some(tokio::spawn(run(a.clone(), login)))
    } else {
        let mut s = a.session.lock().unwrap();
        crate::fixture::populate(&mut s.feed)?;
        s.status = "測試夾具";
        None
    };
    let memory = tokio::spawn(push::memory(a.clone()));
    if a.args.mode == Mode::UiTest || a.args.audit {
        let mut child = Command::new("node")
            .arg(if a.args.session_seconds.is_some() {
                "replay/atas-session.cjs"
            } else if a.args.audit {
                "replay/atas-live-check.cjs"
            } else {
                "replay/rithmic-test.cjs"
            })
            .env("CME_SAMPLE_SECONDS", a.args.seconds.to_string())
            .env(
                "CME_SESSION_SECONDS",
                a.args.session_seconds.unwrap_or(0).to_string(),
            )
            .env("RIT_ENGINE", "rust")
            .env("CME_REPLAY", if a.args.file.is_some() { "1" } else { "0" })
            .stdin(Stdio::piped())
            .spawn()
            .map_err(|_| "無法啟動測試")?;
        child
            .stdin
            .take()
            .unwrap()
            .write_all(url.as_bytes())
            .map_err(|_| "無法啟動測試")?;
        browser = Some(child);
    }
    let mut stopped = a.stop.subscribe();
    let app = router(a.clone());
    let start = Instant::now();
    let until = async {
        loop {
            tokio::select! {
                _=tokio::signal::ctrl_c()=>break,
                _=stopped.wait_for(|x|*x)=>break,
                _=time::sleep(Duration::from_millis(200))=>{
                    if a.args.audit && browser.as_mut().is_some_and(|child| matches!(child.try_wait(), Ok(Some(_)))) {
                        break;
                    }
                    let s=a.session.lock().unwrap();
                    let timeout = if a.args.audit { a.args.session_seconds.unwrap_or(a.args.seconds) + 300 } else { 30 };
                    if s.last.elapsed()>Duration::from_secs(90) || s.error || (browser.is_some() && start.elapsed()>Duration::from_secs(timeout)){break}
                }
            }
        }
    };
    let (shutdown, rx) = tokio::sync::oneshot::channel::<()>();
    let server = tokio::spawn(async move {
        axum::serve(listener, app)
            .with_graceful_shutdown(async {
                let _ = rx.await;
            })
            .await
    });
    until.await;
    if a.session.lock().unwrap().error {
        time::sleep(Duration::from_secs(2)).await;
    }
    a.stop.send_replace(true);
    memory.abort();
    let _ = shutdown.send(());
    if let Some(w) = worker {
        w.await.map_err(|_| "行情工作失敗")?;
    }
    let recording = a.session.lock().unwrap().feed.1.take();
    if let Some(rec) = recording {
        rec.finish()?;
    }
    time::timeout(Duration::from_secs(3), server)
        .await
        .map_err(|_| "本機服務關閉逾時")?
        .map_err(|_| "本機服務異常")?
        .map_err(|_| "本機服務失敗")?;
    if let Some(mut child) = browser {
        if !child.wait().is_ok_and(|s| s.success()) {
            return Err("前端整合測試失敗");
        }
    }
    if a.session.lock().unwrap().error {
        return Err("行情已停止");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;
    #[tokio::test]
    async fn origin_bearer_and_reset() {
        let args = Args::parse_from(["test", "live", "--contract", "H7"]);
        let (listener, a) = create(args, "test".into()).await.unwrap();
        crate::fixture::populate(&mut a.session.lock().unwrap().feed).unwrap();
        let app = router(a.clone());
        let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let c = reqwest::Client::builder().no_proxy().build().unwrap();
        let origin = format!("http://{}", a.host);
        let url = format!("{origin}/feed/ES/1/2");
        for request in [
            c.get(&url),
            c.get(format!("{origin}/sweep-study")),
            c.post(format!("{origin}/sweep-study")).bearer_auth(&a.token),
            c.get(&url)
                .bearer_auth(&a.token)
                .header("origin", "https://example.org"),
            c.get(&url)
                .bearer_auth(&a.token)
                .header("host", "foreign.example"),
            c.post(format!("{origin}/stop")).bearer_auth(&a.token),
        ] {
            assert_eq!(request.send().await.unwrap().status(), 403);
        }
        assert_eq!(
            c.get(format!("{origin}/sweep-study"))
                .bearer_auth(&a.token)
                .send()
                .await
                .unwrap()
                .status(),
            404
        );
        assert!(!*a.started.borrow());
        let response = c.get(&url).bearer_auth(&a.token).send().await.unwrap();
        assert_eq!(response.headers()["cache-control"], "no-store");
        let text = response.text().await.unwrap();
        assert!(!text.contains(&a.token));
        let view: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(view["ticks"].as_array().unwrap().len(), 1);
        a.session.lock().unwrap().clear("offline");
        let data = c
            .get(&url)
            .bearer_auth(&a.token)
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        let view: serde_json::Value = serde_json::from_str(&data).unwrap();
        assert_eq!(view["epoch"], 2);
        assert!(view.get("rows").is_none());
        assert_eq!(
            c.post(format!("{origin}/stop"))
                .header("origin", origin)
                .bearer_auth(&a.token)
                .send()
                .await
                .unwrap()
                .status(),
            200
        );
        assert!(*a.stop.borrow());
        task.abort();
    }
}

#[cfg(test)]
mod socket_tests {
    use super::*;
    use crate::{
        feed::{encode, unpack},
        pb::*,
    };
    use clap::Parser;
    use futures_util::{SinkExt, StreamExt};
    use prost::Message as _;
    use tokio_tungstenite::{accept_async, client_async, tungstenite::Message, MaybeTlsStream};

    #[tokio::test]
    async fn loopback_websocket_and_subscription() {
        let args = Args::parse_from(["test", "live", "--contract", "H7"]);
        let (_, a) = create(args, String::new()).await.unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let gateway = tokio::spawn(async move {
            let mut ws = accept_async(listener.accept().await.unwrap().0)
                .await
                .unwrap();
            for symbol in ["ESH7", "NQH7"] {
                let m = ws.next().await.unwrap().unwrap().into_data();
                let (id, raw) = unpack(&m).unwrap();
                assert_eq!(id, 100);
                let req = RequestMarketDataUpdate::decode(raw).unwrap();
                assert_eq!((req.symbol(), req.update_bits()), (symbol, 7));
            }
            let image = encode(OrderBook {
                template_id: 156,
                exchange: Some("CME".into()),
                symbol: Some("ESH7".into()),
                update_type: Some(3),
                bid_price: vec![100.],
                bid_size: vec![2],
                ..Default::default()
            });
            ws.send(Message::binary(image)).await.unwrap();
            for id in [117, 115] {
                let m = ws.next().await.unwrap().unwrap().into_data();
                assert_eq!(unpack(&m).unwrap().0, id);
            }
            let tag = vec!["ESH7-1".into()];
            let ack = encode(ResponseDepthByOrderUpdates {
                template_id: 118,
                user_msg: tag.clone(),
                rp_code: vec!["0".into()],
            });
            let snapshot = encode(ResponseDepthByOrderSnapshot {
                template_id: 116,
                user_msg: tag,
                rp_code: vec!["0".into()],
                symbol: Some("ESH7".into()),
                exchange: Some("CME".into()),
                depth_price: Some(100.),
                depth_side: Some(1),
                depth_size: vec![2],
                depth_order_priority: vec![7],
                exchange_order_id: vec!["synthetic".into()],
                ..Default::default()
            });
            for frame in [ack, snapshot, encode(ForcedLogout { template_id: 77 })] {
                ws.send(Message::binary(frame)).await.unwrap();
            }
        });
        let socket = tokio::net::TcpStream::connect(addr).await.unwrap();
        let (mut wire, _) = client_async(format!("ws://{addr}"), MaybeTlsStream::Plain(socket))
            .await
            .unwrap();
        let result = time::timeout(
            Duration::from_secs(4),
            stream(&a, &mut wire, Duration::from_secs(5)),
        )
        .await
        .unwrap();
        assert_ne!(result.unwrap_err(), NETWORK);
        gateway.await.unwrap();
        let mut s = a.session.lock().unwrap();
        assert_eq!(
            s.feed.0["ESH7"].view(0)["rows"],
            json!([[400, "B", 2, 1, [2]]])
        );
        s.clear("offline");
        assert!(s.feed.0.is_empty());
    }
}

#[cfg(test)]
mod soak;
