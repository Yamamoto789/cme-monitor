//! Private, local event log. Never accepts login, heartbeat or outbound packets.
//! Each session begins with a fresh subscription. Replay never sends its requests.
//! Long recordings continue in numbered files. See ../TAPE.md for the format.
mod segment;
mod writer;
use crate::{
    contract,
    feed::{unpack, Feed},
    Result,
};
use segment::{Fault, Header, Index, Open, Segment, Step};
use std::{fs::File, path::Path};
pub use writer::Recorder;

const MAX: u64 = 512 * 1024 * 1024;
const CORRUPT: &str = "錄製檔版本錯誤、損壞或未完整結束";
const FAILED: &str = "錄製中斷（寫入失敗），最後核對點之前的資料仍可使用";
const NOT_FOUND: &str = "找不到錄製檔";
const FIRST: &str = "請用 --file 指定第一個分檔，後續分檔會自動接續";
const MISSING: &str = "錄製缺少中間分檔，無法連續重播";
const DAMAGED: &str = "有分檔損壞或不屬於同一次錄製，無法連續重播";
const OUTSIDE: &str = "指定時間不在可用的錄製範圍內";
const NO_START: &str = "重建所需的分檔損壞或缺少，無法還原該時間的訂單簿";
const UNFINISHED: &str = "錄製檔未完整結束，只有最後核對點之前的資料可用";
const CONTINUES: &str = "錄製應有後續分檔，但檔案缺少或尚未寫入";
pub const OPEN: u8 = 1;
pub const TIMER: u8 = 2;
pub const DATA: u8 = 3;
pub const CLEAR: u8 = 4;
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

#[derive(Clone, Copy, Debug, PartialEq)]
enum Health {
    Sealed,
    /// Last file without an ending. Usable up to its last valid check.
    Cut,
    Missing,
    Damaged,
}
#[derive(Clone)]
struct Part {
    path: std::path::PathBuf,
    header: Option<Header>,
    index: Index,
    crc: u32,
    health: Health,
}
impl Part {
    fn usable(&self) -> bool {
        matches!(self.health, Health::Sealed | Health::Cut)
    }
    fn bad(&self) -> &'static str {
        if self.health == Health::Missing {
            MISSING
        } else {
            DAMAGED
        }
    }
    /// Confirms every record, not only the index at the end.
    fn confirm(&self) -> Result<()> {
        if !self.usable() {
            return Err(self.bad());
        }
        let (header, index, crc) = segment::scan(&self.path).map_err(|_| DAMAGED)?;
        let same = Some(&header) == self.header.as_ref()
            && index == self.index
            && crc == (self.health == Health::Sealed).then_some(self.crc);
        same.then_some(()).ok_or(DAMAGED)
    }
}
/// Reads headers and indexes. Record checksums are left to `Part::confirm`.
fn load(path: &Path) -> Result<Vec<Part>> {
    if !path.is_file() {
        return Err(NOT_FOUND);
    }
    let old = match Segment::open(path) {
        Ok(s) if s.header.number != 1 => return Err(FIRST),
        Ok(s) => s.header.v1,
        Err(_) => false,
    };
    let count = if old {
        1
    } else {
        segment::highest(path).map_err(|_| CORRUPT)?
    };
    let mut parts: Vec<Part> = Vec::new();
    let mut id = None;
    for n in 1..=count {
        let file = segment::part(path, n);
        let found = file.is_file();
        // Interrupted while creating the next file. It cannot hold an event yet.
        if n > 1
            && n == count
            && file
                .metadata()
                .is_ok_and(|m| m.len() < segment::HEADER as u64)
        {
            break;
        }
        let read = match segment::footer(&file) {
            Ok((h, i, c)) => Ok((h, i, Some(c))),
            Err(Fault::Truncated) if n == count => segment::scan(&file),
            Err(e) => Err(e),
        };
        let mut part = Part {
            path: file,
            header: None,
            index: Index::default(),
            crc: 0,
            health: if found {
                Health::Damaged
            } else {
                Health::Missing
            },
        };
        if let Ok((header, index, crc)) = read {
            let linked = parts.last().is_none_or(|p| {
                p.health != Health::Sealed
                    || p.header.as_ref().is_some_and(|h| {
                        header.base == h.base + p.index.records
                            && header.prev == p.crc
                            && header.max == p.index.max
                            && header.opened == p.index.opened
                    })
            });
            let own = (header.id, header.month.clone(), header.limit);
            if header.number == n && linked && *id.get_or_insert_with(|| own.clone()) == own {
                part.health = if crc.is_some() {
                    Health::Sealed
                } else {
                    Health::Cut
                };
                part.crc = crc.unwrap_or_default();
                part.header = Some(header);
                part.index = index;
            }
        }
        parts.push(part);
    }
    Ok(parts)
}
fn ending(parts: &[Part]) -> Option<&'static str> {
    let last = parts.last()?;
    match (last.health, last.index.reason) {
        (Health::Cut, _) => Some(UNFINISHED),
        (_, segment::ROTATED) if !last.header.as_ref().is_some_and(|h| h.v1) => Some(CONTINUES),
        (_, segment::OVERFLOW) => Some("此錄製因寫入跟不上行情而提前停止"),
        (_, segment::CAPPED) => Some("此錄製達分檔數量上限而停止"),
        _ => None,
    }
}

