use super::{
    writer::{log_path, Options},
    *,
};
use crate::{feed::encode, fixture, pb::RequestLogin};
use std::{
    fs,
    path::PathBuf,
    time::{Duration, Instant},
};

type Event = (u8, f64, Vec<u8>);
/// Two synthetic sessions with a disconnect, at fixed times 10 ms apart.
fn events() -> &'static [Event] {
    static EVENTS: std::sync::OnceLock<Vec<Event>> = std::sync::OnceLock::new();
    EVENTS.get_or_init(|| {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("source.cmelog");
        let mut f = Feed(
            Default::default(),
            Some(Recorder::new(&path, "H7", 40).unwrap()),
        );
        for session in 0..2 {
            fixture::populate(&mut f).unwrap();
            for _ in 0..12 {
                fixture::pulse(&mut f).unwrap();
                f.reconcile(crate::now());
            }
            if session == 0 {
                f.1.as_ref().unwrap().push(CLEAR, crate::now(), &[]);
            }
        }
        f.1.take().unwrap().finish().unwrap();
        read(&path)
            .into_iter()
            .enumerate()
            .map(|(i, (kind, _, raw))| (kind, 1000. + i as f64 * 0.01, raw))
            .collect()
    })
}
fn read(path: &Path) -> Vec<Event> {
    let mut r = Reader::open(path).unwrap();
    let mut out = vec![];
    while let Some(rec) = r.next().unwrap() {
        out.push((rec.kind, rec.at, rec.raw));
        assert_eq!(r.index, out.len() as u64);
    }
    assert_eq!(r.total, out.len() as u64);
    assert!(r.next().unwrap().is_none());
    out
}
fn state(feed: &Feed) -> String {
    feed.0
        .iter()
        .map(|(s, m)| format!("{s}{}{}", m.view(0), m.pending()))
        .collect()
}
/// State after each event of an uninterrupted replay, without any file involved.
fn states(events: &[Event]) -> Vec<String> {
    let mut feed = Feed::default();
    events
        .iter()
        .map(|(kind, at, raw)| {
            let rec = Record {
                kind: *kind,
                at: *at,
                raw: raw.clone(),
            };
            rec.apply(&mut feed, "H7", 40).unwrap();
            state(&feed)
        })
        .collect()
}
fn small() -> Options {
    Options {
        segment: 4096,
        ..Options::default()
    }
}
fn write(path: &Path, options: Options, events: &[Event]) -> Result<()> {
    let r = Recorder::with(path, "H7", 40, options)?;
    for (kind, at, raw) in events {
        r.push(*kind, *at, raw);
    }
    r.finish()
}
fn files(path: &Path) -> Vec<PathBuf> {
    (1..=segment::highest(path).unwrap())
        .map(|n| segment::part(path, n))
        .collect()
}
fn stopped(path: &Path) -> serde_json::Value {
    let log = fs::read_to_string(log_path(path)).unwrap();
    let last: serde_json::Value = serde_json::from_str(log.lines().last().unwrap()).unwrap();
    assert_eq!(last["event"], "stop");
    last
}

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
}

#[test]
fn continuous_files_and_seek_match_replay_from_start() {
    let events = events();
    let states = states(events);
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("es.cmelog");
    write(&path, small(), events).unwrap();
    let files = files(&path);
    assert!(files.len() > 5, "{} files", files.len());
    assert_eq!(files[1], dir.path().join("es.0002.cmelog"));
    assert!(files.iter().all(|p| fs::metadata(p).unwrap().len() <= 4096));
    assert_eq!(read(&path), events);
    assert!(verify(&path).is_ok());
    assert_eq!(Reader::open(&files[1]).err(), Some(FIRST));

    // Every position, both exactly on an event and between two events.
    for (i, expected) in states.iter().enumerate() {
        for time in [events[i].1, events[i].1 + 0.004] {
            if time > events.last().unwrap().1 {
                assert_eq!(seek(&path, time).err(), Some(OUTSIDE));
                continue;
            }
            let found = seek(&path, time).unwrap();
            assert_eq!(found.reader.index, i as u64 + 1);
            assert_eq!(found.at, events[i].1);
            assert!(state(&found.feed) == *expected, "state differs at {i}");
        }
        // Hidden book state must agree as well, so later events give equal results.
        if i % 40 == 0 {
            let mut found = seek(&path, events[i].1).unwrap();
            let mut at = i;
            while let Some(rec) = found.reader.next().unwrap() {
                rec.apply(&mut found.feed, "H7", 40).unwrap();
                at += 1;
                assert!(state(&found.feed) == states[at], "{i} continued to {at}");
            }
            assert_eq!(at + 1, events.len());
        }
    }
    assert_eq!(seek(&path, 999.).err(), Some(OUTSIDE));
    // The second session never reads the first.
    let clear = events.iter().position(|e| e.0 == CLEAR).unwrap();
    assert!(seek(&path, events[clear].1).unwrap().feed.0.is_empty());
    let last = seek(&path, events.last().unwrap().1).unwrap();
    assert_eq!(last.applied as usize, events.len() - clear - 1);
    assert_eq!(parse_time(&path, "+1.5"), Ok(1001.5));
    assert_eq!(parse_time(&path, "1767225600000"), Ok(1767225600.));
    assert!(parse_time(&path, "-1").is_err() && parse_time(&path, "x").is_err());
}

