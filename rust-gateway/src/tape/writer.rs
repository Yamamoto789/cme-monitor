//! Bounded queue and a single writer thread. A dropped event stops the recording,
//! because everything after it would no longer rebuild the real book.
use super::{segment::*, *};
use serde_json::json;
use std::{
    fs::OpenOptions,
    io::{self, Write},
    os::unix::fs::OpenOptionsExt,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering::Relaxed},
        mpsc::{self, Receiver, RecvTimeoutError, SyncSender},
        Arc,
    },
    thread,
    time::{Duration, Instant},
};

const BUFFER: usize = 16 * 1024 * 1024;
const QUEUE: usize = 8192;
const CHUNK: usize = 256 * 1024;
/// At most this much accepted data waits in memory for its next check.
const FLUSH: Duration = Duration::from_secs(1);
const FULL: &str = "磁碟空間不足，錄製已停止。先前分檔與最後核對點之前的資料仍可使用";
const TAKEN: &str = "下一個分檔名稱已存在，錄製已停止，未覆蓋既有檔案";
const OVERFLOWED: &str = "寫入跟不上行情，錄製已停止。溢出前的資料仍可使用";

#[derive(Clone)]
pub(super) struct Options {
    pub segment: u64,
    pub queue: usize,
    /// Total bytes accepted before the disk reports full.
    #[cfg(test)]
    pub quota: Option<u64>,
    /// Holds back the writer while locked.
    #[cfg(test)]
    pub hold: Arc<std::sync::Mutex<()>>,
}
impl Default for Options {
    fn default() -> Self {
        Self {
            segment: MAX,
            queue: QUEUE,
            #[cfg(test)]
            quota: None,
            #[cfg(test)]
            hold: Default::default(),
        }
    }
}

#[derive(Default)]
struct State {
    failed: AtomicBool,
    capped: AtomicBool,
    bytes: AtomicUsize,
    count: AtomicUsize,
    high_bytes: AtomicUsize,
    high_count: AtomicUsize,
    accepted: AtomicU64,
    dropped: AtomicU64,
    // f64 bits. Zero means never.
    offered: AtomicU64,
    stopped: AtomicU64,
}
impl State {
    fn stop(&self, flag: &AtomicBool) {
        let _ = self
            .stopped
            .compare_exchange(0, crate::now().to_bits(), Relaxed, Relaxed);
        flag.store(true, Relaxed);
    }
}
pub struct Recorder {
    tx: SyncSender<Record>,
    state: Arc<State>,
    handle: thread::JoinHandle<Writer>,
}
impl Recorder {
    pub fn new(path: &Path, month: &str, limit: usize) -> Result<Self> {
        Self::with(path, month, limit, Options::default())
    }
    pub(super) fn with(path: &Path, month: &str, limit: usize, options: Options) -> Result<Self> {
        if !contract(month, 2) || limit > 500 {
            return Err(CORRUPT);
        }
        const EXISTS: &str = "無法建立新錄製檔，請確認路徑且勿覆蓋既有檔案";
        // Parts of an earlier recording must never be mixed into a new one.
        if highest(path).map_err(|_| EXISTS)? != 0 {
            return Err(EXISTS);
        }
        let header = Header {
            v1: false,
            month: month.into(),
            limit: limit as u16,
            id: rand::random(),
            number: 1,
            base: 0,
            max: 0.,
            opened: false,
            prev: 0,
        };
        let (tx, rx) = mpsc::sync_channel::<Record>(options.queue);
        let state = Arc::new(State::default());
        let mut left = u64::MAX;
        #[cfg(test)]
        if let Some(quota) = options.quota {
            left = quota;
        }
        let current = Current::create(path, header, &mut left).map_err(|e| {
            if full(&e) {
                FULL
            } else {
                EXISTS
            }
        })?;
        let mut writer = Writer {
            path: path.to_owned(),
            options,
            state: state.clone(),
            current,
            left,
            syncing: None,
            log: open_log(&log_path(path)).ok(),
            safe: (0, 0.),
            flushed: Instant::now(),
            window: (Instant::now(), 0),
            peak: 0,
            pause: Duration::ZERO,
            error: None,
        };
        let handle = thread::spawn(move || {
            let result = writer.run(&rx);
            // Also after an error, so a stopped recording still reports its peak.
            writer.tick(0, true);
            if let Err(e) = result {
                let message = match e.kind() {
                    io::ErrorKind::AlreadyExists => TAKEN,
                    _ if full(&e) => FULL,
                    _ => FAILED,
                };
                writer.error = Some(message);
                writer.state.stop(&writer.state.failed);
                eprintln!("{message}");
            }
            writer
        });
        Ok(Self { tx, state, handle })
    }
    pub fn failed(&self) -> bool {
        self.state.failed.load(Relaxed)
    }
    pub fn capped(&self) -> bool {
        self.state.capped.load(Relaxed)
    }
    pub fn pending(&self) -> usize {
        self.state.bytes.load(Relaxed)
    }
    pub fn push(&self, kind: u8, at: f64, raw: &[u8]) {
        if kind == DATA && !unpack(raw).is_ok_and(|(id, _)| market(id)) {
            return;
        }
        let s = &self.state;
        s.offered.store(at.to_bits(), Relaxed);
        if self.failed() || self.capped() {
            s.dropped.fetch_add(1, Relaxed);
            return;
        }
        let bytes = s.bytes.fetch_add(raw.len(), Relaxed) + raw.len();
        let count = s.count.fetch_add(1, Relaxed) + 1;
        let record = Record {
            kind,
            at,
            raw: raw.to_vec(),
        };
        if bytes <= BUFFER && self.tx.try_send(record).is_ok() {
            s.accepted.fetch_add(1, Relaxed);
            s.high_bytes.fetch_max(bytes, Relaxed);
            s.high_count.fetch_max(count, Relaxed);
            return;
        }
        s.bytes.fetch_sub(raw.len(), Relaxed);
        s.count.fetch_sub(1, Relaxed);
        s.dropped.fetch_add(1, Relaxed);
        if !self.capped() && !self.failed() {
            s.stop(&s.failed);
            eprintln!("{OVERFLOWED}");
        }
    }
    pub fn finish(self) -> Result<()> {
        drop(self.tx);
        let mut writer = self.handle.join().map_err(|_| FAILED)?;
        writer.report("stop");
        match writer.error {
            Some(e) => Err(e),
            None if self.state.failed.load(Relaxed) => Err(OVERFLOWED),
            None => Ok(()),
        }
    }
}

