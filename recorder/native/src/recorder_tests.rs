use std::future::pending;
use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};

use serde_json::{json, Value};
use tempfile::TempDir;

use super::*;
use crate::feed::{now_ms, FeedError, Fetch, Frame, Socket, Trade};

const OPEN: Limits = Limits {
    min_free: 0,
    max_bytes: u64::MAX,
};
const BTC: &str = SYMBOLS[0];
const ETH: &str = SYMBOLS[1];
const MS: i64 = 1_798_462_861_000;

fn trade(id: i64) -> Event {
    Event::Trade(Trade {
        ms: MS + id,
        id,
        exact: 1300.52,
        signed: 120,
    })
}

fn frame(ms: i64) -> Event {
    Event::Frame(Frame {
        ms,
        bid: 1300.0,
        ask: 1301.0,
        low: 1260.into(),
        high: 1341.into(),
        levels: vec![("B1300".into(), 12)],
    })
}

fn status(root: &Path) -> Value {
    serde_json::from_slice(&fs::read(root.join(STATUS)).unwrap()).unwrap()
}

/// Every connection receives one live trade and then stays silent.
#[derive(Clone, Default)]
struct Feed(Arc<AtomicUsize>);
struct Line(Option<Value>);

impl Socket for Line {
    async fn recv(&mut self) -> std::result::Result<Value, FeedError> {
        match self.0.take() {
            Some(event) => Ok(event),
            None => pending().await,
        }
    }
    async fn close(self) {}
}

impl Transport for Feed {
    type Socket = Line;
    async fn connect(&self, symbol: &'static str) -> std::result::Result<Line, FeedError> {
        self.0.fetch_add(1, SeqCst);
        Ok(Line(Some(
            json!({"e": "trade", "s": symbol, "E": now_ms(), "T": now_ms(), "t": 5, "p": "9.5", "q": "1", "m": false}),
        )))
    }
    fn fetch(&self, _: String) -> Fetch {
        Box::pin(async { Ok(json!([])) })
    }
}

async fn until(condition: impl Fn() -> bool) {
    for _ in 0..6000 {
        if condition() {
            return;
        }
        sleep(Duration::from_millis(5)).await;
    }
    panic!("condition not met");
}

#[test]
fn restart_deduplicates() {
    let dir = TempDir::new().unwrap();
    let mut first = Recorder::new(dir.path().into(), OPEN);
    first.open().unwrap();
    for (symbol, event) in [
        (BTC, trade(2)),
        (BTC, trade(1)),
        (ETH, trade(1)),
        (BTC, frame(MS + 2)),
    ] {
        first.shared().emit(symbol, event);
    }
    first.flush().unwrap();
    assert_eq!(first.shared().feeds[BTC].trades, 2);
    assert_eq!(first.shared().feeds[BTC].trade_ms, Some(MS + 2));
    drop(first);

    let mut second = Recorder::new(dir.path().into(), OPEN);
    second.open().unwrap();
    for event in [trade(2), trade(3), frame(MS + 2)] {
        second.shared().emit(BTC, event);
    }
    second.flush().unwrap();
    let info = second.shared().feeds[BTC].clone();
    assert_eq!(
        (info.trades, info.frames, info.frame_ms),
        (1, 0, Some(MS + 2))
    );
    let mark = |id| Some(Mark { id, ms: MS + id });
    assert_eq!(second.newest(BTC).unwrap(), mark(3));
    assert_eq!(second.newest(ETH).unwrap(), mark(1));
    assert_eq!(second.newest("SOLUSDT").unwrap(), None);
}

#[test]
fn failed_commit_keeps_rows() {
    let dir = TempDir::new().unwrap();
    let mut recorder = Recorder::new(dir.path().into(), OPEN);
    recorder.open().unwrap();
    recorder
        .db
        .as_ref()
        .unwrap()
        .execute_batch("ALTER TABLE frames RENAME TO hidden")
        .unwrap();
    recorder.shared().emit(BTC, trade(1));
    recorder.shared().emit(BTC, frame(MS));
    assert_eq!(recorder.flush().unwrap_err().kind, "SQLite");
    assert_eq!(recorder.shared().trades.len(), 1);
    assert_eq!(recorder.shared().feeds[BTC].trades, 0);
    recorder
        .db
        .as_ref()
        .unwrap()
        .execute_batch("ALTER TABLE hidden RENAME TO frames")
        .unwrap();
    recorder.flush().unwrap();
    let info = recorder.shared().feeds[BTC].clone();
    assert_eq!((info.trades, info.frames), (1, 1));
}