#[test]
fn full_disk_keeps_a_verified_prefix_and_reports_the_gap() {
    let events = events();
    let states = states(events);
    let dir = tempfile::tempdir().unwrap();
    let whole = dir.path().join("whole.cmelog");
    write(&whole, small(), events).unwrap();
    let total: u64 = files(&whole)
        .iter()
        .map(|p| fs::metadata(p).unwrap().len())
        .sum();
    let mut lost = 0;
    for quota in (200..total).step_by(331) {
        let path = dir.path().join(format!("full-{quota}.cmelog"));
        let options = Options {
            quota: Some(quota),
            ..small()
        };
        let error = write(&path, options, events).unwrap_err();
        assert!(error.contains("磁碟空間不足"), "{error}");
        let report = stopped(&path);
        let kept = report["records"].as_u64().unwrap() as usize;
        if report["gap"].is_object() {
            assert_eq!(
                report["gap"]["records"].as_u64().unwrap() as usize,
                events.len() - kept
            );
            assert_eq!(report["gap"]["to"], events.last().unwrap().1);
            lost += 1;
        }
        assert!(report["stoppedEarlyAt"].is_number() && report["error"] == error);
        assert!(kept == 0 || report["peakBytesPerSecond"].as_u64().unwrap() > 0);
        if kept == 0 {
            assert!(Reader::open(&path).is_err());
            continue;
        }
        assert_eq!(
            report["gap"]["from"].as_f64().unwrap_or(events[kept - 1].1),
            events[kept - 1].1
        );
        assert_eq!(read(&path), events[..kept]);
        let found = seek(&path, events[kept - 1].1).unwrap();
        assert!(state(&found.feed) == states[kept - 1]);
        assert!(verify(&path).is_err(), "unfinished recording reported");
    }
    assert!(lost > 10);
}

#[test]
fn overflow_stops_with_an_exact_prefix_and_statistics() {
    let events = events();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("slow.cmelog");
    let options = Options {
        queue: 8,
        ..small()
    };
    let hold = options.hold.clone();
    let blocked = hold.lock().unwrap();
    let r = Recorder::with(&path, "H7", 40, options).unwrap();
    for (kind, at, raw) in events {
        r.push(*kind, *at, raw);
    }
    assert!(r.failed() && !r.capped());
    drop(blocked);
    assert!(r.finish().unwrap_err().contains("寫入跟不上"));
    let kept = read(&path);
    // The writer may already hold one event besides the queue.
    assert!((8..=9).contains(&kept.len()));
    assert_eq!(kept, events[..kept.len()]);
    let report = stopped(&path);
    assert!(report["queueHighRecords"].as_u64().unwrap() >= 8);
    assert!(report["queueHighBytes"].as_u64().unwrap() > 0);
    assert!(report["peakBytesPerSecond"].as_u64().unwrap() > 0);
    assert!(report["stoppedEarlyAt"].is_number());
    assert_eq!(report["gap"]["from"], kept.last().unwrap().1);
    assert_eq!(report["gap"]["to"], events.last().unwrap().1);
    assert_eq!(
        report["gap"]["records"].as_u64().unwrap() as usize,
        events.len() - kept.len()
    );
    // The file itself is intact, but says why it ended.
    assert!(verify(&path).is_ok());
    assert!(ending(&load(&path).unwrap()).unwrap().contains("提前停止"));
}

#[test]
fn interrupted_file_is_usable_to_its_last_check() {
    let events = events();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("es.cmelog");
    write(&path, small(), events).unwrap();
    let files = files(&path);
    let last = files.last().unwrap();
    let before = load(&path).unwrap().last().unwrap().header.clone().unwrap();
    let bytes = fs::read(last).unwrap();
    for cut in 0..bytes.len() {
        fs::write(last, &bytes[..cut]).unwrap();
        assert!(verify(&path).is_err());
        let kept = read(&path);
        assert!(kept.len() as u64 >= before.base);
        assert_eq!(kept, events[..kept.len()]);
        assert_eq!(
            fs::read(last).unwrap(),
            bytes[..cut],
            "never repaired in place"
        );
    }
    // Only the final footer is missing, so no event is lost.
    assert_eq!(read(&path), events);

    // A live recorder leaves a check behind without being closed.
    let live = dir.path().join("live.cmelog");
    let r = Recorder::new(&live, "H7", 40).unwrap();
    for (kind, at, raw) in events {
        r.push(*kind, *at, raw);
    }
    let copy = dir.path().join("killed.cmelog");
    let start = Instant::now();
    loop {
        fs::copy(&live, &copy).unwrap();
        if Reader::open(&copy).is_ok_and(|r| r.total == events.len() as u64) {
            break;
        }
        assert!(start.elapsed() < Duration::from_secs(10));
        std::thread::sleep(Duration::from_millis(50));
    }
    assert_eq!(read(&copy), events);
    assert_eq!(verify(&copy), Err(UNFINISHED));
    r.finish().unwrap();
    assert!(verify(&live).is_ok());
}

