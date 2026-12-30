//! Private, local event log. Never accepts login, heartbeat or outbound packets.
//! Each session begins with a fresh subscription. Replay never sends its requests.
use crate::{
    contract,
    feed::{unpack, Feed},
    Result,
};
use std::{
    fs::{File, OpenOptions},
    io::{BufReader, BufWriter, Read, Seek, Write},
    os::unix::fs::OpenOptionsExt,
    path::Path,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering::Relaxed},
        mpsc::{self, SyncSender},
        Arc,
    },
    thread,
};

const MAGIC: &[u8; 8] = b"CMELOG01";
const MAX: u64 = 512 * 1024 * 1024;
const BUFFER: usize = 16 * 1024 * 1024;
const CORRUPT: &str = "錄製檔版本錯誤、損壞或未完整結束";
const FAILED: &str = "錄製中斷（容量、佇列或寫入失敗），請勿使用未完成檔案";
pub const OPEN: u8 = 1;
pub const TIMER: u8 = 2;
pub const DATA: u8 = 3;
pub const CLEAR: u8 = 4;
const END: u8 = 255;
pub fn market(id: i32) -> bool {
    matches!(id, 101 | 116 | 118 | 150 | 151 | 156 | 160)
}

pub struct Record {
    pub kind: u8,
    pub at: f64,
    pub raw: Vec<u8>,
}
impl Record {
    pub fn apply(&self, feed: &mut Feed, month: &str, limit: usize) -> Result<()> {
        match self.kind {
            OPEN => {
                feed.open(month, limit);
            }
            CLEAR => feed.0.clear(),
            DATA => {
                feed.accept(&self.raw, self.at)?;
            }
            TIMER => {
                feed.reconcile(self.at);
            }
            _ => return Err(CORRUPT),
        }
        Ok(())
    }
}
#[derive(Default)]
struct State {
    failed: AtomicBool,
    capped: AtomicBool,
    bytes: AtomicUsize,
}
pub struct Recorder {
    tx: SyncSender<Record>,
    state: Arc<State>,
    handle: thread::JoinHandle<std::io::Result<()>>,
}
impl Recorder {
    pub fn new(path: &Path, month: &str, limit: usize) -> Result<Self> {
        if !contract(month, 2) || limit > 500 {
            return Err(CORRUPT);
        }
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(path)
            .map_err(|_| "無法建立新錄製檔，請確認路徑且勿覆蓋既有檔案")?;
        let mut out = BufWriter::with_capacity(256 * 1024, file);
        let mut header = [0u8; 13];
        header[..8].copy_from_slice(MAGIC);
        header[8..8 + month.len()].copy_from_slice(month.as_bytes());
        header[11..].copy_from_slice(&(limit as u16).to_le_bytes());
        out.write_all(&header).map_err(|_| FAILED)?;
        let (tx, rx) = mpsc::sync_channel::<Record>(8192);
        let state = Arc::new(State::default());
        let signals = state.clone();
        let handle = thread::spawn(move || {
            let result = (|| {
                let mut crc = crc32fast::Hasher::new();
                crc.update(&header);
                let mut size = 13;
                while let Ok(rec) = rx.recv() {
                    signals.bytes.fetch_sub(rec.raw.len(), Relaxed);
                    let mut prefix = [0u8; 13];
                    prefix[0] = rec.kind;
                    prefix[1..9].copy_from_slice(&rec.at.to_le_bytes());
                    prefix[9..].copy_from_slice(&(rec.raw.len() as u32).to_le_bytes());
                    size += 13 + rec.raw.len() as u64;
                    if size + 5 > MAX {
                        signals.capped.store(true, Relaxed);
                        eprintln!("已達 512 MiB 錄製上限，保存目前的完整事件後停止錄製。");
                        break;
                    }
                    if signals.failed.load(Relaxed) {
                        return Err(std::io::Error::other(FAILED));
                    }
                    crc.update(&prefix);
                    crc.update(&rec.raw);
                    out.write_all(&prefix)?;
                    out.write_all(&rec.raw)?;
                }
                if signals.failed.load(Relaxed) {
                    return Err(std::io::Error::other(FAILED));
                }
                out.write_all(&[END])?;
                out.write_all(&crc.finalize().to_le_bytes())?;
                out.flush()?;
                out.get_ref().sync_all()
            })();
            if result.is_err() {
                signals.failed.store(true, Relaxed)
            }
            result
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
        if self.failed() || self.capped() {
            return;
        }
        if kind == DATA && !unpack(raw).is_ok_and(|(id, _)| market(id)) {
            return;
        }
        if self.state.bytes.fetch_add(raw.len(), Relaxed) + raw.len() > BUFFER
            || self
                .tx
                .try_send(Record {
                    kind,
                    at,
                    raw: raw.to_vec(),
                })
                .is_err()
        {
            self.state.bytes.fetch_sub(raw.len(), Relaxed);
            if self.capped() {
                return;
            }
            self.state.failed.store(true, Relaxed);
            eprintln!("{FAILED}");
        }
    }
    pub fn finish(self) -> Result<()> {
        drop(self.tx);
        self.handle.join().map_err(|_| FAILED)?.map_err(|_| FAILED)
    }
}

pub struct Reader {
    input: BufReader<File>,
    header: [u8; 13],
    crc: crc32fast::Hasher,
    pub month: String,
    pub limit: usize,
    pub total: u64,
    pub index: u64,
    opened: bool,
    data: bool,
}
impl Reader {
    pub fn open(path: &Path) -> Result<Self> {
        let file = File::open(path).map_err(|_| "找不到錄製檔")?;
        let meta = file.metadata().map_err(|_| CORRUPT)?;
        if !meta.is_file() || meta.len() > MAX {
            return Err(CORRUPT);
        }
        let mut input = BufReader::new(file);
        let mut header = [0; 13];
        input.read_exact(&mut header).map_err(|_| CORRUPT)?;
        let month = std::str::from_utf8(&header[8..11])
            .map_err(|_| CORRUPT)?
            .trim_end_matches('\0')
            .to_owned();
        let limit = u16::from_le_bytes([header[11], header[12]]) as usize;
        if &header[..8] != MAGIC || !contract(&month, 2) || limit > 500 {
            return Err(CORRUPT);
        }
        let mut reader = Self {
            input,
            header,
            month,
            limit,
            total: 0,
            index: 0,
            crc: crc32fast::Hasher::new(),
            opened: false,
            data: false,
        };
        reader.crc.update(&header);
        while reader.next()?.is_some() {}
        reader.total = reader.index;
        reader.reset()?;
        Ok(reader)
    }
    pub fn reset(&mut self) -> Result<()> {
        self.input
            .seek(std::io::SeekFrom::Start(13))
            .map_err(|_| CORRUPT)?;
        self.index = 0;
        self.opened = false;
        self.data = false;
        self.crc.reset();
        self.crc.update(&self.header);
        Ok(())
    }
    pub fn next(&mut self) -> Result<Option<Record>> {
        let mut head = [0; 13];
        self.input.read_exact(&mut head[..1]).map_err(|_| CORRUPT)?;
        let kind = head[0];
        if kind == END {
            let mut end = [0; 4];
            self.input.read_exact(&mut end).map_err(|_| CORRUPT)?;
            if !self.data
                || self.crc.clone().finalize() != u32::from_le_bytes(end)
                || self.input.read(&mut head).map_err(|_| CORRUPT)? != 0
            {
                return Err(CORRUPT);
            }
            return Ok(None);
        }
        self.input.read_exact(&mut head[1..]).map_err(|_| CORRUPT)?;
        let at = f64::from_le_bytes(head[1..9].try_into().unwrap());
        let n = u32::from_le_bytes(head[9..].try_into().unwrap()) as usize;
        if !at.is_finite()
            || !(0.0..=1e11).contains(&at)
            || n > 4 * 1024 * 1024
            || (kind == DATA) != (n > 0)
        {
            return Err(CORRUPT);
        }
        let mut raw = vec![0; n];
        self.input.read_exact(&mut raw).map_err(|_| CORRUPT)?;
        self.crc.update(&head);
        self.crc.update(&raw);
        match kind {
            OPEN => self.opened = true,
            CLEAR if self.opened => self.opened = false,
            TIMER if self.opened => {}
            DATA if self.opened && unpack(&raw).is_ok_and(|(id, _)| market(id)) => self.data = true,
            _ => return Err(CORRUPT),
        }
        self.index += 1;
        Ok(Some(Record { kind, at, raw }))
    }
}
pub fn verify(path: &Path) -> Result<()> {
    let mut tape = Reader::open(path)?;
    let mut feed = Feed::default();
    while let Some(rec) = tape.next()? {
        rec.apply(&mut feed, &tape.month, tape.limit)?;
    }
    println!("核對完成 · {} 步 · ES / NQ {}", tape.index, tape.month);
    for (symbol, m) in feed.0 {
        let v = m.view(0);
        println!(
            "{} · 成交 {} · 深度 {} 價 · 重建 {} 次",
            symbol,
            v["cursor"],
            v["rows"].as_array().unwrap().len(),
            v["gaps"]
        )
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{feed::encode, fixture, pb::RequestLogin};
    use std::fs;
    #[test]
    fn exact_event_order_and_rebuild() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("demo.cmelog");
        let mut f = Feed(
            Default::default(),
            Some(Recorder::new(&path, "H7", 40).unwrap()),
        );
        assert!(Recorder::new(&path, "H7", 40).is_err());
        // A fake outbound login must not reach the tape.
        let invalid = encode(RequestLogin {
            template_id: 10,
            user: Some("fixture-secret".into()),
            ..Default::default()
        });
        f.1.as_ref().unwrap().push(DATA, 0., &invalid);
        fixture::populate(&mut f).unwrap();
        fixture::pulse(&mut f).unwrap();
        let end = f.0["ESH7"].view(0);
        f.1.as_ref().unwrap().push(CLEAR, crate::now(), &[]);
        fixture::populate(&mut f).unwrap();
        f.1.take().unwrap().finish().unwrap();
        let bytes = fs::read(&path).unwrap();
        assert!(!bytes.windows(14).any(|w| w == b"fixture-secret"));
        let mut r = Reader::open(&path).unwrap();
        for _ in 0..2 {
            let mut replay = Feed::default();
            let mut seen = vec![];
            while let Some(rec) = r.next().unwrap() {
                if rec.kind == CLEAR {
                    assert_eq!(replay.0["ESH7"].view(0), end);
                }
                rec.apply(&mut replay, &r.month, r.limit).unwrap();
                if rec.kind == CLEAR {
                    assert!(replay.0.is_empty());
                }
                if rec.kind == DATA && unpack(&rec.raw).unwrap().0 == 156 {
                    if let Some(row) = replay.0["ESH7"].view(0)["rows"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .find(|v| v[0] == 22000)
                    {
                        let qty = row[2].as_u64().unwrap();
                        if seen.last() != Some(&qty) {
                            seen.push(qty);
                        }
                    }
                }
            }
            assert_eq!(seen, [20, 500, 20]);
            for symbol in ["ESH7", "NQH7"] {
                assert_eq!(replay.0[symbol].view(0), f.0[symbol].view(0))
            }
            r.reset().unwrap();
        }
        let mut damaged = bytes.clone();
        damaged[16] ^= 1;
        for bad in [damaged, bytes[..bytes.len() - 1].to_vec()].iter() {
            fs::write(&path, bad).unwrap();
            assert!(Reader::open(&path).is_err());
        }
    }
}
