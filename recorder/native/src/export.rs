//! Export a time range as gzip-compressed JSON lines (.cmerec).
use std::fs;
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};

use chrono::{Local, NaiveDateTime};
use flate2::{read::ZlibDecoder, write::GzEncoder, Compression};
use rusqlite::{params, Connection, OpenFlags, Row};
use serde::Serialize;
use serde_json::value::RawValue;
use tempfile::NamedTempFile;

use crate::error::{Error, Result};
use crate::feed::SYMBOLS;
use crate::recorder::{free_bytes, DB};

const HOUR_MS: i64 = 3_600_000;
const TRADES_PER_LINE: usize = 1000;
const FRAMES_PER_LINE: usize = 60;

#[derive(Serialize)]
struct Line<'a, T> {
    symbol: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    trades: Option<&'a [T]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    frames: Option<&'a [T]>,
}

/// ms, id, exact, signed
type TradeRow = (i64, i64, f64, i64);

fn frame(row: &Row) -> Result<Box<RawValue>> {
    // The stored JSON text is checked and copied, so its numbers stay exactly as recorded.
    Ok(serde_json::from_reader(ZlibDecoder::new(
        row.get_ref(0)?.as_blob().map_err(rusqlite::Error::from)?,
    ))?)
}

fn trade(row: &Row) -> Result<TradeRow> {
    Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
}

struct Export<'a> {
    db: &'a Connection,
    dest: &'a Path,
    min_free: u64,
    range: (i64, i64),
    total: usize,
}

impl Export<'_> {
    fn table<T: Serialize>(
        &mut self,
        out: &mut impl Write,
        (symbol, sql, size): (&str, &str, usize),
        read: fn(&Row) -> Result<T>,
        line: for<'a> fn(&'a str, &'a [T]) -> Line<'a, T>,
    ) -> Result<()> {
        let mut statement = self.db.prepare(sql)?;
        let mut rows = statement.query(params![symbol, self.range.0, self.range.1])?;
        let mut batch = Vec::with_capacity(size);
        loop {
            let row = rows.next()?;
            let done = row.is_none();
            if let Some(row) = row {
                batch.push(read(row)?);
            }
            if batch.len() == size || (done && !batch.is_empty()) {
                if free_bytes(self.dest)? < self.min_free {
                    return Err(Error::new("可用空間低於 5 GiB，已中止匯出"));
                }
                self.total += batch.len();
                serde_json::to_writer(&mut *out, &line(symbol, &batch))?;
                out.write_all(b"\n")?;
                batch.clear();
            }
            if done {
                return Ok(());
            }
        }
    }
}

/// The range includes `start_ms` and excludes `end_ms`. Default is the last recorded hour.
pub fn export(
    root: &Path,
    dest: &Path,
    start_ms: Option<i64>,
    end_ms: Option<i64>,
    min_free: u64,
) -> Result<PathBuf> {
    let source = root.join(DB);
    if !source.is_file() {
        return Err(Error::new("找不到錄製庫，請先開始背景錄製"));
    }
    let db = Connection::open_with_flags(
        &source,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    db.execute_batch("BEGIN")?;
    let end = match end_ms {
        Some(end) => end,
        None => {
            let mut latest = 0;
            for symbol in SYMBOLS {
                for table in ["trades", "frames"] {
                    let sql = format!("SELECT max(ms) FROM {table} WHERE symbol=?");
                    latest = latest.max(
                        db.query_row(&sql, [symbol], |row| row.get::<_, Option<i64>>(0))?
                            .unwrap_or(0),
                    );
                }
            }
            latest + 1
        }
    };
    let start = start_ms.unwrap_or(end - HOUR_MS);
    if end <= start {
        return Err(Error::new("結束時間必須晚於開始時間"));
    }
    fs::create_dir_all(dest)?;
    let tmp = NamedTempFile::new_in(dest)?;
    let mut out = BufWriter::new(GzEncoder::new(tmp.as_file(), Compression::new(3)));
    // Spot archives keep this version. "CME-Monitor/UM/1" is for perpetual contracts.
    out.write_all(b"CME-Monitor/1\n")?;
    let mut export = Export {
        db: &db,
        dest,
        min_free,
        range: (start, end),
        total: 0,
    };
    for symbol in SYMBOLS {
        export.table(
            &mut out,
            (symbol, "SELECT ms,id,exact,signed FROM trades WHERE symbol=? AND ms>=? AND ms<? ORDER BY ms", TRADES_PER_LINE),
            trade,
            |symbol, rows| Line { symbol, trades: Some(rows), frames: None },
        )?;
        export.table(
            &mut out,
            (
                symbol,
                "SELECT body FROM frames WHERE symbol=? AND ms>=? AND ms<? ORDER BY ms",
                FRAMES_PER_LINE,
            ),
            frame,
            |symbol, rows| Line {
                symbol,
                trades: None,
                frames: Some(rows),
            },
        )?;
    }
    if export.total == 0 {
        return Err(Error::new("這段時間沒有錄製資料"));
    }
    writeln!(out, "{{\"records\": {}}}", export.total)?;
    out.into_inner()
        .map_err(|error| error.into_error())?
        .finish()?;
    let path = dest.join(
        Local::now()
            .format("Binance-%Y%m%d-%H%M%S-%6f.cmerec")
            .to_string(),
    );
    tmp.persist(&path)?;
    Ok(path)
}

pub fn utc(value: &str) -> Option<i64> {
    let time = NaiveDateTime::parse_from_str(value, "%Y-%m-%dT%H:%M:%S").ok()?;
    Some(time.and_utc().timestamp_millis())
}

#[cfg(test)]
#[path = "export_tests.rs"]
mod tests;