#[test]
fn damage_and_missing_files_fail_closed_but_spare_other_sessions() {
    let events = events();
    let states = states(events);
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("es.cmelog");
    write(&path, small(), events).unwrap();
    let files = files(&path);
    let originals: Vec<_> = files.iter().map(|p| fs::read(p).unwrap()).collect();
    let restore = |i: usize| fs::write(&files[i], &originals[i]).unwrap();

    // Any changed byte before the last file is an error. In the last one, a changed
    // length may look like an interruption, but still yields only confirmed events.
    for (i, original) in originals.iter().enumerate() {
        for offset in (0..original.len()).step_by(7) {
            let mut bytes = original.clone();
            bytes[offset] ^= 1;
            fs::write(&files[i], &bytes).unwrap();
            assert!(verify(&path).is_err(), "file {i} byte {offset}");
            if let Ok(mut r) = Reader::open(&path) {
                assert_eq!(i, files.len() - 1);
                let mut n = 0;
                while let Some(rec) = r.next().unwrap() {
                    assert_eq!((rec.kind, rec.at, rec.raw), events[n]);
                    n += 1;
                }
            }
        }
        restore(i);
    }

    // The second session starts in a later file and does not need the broken one.
    let clear = events.iter().position(|e| e.0 == CLEAR).unwrap();
    let end = events.len() - 1;
    for missing in [false, true] {
        if missing {
            fs::remove_file(&files[1]).unwrap();
        } else {
            fs::write(&files[1], b"broken").unwrap();
        }
        assert_eq!(
            Reader::open(&path).err(),
            Some(if missing { MISSING } else { DAMAGED })
        );
        assert_eq!(seek(&path, events[clear - 1].1).err(), Some(NO_START));
        assert!(state(&seek(&path, events[end].1).unwrap().feed) == states[end]);
        restore(1);
    }
    // A removed last file is noticed from the previous ending.
    fs::remove_file(files.last().unwrap()).unwrap();
    assert_eq!(verify(&path), Err(CONTINUES));
    restore(files.len() - 1);
    assert_eq!(read(&path), events);

    // A file from another recording never joins this one.
    let other = dir.path().join("other.cmelog");
    write(&other, small(), events).unwrap();
    fs::copy(segment::part(&other, 2), &files[1]).unwrap();
    assert_eq!(Reader::open(&path).err(), Some(DAMAGED));
    restore(1);

    // Leftover parts block a new recording and stay untouched.
    fs::remove_file(&files[0]).unwrap();
    assert!(Recorder::new(&path, "H7", 40).is_err());
    assert!(!path.exists());
    assert_eq!(fs::read(&files[1]).unwrap(), originals[1]);
    // Old statistics alone do not, and are kept.
    for file in &files[1..] {
        fs::remove_file(file).unwrap();
    }
    let old = fs::read_to_string(log_path(&path)).unwrap();
    write(&path, Options::default(), events).unwrap();
    let new = fs::read_to_string(log_path(&path)).unwrap();
    assert!(new.starts_with(&old) && new.len() > old.len());
    assert_ne!(
        stopped(&path)["recording"],
        serde_json::from_str::<serde_json::Value>(old.lines().next().unwrap()).unwrap()
            ["recording"]
    );
}

#[test]
fn an_existing_next_file_is_never_overwritten() {
    let events = events();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("es.cmelog");
    let r = Recorder::with(&path, "H7", 40, small()).unwrap();
    let taken = segment::part(&path, 3);
    fs::write(&taken, b"user file").unwrap();
    for (kind, at, raw) in events {
        r.push(*kind, *at, raw);
    }
    assert!(r.finish().unwrap_err().contains("未覆蓋"));
    assert_eq!(fs::read(&taken).unwrap(), b"user file");
    let kept = stopped(&path)["records"].as_u64().unwrap() as usize;
    assert!(kept > 0 && kept < events.len());
    assert_eq!(read(&path), events[..kept]);
}

