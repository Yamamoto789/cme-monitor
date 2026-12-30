//! Single-user local market data recorder. No listening sockets.
use std::collections::BTreeMap;
use std::fs::{self, File};

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use flate2::{write::ZlibEncoder, Compression};
use rusqlite::{params, Connection};
use rustix::fs::{flock, FlockOperation};
use serde::{Deserialize, Serialize};
use tokio::signal::unix::{signal, SignalKind};
use tokio::sync::watch;
use tokio::task::JoinHandle;
use tokio::time::sleep;

use crate::error::{Error, Result};
use crate::feed::{stream, Event, Mark, Stop, Transport, SYMBOLS};
use crate::net::Binance;

pub const GIB: u64 = 1 << 30;
pub const MIN_FREE: u64 = 5 * GIB;
pub const DB: &str = "recordings.sqlite3";
pub const STATUS: &str = "status.json";
const MAX_BYTES: u64 = GIB;
const LOCK: &str = "recorder.lock";

#[derive(Clone, Copy)]
pub struct Limits {
    pub min_free: u64,
    pub max_bytes: u64,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            min_free: MIN_FREE,
            max_bytes: MAX_BYTES,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedInfo {
    pub message: String,
    pub trades: u64,
    pub frames: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trade_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frame_ms: Option<i64>,
}

/// status.json. The field names are shared with the earlier Python recorder.
#[derive(Debug, Serialize, Deserialize)]
pub struct Report {
    pub pid: u32,
    pub at: f64,
    pub state: String,
    pub feeds: BTreeMap<String, FeedInfo>,
    pub used: u64,
    pub free: u64,
    pub reason: String,
}

struct Capacity {
    used: u64,
    free: u64,
    reason: &'static str,
}

pub fn free_bytes(path: &Path) -> Result<u64> {
    let disk = rustix::fs::statvfs(path)?;
    Ok(disk.f_bavail * disk.f_frsize)
}

fn capacity(root: &Path, limits: Limits) -> Result<Capacity> {
    let mut used = 0;
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        if entry.file_name().to_string_lossy().starts_with(DB) {
            // SQLite may remove its temporary files between the listing and this call.
            used +=
                fs::metadata(entry.path())
                    .map_or(0, |meta| if meta.is_file() { meta.len() } else { 0 });
        }
    }
    let free = free_bytes(root)?;
    let reason = if free < limits.min_free {
        "可用空間低於 5 GiB"
    } else if used >= limits.max_bytes {
        "錄製庫達 1 GiB 上限"
    } else {
        ""
    };
    Ok(Capacity { used, free, reason })
}

struct TradeRow {
    symbol: &'static str,
    id: i64,
    ms: i64,
    exact: f64,
    signed: i64,
}

struct FrameRow {
    symbol: &'static str,
    ms: i64,
    body: Vec<u8>,
}

struct Shared {
    feeds: BTreeMap<&'static str, FeedInfo>,
    trades: Vec<TradeRow>,
    frames: Vec<FrameRow>,
}

impl Shared {
    fn feed(&mut self, symbol: &'static str) -> &mut FeedInfo {
        self.feeds.entry(symbol).or_default()
    }

    fn emit(&mut self, symbol: &'static str, event: Event) {
        match event {
            Event::Status { state, message } => {
                let info = self.feed(symbol);
                info.state = Some(state.into());
                info.message = message;
            }
            Event::Trade(trade) => self.trades.push(TradeRow {
                symbol,
                id: trade.id,
                ms: trade.ms,
                exact: trade.exact,
                signed: trade.signed,
            }),
            Event::Frame(frame) => {
                let mut body = ZlibEncoder::new(Vec::new(), Compression::fast());
                serde_json::to_writer(&mut body, &frame).expect("frames always serialize");
                let body = body.finish().expect("writing to memory");
                self.frames.push(FrameRow {
                    symbol,
                    ms: frame.ms,
                    body,
                });
            }
        }
    }
}

#[derive(Default)]
struct Workers {
    halt: Option<watch::Sender<bool>>,
    tasks: Vec<JoinHandle<()>>,
}

pub struct Recorder {
    root: PathBuf,
    limits: Limits,
    shared: Arc<Mutex<Shared>>,
    db: Option<Connection>,
}