#[test]
fn quota_includes_wal() {
    let dir = TempDir::new().unwrap();
    fs::write(dir.path().join(DB), "db").unwrap();
    fs::write(dir.path().join(format!("{DB}-wal")), "wal").unwrap();
    fs::write(dir.path().join("other"), "ignored").unwrap();
    let at = |max_bytes| capacity(dir.path(), Limits { max_bytes, ..OPEN }).unwrap();
    assert_eq!((at(5).used, at(5).reason), (5, "錄製庫達 1 GiB 上限"));
    assert_eq!(at(6).reason, "");
    assert!(at(6).free > 0);
}

#[tokio::test]
async fn low_space_does_not_connect() {
    let dir = TempDir::new().unwrap();
    let (halt, stop) = Stop::channel();
    let feed = Feed::default();
    let mut recorder = Recorder::new(
        dir.path().into(),
        Limits {
            min_free: u64::MAX,
            ..OPEN
        },
    );
    let check = async {
        until(|| dir.path().join(STATUS).exists()).await;
        let info = status(dir.path());
        assert_eq!(
            (&info["state"], &info["reason"]),
            (&json!("已暫停"), &json!("可用空間低於 5 GiB"))
        );
        halt.send(true).unwrap();
    };
    let (outcome, ()) = tokio::join!(recorder.run(feed.clone(), stop), check);
    outcome.unwrap();
    assert!(!dir.path().join(DB).exists());
    assert_eq!(feed.0.load(SeqCst), 0);
}

#[tokio::test]
async fn pauses_and_resumes_with_the_quota() {
    let dir = TempDir::new().unwrap();
    let (halt, stop) = Stop::channel();
    let feed = Feed::default();
    let mut recorder = Recorder::new(
        dir.path().into(),
        Limits {
            max_bytes: 1 << 20,
            ..OPEN
        },
    );
    let filler = dir.path().join(format!("{DB}.filler"));
    let state = || {
        fs::read(dir.path().join(STATUS))
            .ok()
            .map(|_| status(dir.path())["state"].clone())
    };
    let check = async {
        until(|| state() == Some("運行中".into()) && feed.0.load(SeqCst) == 2).await;
        File::create(&filler).unwrap().set_len(1 << 20).unwrap();
        until(|| state() == Some("已暫停".into())).await;
        assert_eq!(status(dir.path())["feeds"][BTC]["message"], "未連線");
        fs::remove_file(&filler).unwrap();
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(30)).await; // Skip the recheck delay.
        tokio::time::resume();
        until(|| feed.0.load(SeqCst) == 4).await;
        halt.send(true).unwrap();
    };
    let (outcome, ()) = tokio::join!(recorder.run(feed.clone(), stop), check);
    outcome.unwrap();
}

#[tokio::test]
async fn stop_drains_writes() {
    let dir = TempDir::new().unwrap();
    let (halt, stop) = Stop::channel();
    let mut recorder = Recorder::new(dir.path().into(), OPEN);
    let shared = recorder.shared.clone();
    let check = async {
        until(|| shared.lock().unwrap().trades.len() == 2).await;
        halt.send(true).unwrap();
    };
    let (outcome, ()) = tokio::join!(recorder.run(Feed::default(), stop), check);
    outcome.unwrap();
    assert!(
        !dir.path().join(format!("{DB}-wal")).exists(),
        "a clean stop checkpoints the archive"
    );
    let db = Connection::open(dir.path().join(DB)).unwrap();
    let rows: i64 = db
        .query_row("SELECT count(*) FROM trades", [], |row| row.get(0))
        .unwrap();
    assert_eq!(rows, 2);
    let info = status(dir.path());
    assert_eq!(info["state"], "已停止");
    assert_eq!(info["pid"], std::process::id());
    assert_eq!(info["feeds"][ETH]["trades"], 1);
}

#[tokio::test]
async fn database_errors_are_reported() {
    let dir = TempDir::new().unwrap();
    fs::write(
        dir.path().join(DB),
        "not a database, but long enough to have a header",
    )
    .unwrap();
    let (_halt, stop) = Stop::channel();
    let error = Recorder::new(dir.path().into(), OPEN)
        .run(Feed::default(), stop)
        .await
        .unwrap_err();
    assert_eq!(error.kind, "SQLite");
    assert_eq!(status(dir.path())["state"], "錄製異常 · SQLite");
}

#[test]
fn only_one_recorder_per_folder() {
    let dir = TempDir::new().unwrap();
    let held = lock(dir.path()).unwrap();
    assert!(lock(dir.path()).is_err());
    drop(held);
    lock(dir.path()).unwrap();
}