#[test]
fn clock_steps_keep_playback_order() {
    let mut events = events()[..60].to_vec();
    // The clock runs ahead for ten events, then is corrected.
    for e in &mut events[20..30] {
        e.1 += 5.;
    }
    let states = states(&events);
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("clock.cmelog");
    write(&path, small(), &events).unwrap();
    let late: u64 = load(&path).unwrap().iter().map(|p| p.index.late).sum();
    assert_eq!(late, 30);
    for time in [events[19].1, events[45].1, events[25].1] {
        // Same rule as playback, which stops at the first event later than the target.
        let n = events.iter().position(|e| e.1 > time).unwrap();
        let found = seek(&path, time).unwrap();
        assert_eq!(found.reader.index as usize, n);
        assert!(state(&found.feed) == states[n - 1]);
    }
}

#[test]
fn former_single_files_stay_readable() {
    let events = events();
    let mut bytes = b"CMELOG01H7\0\x28\0".to_vec();
    for (kind, at, raw) in events {
        bytes.extend_from_slice(&segment::prefix(*kind, *at, raw.len()));
        bytes.extend_from_slice(raw);
    }
    bytes.push(255);
    bytes.extend_from_slice(&crc32fast::hash(&bytes[..bytes.len() - 1]).to_le_bytes());
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("old.cmelog");
    fs::write(&path, &bytes).unwrap();
    assert_eq!(read(&path), events);
    assert!(verify(&path).is_ok());
    let states = states(events);
    for i in [0, 50, events.len() - 1] {
        assert!(state(&seek(&path, events[i].1).unwrap().feed) == states[i]);
    }
    let mut damaged = bytes.clone();
    damaged[16] ^= 1;
    for bad in [damaged, bytes[..bytes.len() - 1].to_vec()] {
        fs::write(&path, bad).unwrap();
        assert_eq!(Reader::open(&path).err(), Some(CORRUPT));
        assert_eq!(verify(&path), Err(CORRUPT));
    }
}

/// Manual check on a small real volume: CME_TAPE_VOLUME=/Volumes/... cargo test -- --ignored
#[test]
#[ignore]
fn real_full_volume() {
    let events = events();
    let path = PathBuf::from(std::env::var_os("CME_TAPE_VOLUME").unwrap()).join("full.cmelog");
    let r = Recorder::with(
        &path,
        "H7",
        40,
        Options {
            segment: 1024 * 1024,
            ..Options::default()
        },
    )
    .unwrap();
    let mut sent = vec![];
    'fill: loop {
        for (kind, at, raw) in events {
            if r.failed() {
                break 'fill;
            }
            while r.pending() > 128 * 1024 && !r.failed() {
                std::thread::yield_now();
            }
            r.push(*kind, *at, raw);
            sent.push((*kind, *at, raw.clone()));
        }
    }
    let error = r.finish().unwrap_err();
    assert!(error.contains("磁碟空間不足"), "{error}");
    let kept = read(&path);
    assert!(kept.len() > events.len() && kept == sent[..kept.len()]);
    println!(
        "{error} · {} / {} · {} files",
        kept.len(),
        sent.len(),
        files(&path).len()
    );
}

/// Manual timing over a large synthetic recording: CME_TAPE_BENCH=/dir cargo test -- --ignored
#[test]
#[ignore]
fn long_recording_timing() {
    let events = events();
    let path = PathBuf::from(std::env::var_os("CME_TAPE_BENCH").unwrap()).join("long.cmelog");
    let session = &events[..events.iter().position(|e| e.0 == CLEAR).unwrap()];
    let changes = &session[session.len() - 60..];
    let r = Recorder::with(
        &path,
        "H7",
        40,
        Options {
            segment: 64 * 1024 * 1024,
            ..Options::default()
        },
    )
    .unwrap();
    let start = Instant::now();
    let mut n = 0u64;
    for (kind, _, raw) in session.iter().chain(changes.iter().cycle().take(2_400_000)) {
        while r.pending() > 128 * 1024 && !r.failed() {
            std::thread::sleep(Duration::from_micros(200));
        }
        r.push(*kind, 1000. + n as f64 * 0.001, raw);
        n += 1;
    }
    r.finish().unwrap();
    println!(
        "write {n} events in {:.2?} {}",
        start.elapsed(),
        stopped(&path)
    );
    let bytes: u64 = files(&path)
        .iter()
        .map(|p| fs::metadata(p).unwrap().len())
        .sum();
    println!("{bytes} bytes in {} files", files(&path).len());
    for at in [0.01, 0.5, 1.] {
        let start = Instant::now();
        let found = seek(&path, 1000. + (n - 1) as f64 * 0.001 * at).unwrap();
        println!(
            "seek {at} applied {} in {:.2?}",
            found.applied,
            start.elapsed()
        );
    }
}