impl Recorder {
    pub fn new(root: PathBuf, limits: Limits) -> Self {
        let idle = FeedInfo {
            message: "待連線".into(),
            ..FeedInfo::default()
        };
        let shared = Shared {
            feeds: SYMBOLS.map(|symbol| (symbol, idle.clone())).into(),
            trades: Vec::new(),
            frames: Vec::new(),
        };
        Self {
            root,
            limits,
            shared: Arc::new(Mutex::new(shared)),
            db: None,
        }
    }

    fn shared(&self) -> MutexGuard<'_, Shared> {
        self.shared.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn open(&mut self) -> Result<()> {
        if self.db.is_none() {
            let db = Connection::open(self.root.join(DB))?;
            db.execute_batch(
                "PRAGMA journal_mode=WAL;
                 PRAGMA synchronous=FULL;
                 PRAGMA wal_autocheckpoint=256;
                 CREATE TABLE IF NOT EXISTS trades(
                     symbol TEXT, id INTEGER, ms INTEGER, exact REAL, signed INTEGER,
                     PRIMARY KEY (symbol,id)) WITHOUT ROWID;
                 CREATE INDEX IF NOT EXISTS by_time ON trades(symbol,ms);
                 CREATE TABLE IF NOT EXISTS frames(
                     symbol TEXT, ms INTEGER, body BLOB,
                     PRIMARY KEY (symbol,ms)) WITHOUT ROWID;",
            )?;
            self.db = Some(db);
        }
        Ok(())
    }

    /// Commit buffered rows. They stay buffered if the transaction fails.
    fn flush(&mut self) -> Result<()> {
        let mut shared = self.shared.lock().unwrap_or_else(PoisonError::into_inner);
        if shared.trades.is_empty() && shared.frames.is_empty() {
            return Ok(());
        }
        let db = self.db.as_mut().ok_or_else(|| Error::new("錄製庫未開啟"))?;
        let mut added = SYMBOLS.map(|symbol| (symbol, 0, 0));
        let tx = db.transaction()?;
        {
            let mut trade = tx.prepare_cached("INSERT OR IGNORE INTO trades VALUES(?,?,?,?,?)")?;
            let mut frame = tx.prepare_cached("INSERT OR IGNORE INTO frames VALUES(?,?,?)")?;
            for (symbol, trades, frames) in &mut added {
                for row in shared.trades.iter().filter(|row| row.symbol == *symbol) {
                    *trades += trade
                        .execute(params![row.symbol, row.id, row.ms, row.exact, row.signed])?;
                }
                for row in shared.frames.iter().filter(|row| row.symbol == *symbol) {
                    *frames += frame.execute(params![row.symbol, row.ms, row.body])?;
                }
            }
        }
        tx.commit()?;
        let (trades, frames) = (
            std::mem::take(&mut shared.trades),
            std::mem::take(&mut shared.frames),
        );
        for (symbol, trades, frames) in added {
            let info = shared.feed(symbol);
            info.trades += trades as u64;
            info.frames += frames as u64;
        }
        for row in trades {
            let info = shared.feed(row.symbol);
            info.trade_ms = info.trade_ms.max(Some(row.ms));
        }
        for row in frames {
            shared.feed(row.symbol).frame_ms = Some(row.ms);
        }
        Ok(())
    }

    fn report(&self, state: &str, capacity: Capacity) -> Result<()> {
        let report = Report {
            pid: std::process::id(),
            at: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_or(0.0, |d| d.as_secs_f64()),
            state: state.into(),
            feeds: self
                .shared()
                .feeds
                .iter()
                .map(|(symbol, info)| (symbol.to_string(), info.clone()))
                .collect(),
            used: capacity.used,
            free: capacity.free,
            reason: capacity.reason.into(),
        };
        let tmp = self.root.join(".status.tmp");
        fs::write(&tmp, serde_json::to_vec(&report)?)?;
        Ok(fs::rename(tmp, self.root.join(STATUS))?)
    }

