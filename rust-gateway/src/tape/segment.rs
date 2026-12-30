//! On-disk layout of one recording file. Version 1 is the former single file and
//! stays readable. Version 2 adds linked segments, periodic checks and an index.
//! Every check covers all preceding bytes, so an interrupted file is trusted only
//! up to its last valid check. Nothing here ever modifies a recording.
use super::{market, Record, CLEAR, DATA, MAX, OPEN, TIMER};
use crate::{contract, feed::unpack};
use std::{
    fs::File,
    io::{self, BufReader, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
};

const V1: &[u8; 8] = b"CMELOG01";
const V2: &[u8; 8] = b"CMELOG02";
const CHECK: u8 = 254;
const END: u8 = 255;
pub const CHECK_BYTES: u64 = 5;
pub const HEADER: usize = 58;
const FIXED: usize = 43;
const TAIL: usize = 12;
pub const LAST_PART: u32 = 9999;

// Why a sealed file ended. Shown by verify, never guessed from the size.
pub const ROTATED: u8 = 0;
pub const CLOSED: u8 = 1;
pub const OVERFLOW: u8 = 2;
pub const CAPPED: u8 = 3;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Fault {
    Truncated,
    Corrupt,
}
type Parsed<T> = std::result::Result<T, Fault>;

/// `base`, `max`, `opened` and `prev` carry the state at the end of the previous file.
#[derive(Clone, Debug, PartialEq)]
pub struct Header {
    pub v1: bool,
    pub month: String,
    pub limit: u16,
    pub id: [u8; 16],
    pub number: u32,
    pub base: u64,
    pub max: f64,
    pub opened: bool,
    pub prev: u32,
}
impl Header {
    pub fn encode(&self) -> Vec<u8> {
        let mut month = [0; 3];
        month[..self.month.len()].copy_from_slice(self.month.as_bytes());
        let mut b = Vec::with_capacity(HEADER);
        b.extend_from_slice(V2);
        b.extend_from_slice(&month);
        b.extend_from_slice(&self.limit.to_le_bytes());
        b.extend_from_slice(&self.id);
        b.extend_from_slice(&self.number.to_le_bytes());
        b.extend_from_slice(&self.base.to_le_bytes());
        b.extend_from_slice(&self.max.to_le_bytes());
        b.push(self.opened as u8);
        b.extend_from_slice(&self.prev.to_le_bytes());
        b.extend_from_slice(&crc32fast::hash(&b).to_le_bytes());
        b
    }
    /// Returns the exact bytes too. They seed the checksum of the whole file.
    fn read(input: &mut impl Read) -> Parsed<(Self, Vec<u8>)> {
        let mut b = vec![0; 13];
        fill(input, &mut b)?;
        let v1 = &b[..8] == V1;
        if !v1 {
            if &b[..8] != V2 {
                return Err(Fault::Corrupt);
            }
            b.resize(HEADER, 0);
            fill(input, &mut b[13..])?;
            if crc32fast::hash(&b[..HEADER - 4]) != u32_at(&b, HEADER - 4) {
                return Err(Fault::Corrupt);
            }
        }
        let month = std::str::from_utf8(&b[8..11])
            .map_err(|_| Fault::Corrupt)?
            .trim_end_matches('\0')
            .to_owned();
        let limit = u16::from_le_bytes([b[11], b[12]]);
        if !contract(&month, 2) || limit > 500 {
            return Err(Fault::Corrupt);
        }
        let header = if v1 {
            Self {
                v1,
                month,
                limit,
                id: [0; 16],
                number: 1,
                base: 0,
                max: 0.,
                opened: false,
                prev: 0,
            }
        } else {
            Self {
                v1,
                month,
                limit,
                id: b[13..29].try_into().unwrap(),
                number: u32_at(&b, 29),
                base: u64_at(&b, 33),
                max: f64_at(&b, 41),
                opened: b[49] == 1,
                prev: u32_at(&b, 50),
            }
        };
        if !(1..=LAST_PART).contains(&header.number) || !valid_time(header.max) {
            return Err(Fault::Corrupt);
        }
        Ok((header, b))
    }
}

/// An `OPEN` record. It discards all earlier state, so replay may start here.
/// `max` is the latest time seen up to and including it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Open {
    pub index: u64,
    pub at: f64,
    pub max: f64,
}
/// Built identically by the writer and by a full scan, then compared.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Index {
    pub records: u64,
    pub first: f64,
    pub last: f64,
    pub max: f64,
    /// Records stamped earlier than a preceding one, after a system clock change.
    pub late: u64,
    pub opened: bool,
    pub data: bool,
    pub reason: u8,
    pub opens: Vec<Open>,
}
impl Index {
    pub fn after(header: &Header) -> Self {
        Self {
            max: header.max,
            opened: header.opened,
            ..Self::default()
        }
    }
    pub fn note(&mut self, kind: u8, at: f64) {
        if self.records == 0 {
            self.first = at;
        }
        self.late += u64::from(at < self.max);
        self.max = self.max.max(at);
        self.last = at;
        match kind {
            OPEN => {
                self.opened = true;
                self.opens.push(Open {
                    index: self.records,
                    at,
                    max: self.max,
                });
            }
            CLEAR => self.opened = false,
            DATA => self.data = true,
            _ => {}
        }
        self.records += 1;
    }
    /// Upper bound including one more `OPEN`.
    pub fn footer_bytes(&self) -> u64 {
        (5 + 24 * (self.opens.len() + 1) + FIXED + TAIL) as u64
    }
    fn body(&self) -> Vec<u8> {
        let mut b = vec![END];
        b.extend_from_slice(&(self.opens.len() as u32).to_le_bytes());
        for o in &self.opens {
            b.extend_from_slice(&o.index.to_le_bytes());
            b.extend_from_slice(&o.at.to_le_bytes());
            b.extend_from_slice(&o.max.to_le_bytes());
        }
        b.extend_from_slice(&self.records.to_le_bytes());
        for v in [self.first, self.last, self.max] {
            b.extend_from_slice(&v.to_le_bytes());
        }
        b.extend_from_slice(&self.late.to_le_bytes());
        b.extend_from_slice(&[self.opened as u8, self.data as u8, self.reason]);
        b
    }
    /// The footer has its own checksum, so times can be located without a full read.
    pub fn footer(&self, header: &[u8], crc: &mut crc32fast::Hasher) -> (Vec<u8>, u32) {
        let mut b = self.body();
        let own = footer_crc(header, &b);
        b.extend_from_slice(&(b.len() as u32).to_le_bytes());
        b.extend_from_slice(&own.to_le_bytes());
        crc.update(&b);
        let whole = crc.clone().finalize();
        b.extend_from_slice(&whole.to_le_bytes());
        (b, whole)
    }
    fn decode(b: &[u8]) -> Parsed<Self> {
        if b.len() < 5 + FIXED || b[0] != END {
            return Err(Fault::Corrupt);
        }
        let n = u32_at(b, 1) as usize;
        if b.len() != 5 + n * 24 + FIXED {
            return Err(Fault::Corrupt);
        }
        let opens = (0..n)
            .map(|i| {
                let p = 5 + i * 24;
                Open {
                    index: u64_at(b, p),
                    at: f64_at(b, p + 8),
                    max: f64_at(b, p + 16),
                }
            })
            .collect();
        let p = 5 + n * 24;
        Ok(Self {
            records: u64_at(b, p),
            first: f64_at(b, p + 8),
            last: f64_at(b, p + 16),
            max: f64_at(b, p + 24),
            late: u64_at(b, p + 32),
            opened: b[p + 40] == 1,
            data: b[p + 41] == 1,
            reason: b[p + 42],
            opens,
        })
    }
}
fn footer_crc(header: &[u8], body: &[u8]) -> u32 {
    let mut own = crc32fast::Hasher::new();
    own.update(header);
    own.update(body);
    own.finalize()
}
fn u32_at(b: &[u8], p: usize) -> u32 {
    u32::from_le_bytes(b[p..p + 4].try_into().unwrap())
}
fn u64_at(b: &[u8], p: usize) -> u64 {
    u64::from_le_bytes(b[p..p + 8].try_into().unwrap())
}
fn f64_at(b: &[u8], p: usize) -> f64 {
    f64::from_le_bytes(b[p..p + 8].try_into().unwrap())
}
fn valid_time(at: f64) -> bool {
    at.is_finite() && (0.0..=1e11).contains(&at)
}
fn fill(input: &mut impl Read, b: &mut [u8]) -> Parsed<()> {
    input.read_exact(b).map_err(|e| {
        if e.kind() == io::ErrorKind::UnexpectedEof {
            Fault::Truncated
        } else {
            Fault::Corrupt
        }
    })
}
pub fn prefix(kind: u8, at: f64, len: usize) -> [u8; 13] {
    let mut b = [0; 13];
    b[0] = kind;
    b[1..9].copy_from_slice(&at.to_le_bytes());
    b[9..].copy_from_slice(&(len as u32).to_le_bytes());
    b
}
/// Appends a check over everything already hashed.
pub fn check(buf: &mut Vec<u8>, crc: &mut crc32fast::Hasher) {
    let mut b = [CHECK; 5];
    b[1..].copy_from_slice(&crc.clone().finalize().to_le_bytes());
    crc.update(&b);
    buf.extend_from_slice(&b);
}

