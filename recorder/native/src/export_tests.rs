use std::io::{BufRead, BufReader};

use flate2::read::GzDecoder;
use flate2::write::ZlibEncoder;
use serde_json::{json, Value};
use tempfile::TempDir;

use super::*;

const MS: i64 = 1_798_462_861_000;

fn archive(dir: &Path) -> Connection {
    let db = Connection::open(dir.join(DB)).unwrap();
    db.execute_batch(
        "PRAGMA journal_mode=WAL;
         CREATE TABLE trades(symbol TEXT, id INTEGER, ms INTEGER, exact REAL, signed INTEGER,
             PRIMARY KEY (symbol,id)) WITHOUT ROWID;
         CREATE INDEX by_time ON trades(symbol,ms);
         CREATE TABLE frames(symbol TEXT, ms INTEGER, body BLOB, PRIMARY KEY (symbol,ms)) WITHOUT ROWID;",
    ).unwrap();
    db
}

fn add_trade(db: &Connection, symbol: &str, id: i64, signed: i64) {
    db.execute(
        "INSERT INTO trades VALUES(?,?,?,?,?)",
        params![symbol, id, MS + id, 1300.0, signed],
    )
    .unwrap();
}

fn add_frame(db: &Connection, ms: i64, body: &str) {
    let mut out = ZlibEncoder::new(Vec::new(), Compression::fast());
    out.write_all(body.as_bytes()).unwrap();
    db.execute(
        "INSERT INTO frames VALUES('BTCUSDT',?,?)",
        params![ms, out.finish().unwrap()],
    )
    .unwrap();
}

fn lines(path: &Path) -> Vec<String> {
    BufReader::new(GzDecoder::new(fs::File::open(path).unwrap()))
        .lines()
        .map(|line| line.unwrap())
        .collect()
}

fn files(dir: &Path) -> usize {
    fs::read_dir(dir).unwrap().count()
}

#[test]
fn range_format_and_cleanup() {
    let (dir, dest) = (TempDir::new().unwrap(), TempDir::new().unwrap());
    let db = archive(dir.path());
    for (symbol, id, signed) in [
        ("BTCUSDT", 1, 120),
        ("BTCUSDT", 2, -120),
        ("BTCUSDT", 3, 9),
        ("ETHUSDT", 1, 5),
    ] {
        add_trade(&db, symbol, id, signed);
    }
    add_frame(
        &db,
        MS + 2,
        r#"{"ms":1798462861002,"bid":1300.10,"levels":[["B1300",12]]}"#,
    );
    let run = |start, end, min_free| export(dir.path(), dest.path(), start, end, min_free);
    let path = run(Some(MS + 1), Some(MS + 3), 0).unwrap();
    let expected = [
        "CME-Monitor/1".to_owned(),
        format!(r#"{{"symbol":"BTCUSDT","trades":[[{},1,1300.0,120],[{},2,1300.0,-120]]}}"#, MS + 1, MS + 2),
        r#"{"symbol":"BTCUSDT","frames":[{"ms":1798462861002,"bid":1300.10,"levels":[["B1300",12]]}]}"#.to_owned(),
        format!(r#"{{"symbol":"ETHUSDT","trades":[[{},1,1300.0,5]]}}"#, MS + 1),
        r#"{"records": 4}"#.to_owned(),
    ];
    assert_eq!(lines(&path), expected);
    let name = path.file_name().unwrap().to_str().unwrap();
    assert!(
        name.starts_with("Binance-20") && name.ends_with(".cmerec") && name.len() == 37,
        "{name}"
    );

    assert!(run(Some(MS - 3), Some(MS), 0).is_err());
    assert!(run(Some(MS), Some(MS), 0).is_err());
    assert!(run(None, None, u64::MAX)
        .unwrap_err()
        .message
        .contains("5 GiB"));
    assert_eq!(files(dest.path()), 1, "failed exports leave nothing behind");

    // The recorder removes its WAL on a clean stop. Export still works, and leaves the archive alone.
    db.close().unwrap();
    assert_eq!(
        lines(&run(None, None, 0).unwrap()).last().unwrap(),
        r#"{"records": 5}"#
    );
}

#[test]
fn default_is_the_last_hour_in_batches() {
    let dir = TempDir::new().unwrap();
    let db = archive(dir.path());
    db.execute_batch("BEGIN").unwrap();
    add_trade(&db, "BTCUSDT", 0, 7); // Exactly one hour before the end, so still included.
    add_trade(&db, "BTCUSDT", -1, 7);
    for id in 1..=2500 {
        add_trade(&db, "BTCUSDT", id, 7);
    }
    for i in 0..130 {
        add_frame(&db, MS + HOUR_MS - 1 - i, "{}");
    }
    db.execute_batch("COMMIT").unwrap();
    let rows: Vec<Value> = lines(&export(dir.path(), dir.path(), None, None, 0).unwrap())[1..]
        .iter()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    let sizes = |key: &str| {
        rows.iter()
            .filter_map(|row| Some(row.get(key)?.as_array()?.len()))
            .collect::<Vec<_>>()
    };
    assert_eq!(sizes("trades"), [1000, 1000, 501]);
    assert_eq!(sizes("frames"), [60, 60, 10]);
    assert_eq!(rows.last().unwrap(), &json!({"records": 2631}));
}

#[test]
fn missing_or_damaged_archive() {
    let dir = TempDir::new().unwrap();
    assert!(export(dir.path(), dir.path(), None, None, 0)
        .unwrap_err()
        .message
        .contains("找不到錄製庫"));
    assert_eq!(files(dir.path()), 0);
    let db = archive(dir.path());
    add_frame(&db, MS, r#"{"bid":NaN}"#);
    assert_eq!(
        export(dir.path(), dir.path(), None, None, 0)
            .unwrap_err()
            .kind,
        "JSON"
    );
}

#[test]
fn utc_times() {
    assert_eq!(utc("2026-12-28T13:00:00"), Some(1_798_462_800_000));
    assert_eq!(utc("2026-12-28"), None);
}