/// Aggregates only, one JSON object per line. `*.log` is ignored by Git here.
pub(super) fn log_path(path: &Path) -> PathBuf {
    let mut name = path.file_name().unwrap_or_default().to_owned();
    name.push(".log");
    path.with_file_name(name)
}
fn full(e: &io::Error) -> bool {
    matches!(
        e.kind(),
        io::ErrorKind::StorageFull | io::ErrorKind::QuotaExceeded
    )
}
fn create(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
}
/// Statistics of a deleted recording may remain. New lines are only appended.
fn open_log(path: &Path) -> io::Result<File> {
    if path.symlink_metadata().is_ok_and(|m| !m.is_file()) {
        return Err(io::ErrorKind::AlreadyExists.into());
    }
    OpenOptions::new()
        .append(true)
        .create(true)
        .mode(0o600)
        .open(path)
}
fn put(file: &mut File, bytes: &[u8], left: &mut u64) -> io::Result<()> {
    let n = (bytes.len() as u64).min(*left) as usize;
    file.write_all(&bytes[..n])?;
    *left -= n as u64;
    if n < bytes.len() {
        return Err(io::ErrorKind::StorageFull.into());
    }
    Ok(())
}
struct Current {
    file: File,
    header: Header,
    raw: Vec<u8>,
    crc: crc32fast::Hasher,
    index: Index,
    size: u64,
    buf: Vec<u8>,
}
impl Current {
    fn create(path: &Path, header: Header, left: &mut u64) -> io::Result<Self> {
        let mut file = create(&part(path, header.number))?;
        let raw = header.encode();
        put(&mut file, &raw, left)?;
        let mut crc = crc32fast::Hasher::new();
        crc.update(&raw);
        Ok(Self {
            file,
            index: Index::after(&header),
            header,
            size: raw.len() as u64,
            raw,
            crc,
            buf: Vec::with_capacity(CHUNK + 4096),
        })
    }
}
struct Writer {
    path: PathBuf,
    options: Options,
    state: Arc<State>,
    current: Current,
    left: u64,
    syncing: Option<thread::JoinHandle<io::Result<()>>>,
    log: Option<File>,
    /// Records and last time covered by a check that reached the file.
    safe: (u64, f64),
    flushed: Instant,
    window: (Instant, u64),
    peak: u64,
    pause: Duration,
    error: Option<&'static str>,
}
impl Writer {
    fn run(&mut self, rx: &Receiver<Record>) -> io::Result<()> {
        loop {
            match rx.recv_timeout(FLUSH) {
                Ok(rec) => {
                    #[cfg(test)]
                    drop(self.options.hold.lock());
                    self.state.bytes.fetch_sub(rec.raw.len(), Relaxed);
                    self.state.count.fetch_sub(1, Relaxed);
                    if !self.append(&rec)? {
                        break;
                    }
                }
                // After an overflow nothing more is accepted. The queue is an exact prefix.
                Err(RecvTimeoutError::Timeout) if self.state.failed.load(Relaxed) => break,
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => break,
            }
            if self.current.buf.len() >= CHUNK || self.flushed.elapsed() >= FLUSH {
                self.flush()?;
            }
        }
        let reason = if self.state.failed.load(Relaxed) {
            OVERFLOW
        } else if self.state.capped.load(Relaxed) {
            CAPPED
        } else {
            CLOSED
        };
        // When capped, the current file was already sealed.
        if reason != CAPPED {
            self.seal(reason)?;
        }
        self.current.file.sync_all()?;
        self.synced()
    }
    fn append(&mut self, rec: &Record) -> io::Result<bool> {
        let need = 13 + rec.raw.len() as u64;
        let c = &self.current;
        if c.index.records > 0
            && c.size + need + 2 * CHECK_BYTES + c.index.footer_bytes() > self.options.segment
            && !self.rotate()?
        {
            return Ok(false);
        }
        let c = &mut self.current;
        let head = prefix(rec.kind, rec.at, rec.raw.len());
        c.crc.update(&head);
        c.crc.update(&rec.raw);
        c.buf.extend_from_slice(&head);
        c.buf.extend_from_slice(&rec.raw);
        c.index.note(rec.kind, rec.at);
        c.size += need;
        self.tick(need, false);
        Ok(true)
    }
    /// Highest one-second write rate. A shorter final window counts as a full second.
    fn tick(&mut self, bytes: u64, last: bool) {
        self.window.1 += bytes;
        let seconds = self.window.0.elapsed().as_secs_f64();
        if seconds >= 1. || last {
            self.peak = self
                .peak
                .max((self.window.1 as f64 / seconds.max(1.)) as u64);
            self.window = (Instant::now(), 0);
        }
    }
    fn flush(&mut self) -> io::Result<()> {
        self.flushed = Instant::now();
        let c = &mut self.current;
        if c.buf.is_empty() {
            return Ok(());
        }
        check(&mut c.buf, &mut c.crc);
        c.size += CHECK_BYTES;
        put(&mut c.file, &c.buf, &mut self.left)?;
        c.buf.clear();
        self.safe = (c.header.base + c.index.records, c.index.last);
        Ok(())
    }
    fn seal(&mut self, reason: u8) -> io::Result<u32> {
        self.flush()?;
        let c = &mut self.current;
        c.index.reason = reason;
        let (footer, crc) = c.index.footer(&c.raw, &mut c.crc);
        put(&mut c.file, &footer, &mut self.left)?;
        Ok(crc)
    }
    fn synced(&mut self) -> io::Result<()> {
        self.syncing.take().map_or(Ok(()), |h| {
            h.join().unwrap_or_else(|_| Err(io::Error::other(FAILED)))
        })
    }
    fn rotate(&mut self) -> io::Result<bool> {
        let start = Instant::now();
        let last = self.current.header.number == LAST_PART;
        let crc = self.seal(if last { CAPPED } else { ROTATED })?;
        if last {
            self.state.stop(&self.state.capped);
            eprintln!("已達分檔數量上限，保存目前的完整事件後停止錄製。");
            return Ok(false);
        }
        self.synced()?;
        let c = &self.current;
        let header = Header {
            number: c.header.number + 1,
            base: c.header.base + c.index.records,
            max: c.index.max,
            opened: c.index.opened,
            prev: crc,
            ..c.header.clone()
        };
        let next = Current::create(&self.path, header, &mut self.left)?;
        let done = std::mem::replace(&mut self.current, next).file;
        // A full disk sync may outlast the queue, so it must not block the writer.
        let folder = folder(&self.path).to_owned();
        self.syncing = Some(thread::spawn(move || {
            done.sync_all()?;
            File::open(folder)?.sync_all()
        }));
        self.pause = self.pause.max(start.elapsed());
        self.report("rotate");
        Ok(true)
    }
    fn report(&mut self, event: &str) {
        let s = &self.state;
        let time = |bits: u64| (bits != 0).then(|| f64::from_bits(bits));
        let lost = s.accepted.load(Relaxed).saturating_sub(self.safe.0) + s.dropped.load(Relaxed);
        let stopped = event == "stop";
        let line = json!({
            "recording": format!("{:08x}", crc32fast::hash(&self.current.header.id)),
            "event": event, "at": crate::now(), "segments": self.current.header.number,
            "records": self.safe.0, "last": self.safe.1,
            "peakBytesPerSecond": self.peak,
            "queueHighBytes": s.high_bytes.load(Relaxed), "queueHighRecords": s.high_count.load(Relaxed),
            "maxRotateMs": self.pause.as_secs_f64() * 1000.,
            "stoppedEarlyAt": time(s.stopped.load(Relaxed)),
            // Unsaved events between the last safe one and the last one offered.
            "gap": (stopped && lost > 0).then(|| json!({
                "from": self.safe.1, "to": time(s.offered.load(Relaxed)), "records": lost})),
            "error": self.error,
        });
        let saved = self
            .log
            .as_mut()
            .is_some_and(|f| writeln!(f, "{line}").is_ok() && (!stopped || f.sync_all().is_ok()));
        if stopped && (lost > 0 || !saved) {
            eprintln!("錄製統計 {line}");
        }
    }
}