    /// Read before each connection. A pause, a restart or a new day continues from here.
    fn newest(&self, symbol: &str) -> Result<Option<Mark>> {
        let db = self.db.as_ref().ok_or_else(|| Error::new("錄製庫未開啟"))?;
        let mut last =
            db.prepare_cached("SELECT id,ms FROM trades WHERE symbol=? ORDER BY id DESC LIMIT 1")?;
        let mut rows = last.query([symbol])?;
        Ok(match rows.next()? {
            Some(row) => Some(Mark {
                id: row.get(0)?,
                ms: row.get(1)?,
            }),
            None => None,
        })
    }

    fn connect<T: Transport>(&self, transport: &T) -> Result<Workers> {
        let (halt, stop) = Stop::channel();
        let mut tasks = Vec::new();
        let marks = [self.newest(SYMBOLS[0])?, self.newest(SYMBOLS[1])?];
        for (symbol, last) in SYMBOLS.into_iter().zip(marks) {
            let shared = self.shared.clone();
            let emit = move |event| {
                shared
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .emit(symbol, event)
            };
            tasks.push(tokio::spawn(stream(
                symbol,
                transport.clone(),
                emit,
                stop.clone(),
                last,
            )));
        }
        Ok(Workers {
            halt: Some(halt),
            tasks,
        })
    }

    async fn disconnect(&self, workers: &mut Workers) {
        if let Some(halt) = workers.halt.take() {
            let _ = halt.send(true);
        }
        for task in workers.tasks.drain(..) {
            let _ = task.await;
        }
        for info in self.shared().feeds.values_mut() {
            info.state = Some("idle".into());
            info.message = "未連線".into();
        }
    }

    async fn supervise<T: Transport>(
        &mut self,
        transport: &T,
        stop: &mut Stop,
        workers: &mut Workers,
    ) -> Result<()> {
        while !stop.is_set() {
            self.flush()?;
            let capacity = capacity(&self.root, self.limits)?;
            let delay = if capacity.reason.is_empty() {
                self.open()?;
                if workers.tasks.is_empty() {
                    *workers = self.connect(transport)?;
                }
                if workers.tasks.iter().any(|task| task.is_finished()) {
                    return Err(Error {
                        kind: "Worker",
                        message: "接收程序意外結束".into(),
                    });
                }
                self.report("運行中", capacity)?;
                Duration::from_secs(1)
            } else {
                self.disconnect(workers).await;
                self.report("已暫停", capacity)?;
                Duration::from_secs(30)
            };
            tokio::select! {
                _ = sleep(delay) => {}
                _ = stop.wait() => {}
            }
        }
        Ok(())
    }

    /// Record until stop is set. Buffered rows and a final status are written on every exit.
    pub async fn run<T: Transport>(&mut self, transport: T, mut stop: Stop) -> Result<()> {
        let mut workers = Workers::default();
        let outcome = self.supervise(&transport, &mut stop, &mut workers).await;
        self.disconnect(&mut workers).await;
        let flushed = self.flush();
        let closed = match self.db.take() {
            Some(db) => db.close().map_err(|(_, error)| error.into()),
            None => Ok(()),
        };
        let outcome = outcome.and(flushed).and(closed);
        let state = match &outcome {
            Ok(()) => "已停止".to_owned(),
            Err(error) => format!("錄製異常 · {}", error.kind),
        };
        outcome.and(
            capacity(&self.root, self.limits).and_then(|capacity| self.report(&state, capacity)),
        )
    }
}

/// Hold the same lock file as the Python recorder, so the two can never write together.
fn lock(root: &Path) -> Result<File> {
    let file = File::options()
        .append(true)
        .create(true)
        .open(root.join(LOCK))?;
    flock(&file, FlockOperation::NonBlockingLockExclusive)
        .map_err(|_| Error::new("已有錄製程序使用此資料夾"))?;
    Ok(file)
}

pub fn main(root: PathBuf) -> Result<()> {
    let _lock = lock(&root)?;
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    runtime.block_on(async {
        let (sender, stop) = Stop::channel();
        let mut terminate = signal(SignalKind::terminate())?;
        let mut interrupt = signal(SignalKind::interrupt())?;
        tokio::spawn(async move {
            tokio::select! {
                _ = terminate.recv() => {}
                _ = interrupt.recv() => {}
            }
            let _ = sender.send(true);
        });
        Recorder::new(root, Limits::default())
            .run(Binance::new(), stop)
            .await
    })
}

#[cfg(test)]
#[path = "recorder_tests.rs"]
mod tests;