/// Continuous events across all files of one recording.
pub struct Reader {
    parts: Vec<Part>,
    part: usize,
    input: Segment,
    back: Option<Record>,
    done: bool,
    pub month: String,
    pub limit: usize,
    pub total: u64,
    pub index: u64,
}
impl Reader {
    pub fn open(path: &Path) -> Result<Self> {
        let parts = load(path)?;
        if let [only] = &parts[..] {
            if !only.usable() {
                return Err(CORRUPT);
            }
        }
        for part in &parts {
            part.confirm()?;
        }
        if !parts.iter().any(|p| p.index.data) {
            return Err(CORRUPT);
        }
        if let Some(note) = ending(&parts) {
            eprintln!("{note}");
        }
        Self::start(parts, 0)
    }
    fn start(parts: Vec<Part>, at: usize) -> Result<Self> {
        let header = parts[at].header.as_ref().ok_or(DAMAGED)?;
        let total = parts
            .iter()
            .filter_map(|p| p.header.as_ref().map(|h| h.base + p.index.records))
            .max()
            .unwrap_or_default();
        Ok(Self {
            month: header.month.clone(),
            limit: header.limit as usize,
            index: header.base,
            input: enter(&parts[at])?,
            part: at,
            back: None,
            done: false,
            total,
            parts,
        })
    }
    pub fn note(&self) -> Option<&'static str> {
        ending(&self.parts)
    }
    pub fn duration(&self) -> f64 {
        (self.parts.last().unwrap().index.max - self.parts[0].index.first).max(0.)
    }
    // Only reopen segments of the already verified recording. The browser supplies no path.
    pub fn jump(&self, offset: f64) -> impl FnOnce() -> Result<Located> + Send + 'static {
        let parts = self.parts.clone();
        let time = parts[0].index.first + offset;
        move || seek_parts(parts, time)
    }
    pub fn reset(&mut self) -> Result<()> {
        self.input = enter(&self.parts[0])?;
        self.part = 0;
        self.index = 0;
        self.back = None;
        self.done = false;
        Ok(())
    }
    pub fn next(&mut self) -> Result<Option<Record>> {
        if let Some(rec) = self.back.take() {
            self.index += 1;
            return Ok(Some(rec));
        }
        while !self.done {
            let part = &self.parts[self.part];
            if part.health == Health::Cut && self.input.index.records == part.index.records {
                self.done = true;
                break;
            }
            match self.input.step().map_err(|_| CORRUPT)? {
                Step::Event(rec) => {
                    self.index += 1;
                    return Ok(Some(rec));
                }
                Step::Check => {}
                Step::End(crc) => {
                    if !part.header.as_ref().is_some_and(|h| h.v1) && crc != part.crc {
                        return Err(CORRUPT);
                    }
                    match self.parts.get(self.part + 1) {
                        Some(next) => {
                            self.input = enter(next)?;
                            self.part += 1;
                        }
                        None => self.done = true,
                    }
                }
            }
        }
        Ok(None)
    }
    /// Returns one event to the reader, so a seek can stop just before it.
    fn unread(&mut self, rec: Record) {
        self.index -= 1;
        self.back = Some(rec);
    }
}
fn enter(part: &Part) -> Result<Segment> {
    if !part.usable() {
        return Err(part.bad());
    }
    let input = Segment::open(&part.path).map_err(|_| DAMAGED)?;
    // The file may have been replaced since it was checked.
    if Some(&input.header) != part.header.as_ref() {
        return Err(DAMAGED);
    }
    Ok(input)
}