pub enum Step {
    Event(Record),
    Check,
    End(u32),
}
/// Sequential, checksummed access to one file.
pub struct Segment {
    input: BufReader<File>,
    pub header: Header,
    raw_header: Vec<u8>,
    crc: crc32fast::Hasher,
    pub index: Index,
}
impl Segment {
    pub fn open(path: &Path) -> Parsed<Self> {
        let file = File::open(path).map_err(|_| Fault::Corrupt)?;
        let meta = file.metadata().map_err(|_| Fault::Corrupt)?;
        if !meta.is_file() || meta.len() > MAX {
            return Err(Fault::Corrupt);
        }
        let mut input = BufReader::with_capacity(256 * 1024, file);
        let (header, raw_header) = Header::read(&mut input)?;
        let mut crc = crc32fast::Hasher::new();
        crc.update(&raw_header);
        Ok(Self {
            input,
            index: Index::after(&header),
            header,
            raw_header,
            crc,
        })
    }
    pub fn step(&mut self) -> Parsed<Step> {
        let mut head = [0; 13];
        fill(&mut self.input, &mut head[..1])?;
        match head[0] {
            CHECK if !self.header.v1 => {
                fill(&mut self.input, &mut head[1..5])?;
                if self.crc.clone().finalize() != u32_at(&head, 1) {
                    return Err(Fault::Corrupt);
                }
                self.crc.update(&head[..5]);
                return Ok(Step::Check);
            }
            END => return self.end().map(Step::End),
            _ => {}
        }
        fill(&mut self.input, &mut head[1..])?;
        let (kind, at, n) = (head[0], f64_at(&head, 1), u32_at(&head, 9) as usize);
        if !valid_time(at) || n > 4 * 1024 * 1024 || (kind == DATA) != (n > 0) {
            return Err(Fault::Corrupt);
        }
        let mut raw = vec![0; n];
        fill(&mut self.input, &mut raw)?;
        let valid = match kind {
            OPEN => true,
            CLEAR | TIMER => self.index.opened,
            DATA => self.index.opened && unpack(&raw).is_ok_and(|(id, _)| market(id)),
            _ => false,
        };
        if !valid {
            return Err(Fault::Corrupt);
        }
        self.crc.update(&head);
        self.crc.update(&raw);
        self.index.note(kind, at);
        Ok(Step::Event(Record { kind, at, raw }))
    }
    fn end(&mut self) -> Parsed<u32> {
        if !self.header.v1 {
            let mut body = vec![END; 5];
            fill(&mut self.input, &mut body[1..])?;
            let n = u32_at(&body, 1) as usize;
            // Each OPEN takes 13 bytes, so a valid count is bounded by the file limit.
            if n as u64 > MAX / 13 {
                return Err(Fault::Corrupt);
            }
            body.resize(5 + n * 24 + FIXED, 0);
            fill(&mut self.input, &mut body[5..])?;
            let mut tail = [0; 8];
            fill(&mut self.input, &mut tail)?;
            let stored = Index::decode(&body)?;
            self.index.reason = stored.reason;
            if stored != self.index
                || u32_at(&tail, 0) as usize != body.len()
                || u32_at(&tail, 4) != footer_crc(&self.raw_header, &body)
            {
                return Err(Fault::Corrupt);
            }
            self.crc.update(&body);
            self.crc.update(&tail);
        }
        let mut end = [0; 4];
        fill(&mut self.input, &mut end)?;
        let whole = self.crc.clone().finalize();
        if whole != u32_at(&end, 0) || self.input.read(&mut end).map_err(|_| Fault::Corrupt)? != 0 {
            return Err(Fault::Corrupt);
        }
        Ok(whole)
    }
}
/// Header and index only. The records themselves are not verified here.
pub fn footer(path: &Path) -> Parsed<(Header, Index, u32)> {
    let mut file = File::open(path).map_err(|_| Fault::Corrupt)?;
    let size = file.metadata().map_err(|_| Fault::Corrupt)?.len();
    let (header, raw) = Header::read(&mut file)?;
    if header.v1 || size < (HEADER + 5 + FIXED + TAIL) as u64 || size > MAX {
        return Err(Fault::Truncated);
    }
    let mut tail = [0; TAIL];
    file.seek(SeekFrom::End(-(TAIL as i64)))
        .map_err(|_| Fault::Corrupt)?;
    fill(&mut file, &mut tail)?;
    let n = u64::from(u32_at(&tail, 0));
    if n > size - (HEADER + TAIL) as u64 {
        return Err(Fault::Truncated);
    }
    let mut body = vec![0; n as usize];
    file.seek(SeekFrom::Start(size - TAIL as u64 - n))
        .map_err(|_| Fault::Corrupt)?;
    fill(&mut file, &mut body)?;
    if footer_crc(&raw, &body) != u32_at(&tail, 4) {
        return Err(Fault::Truncated);
    }
    Ok((header, Index::decode(&body)?, u32_at(&tail, 8)))
}
/// Full verification. `None` instead of a checksum marks a file without an ending,
/// whose index then covers only the records before its last valid check.
pub fn scan(path: &Path) -> Parsed<(Header, Index, Option<u32>)> {
    let mut segment = Segment::open(path)?;
    let mut good = segment.index.clone();
    loop {
        match segment.step() {
            Ok(Step::Event(_)) => {}
            Ok(Step::Check) => good = segment.index.clone(),
            Ok(Step::End(crc)) => return Ok((segment.header, segment.index, Some(crc))),
            Err(Fault::Truncated) if !segment.header.v1 => return Ok((segment.header, good, None)),
            Err(e) => return Err(e),
        }
    }
}

