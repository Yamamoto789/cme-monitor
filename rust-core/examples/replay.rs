//! Deterministic offline stress test. Does not include WebSocket, Python, Protobuf or UI.
use cme_book::book::{Book, Update};
use std::time::Instant;

fn main() {
    let mut b = Book::new("ESH7".into(), 0);
    let depth = (0..40)
        .map(|i| (400 + i, if i < 20 { 'B' } else { 'A' }, 64))
        .collect();
    b.mbp(3, Some(depth), 0.);
    for n in 0..14 {
        let now = f64::from(n) * 0.3;
        b.reconcile(now);
        for (p, tag) in b.requests() {
            let tag = tag.unwrap();
            b.ack(&tag, true, now);
            let side = if p < 420 { 'B' } else { 'A' };
            let rows = (0..64)
                .map(|i| (p, side, (p * 100 + i).to_string(), 1, Some(i as u64)))
                .collect();
            b.snapshot(&tag, 1, true, rows, now);
        }
    }
    assert_eq!(b.rows().iter().filter(|r| r.3 == Some(64)).count(), 40);
    let start = Instant::now();
    let count = 1_000_000;
    let mut totals = [64; 40];
    for i in 0..count {
        let now = 5.0 + i as f64 / 100_000.0;
        let index = i % 40;
        let p = 400 + index as i64;
        let side = if p < 420 { 'B' } else { 'A' };
        let add = (i / (40 * 64)) % 2 == 0;
        let id = (p * 100 + (i / 40 % 64) as i64).to_string();
        totals[index] += if add { 1 } else { -1 };
        b.update(
            p,
            None,
            Update {
                seq: i as u64 + 2,
                action: 2,
                id,
                side: Some(side),
                size: Some(if add { 2 } else { 1 }),
                priority: None,
            },
            now,
        );
        b.mbp(7, Some(vec![(p, side, totals[index])]), now);
        if i % 30_000 == 0 {
            b.reconcile(now);
        }
    }
    let elapsed = start.elapsed();
    assert!(b.requests().is_empty());
    for (i, row) in b.rows().iter().rev().enumerate() {
        assert_eq!((row.0, row.2, row.3), (400 + i as i64, totals[i], Some(64)));
    }
    println!("{count} MBO changes + {count} MBP updates, 40 prices x 64 orders, {elapsed:?}, {:.0} changes/s (including MBP), all totals checked", count as f64/elapsed.as_secs_f64());
}