/// The rebuilt book right before the first event later than the requested time.
pub struct Located {
    /// Positioned at that next event.
    pub reader: Reader,
    pub feed: Feed,
    /// Time of the last applied event.
    pub at: f64,
    /// Events applied, starting from the nearest usable session opening.
    pub applied: u64,
}
/// `OPEN` drops every market, so state never depends on anything before it. Starting at
/// the last one not later than `time` equals replaying the recording from the beginning.
/// Files outside that range are not read and may even be damaged.
pub fn seek(path: &Path, time: f64) -> Result<Located> {
    seek_parts(load(path)?, time)
}
fn seek_parts(parts: Vec<Part>, time: f64) -> Result<Located> {
    let first = parts[0].usable().then_some(parts[0].index.first);
    if first.is_some_and(|t| time < t) {
        return Err(OUTSIDE);
    }
    let mut target = None;
    for (i, p) in parts.iter().enumerate() {
        // A damaged file still ends where its successor says it started.
        let end = if p.usable() {
            Some(p.index.max)
        } else {
            parts
                .get(i + 1)
                .and_then(|n| n.header.as_ref())
                .map(|h| h.max)
        };
        match end {
            Some(end) if end > time || (end == time && i + 1 == parts.len()) => {
                target = Some(i);
                break;
            }
            Some(_) => {}
            None => return Err(p.bad()),
        }
    }
    let target = target.ok_or(OUTSIDE)?;
    let mut start = None;
    for i in (0..=target).rev() {
        if !parts[i].usable() {
            return Err(NO_START);
        }
        let open: Option<&Open> = parts[i].index.opens.iter().rfind(|o| o.max <= time);
        if let Some(open) = open {
            start = Some((i, open.index));
            break;
        }
    }
    let (from, skip) = start.ok_or(OUTSIDE)?;
    for part in &parts[from..=target] {
        part.confirm()?;
    }
    let mut reader = Reader::start(parts, from)?;
    for _ in 0..skip {
        reader.next()?;
    }
    let (mut feed, mut at, mut applied) = (Feed::default(), 0., 0);
    // Later files are outside the confirmed range. Reading stops before entering them.
    let end = reader.parts[target].header.as_ref().ok_or(DAMAGED)?.base
        + reader.parts[target].index.records;
    while reader.index < end {
        let Some(rec) = reader.next()? else { break };
        if rec.at > time {
            reader.unread(rec);
            break;
        }
        rec.apply(&mut feed, &reader.month, reader.limit)?;
        at = rec.at;
        applied += 1;
    }
    Ok(Located {
        reader,
        feed,
        at,
        applied,
    })
}
/// Unix seconds, Unix milliseconds, or `+seconds` from the start of the recording.
pub fn parse_time(path: &Path, text: &str) -> Result<f64> {
    const BAD: &str = "時間請用 Unix 秒、Unix 毫秒，或 +距離開始的秒數";
    let value = text
        .trim()
        .parse::<f64>()
        .ok()
        .filter(|v| v.is_finite() && *v >= 0.)
        .ok_or(BAD)?;
    if text.trim().starts_with('+') {
        let parts = load(path)?;
        if !parts[0].usable() {
            return Err(NO_START);
        }
        return Ok(parts[0].index.first + value);
    }
    Ok(if value > 1e11 { value / 1000. } else { value })
}

fn show(feed: &Feed) {
    let mut crc = crc32fast::Hasher::new();
    for (symbol, m) in &feed.0 {
        let v = m.view(0);
        crc.update(v.to_string().as_bytes());
        println!(
            "{} · 成交 {} · 深度 {} 價 · 重建 {} 次",
            symbol,
            v["cursor"],
            v["rows"].as_array().unwrap().len(),
            v["gaps"]
        )
    }
    if feed.0.is_empty() {
        println!("此時沒有連線，訂單簿為空");
    } else {
        // Same recording and position always give the same value.
        println!("狀態校驗 {:08x}", crc.finalize());
    }
}
pub fn verify(path: &Path) -> Result<()> {
    let parts = load(path)?;
    let mut problem = None;
    for (i, part) in parts.iter().enumerate() {
        let state = match part.confirm() {
            Err(e) => {
                problem.get_or_insert(e);
                if part.health == Health::Missing {
                    "缺少檔案".into()
                } else {
                    "損壞或不屬於同一次錄製".into()
                }
            }
            Ok(()) => {
                let x = &part.index;
                let late = if x.late > 0 {
                    format!(" · 時鐘倒退 {} 步", x.late)
                } else {
                    String::new()
                };
                format!(
                    "{} · {} 步 · {:.3} 至 {:.3}{late}",
                    if part.health == Health::Cut {
                        "未完整結束"
                    } else {
                        "完整"
                    },
                    x.records,
                    x.first,
                    x.last
                )
            }
        };
        println!("分檔 {} · {state}", i + 1);
    }
    if let Some(problem) = problem {
        println!("其他完整分檔仍保留。可用 seek 查看不依賴問題分檔的時間");
        return Err(if parts.len() == 1 { CORRUPT } else { problem });
    }
    let unfinished = ending(&parts).filter(|e| [UNFINISHED, CONTINUES].contains(e));
    let mut tape = Reader::open(path)?;
    let mut feed = Feed::default();
    while let Some(rec) = tape.next()? {
        rec.apply(&mut feed, &tape.month, tape.limit)?;
    }
    println!("核對完成 · {} 步 · ES / NQ {}", tape.index, tape.month);
    show(&feed);
    unfinished.map_or(Ok(()), Err)
}
pub fn locate(path: &Path, text: &str) -> Result<()> {
    let time = parse_time(path, text)?;
    let found = seek(path, time)?;
    println!(
        "已定位 {:.3} · 第 {} / {} 步 · 分檔 {} · ES / NQ {}",
        found.at,
        found.reader.index,
        found.reader.total,
        found.reader.part + 1,
        found.reader.month
    );
    println!("由最近的連線起點重播 {} 步", found.applied);
    show(&found.feed);
    Ok(())
}

#[cfg(test)]
mod tests;