/// `es.cmelog`, `es.0002.cmelog`, `es.0003.cmelog` and so on.
pub fn part(path: &Path, number: u32) -> PathBuf {
    if number == 1 {
        return path.to_owned();
    }
    let mut name = path.file_stem().unwrap_or_default().to_owned();
    name.push(format!(".{number:04}"));
    if let Some(ext) = path.extension() {
        name.push(".");
        name.push(ext);
    }
    path.with_file_name(name)
}
pub fn folder(path: &Path) -> &Path {
    path.parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."))
}
/// Highest existing part, so that a missing file in between is noticed.
pub fn highest(path: &Path) -> io::Result<u32> {
    let mut found = u32::from(path.symlink_metadata().is_ok());
    for entry in std::fs::read_dir(folder(path))? {
        let name = entry?.file_name();
        let number = Path::new(&name)
            .file_stem()
            .filter(|_| Path::new(&name).extension() == path.extension())
            .or(path.extension().is_none().then_some(name.as_os_str()))
            .and_then(|s| s.to_str())
            .and_then(|s| s.rsplit_once('.'))
            .and_then(|(_, n)| n.parse::<u32>().ok())
            .filter(|n| (2..=LAST_PART).contains(n));
        if let Some(n) = number {
            if part(path, n).file_name() == Some(name.as_os_str()) {
                found = found.max(n);
            }
        }
    }
    Ok(found)
}
