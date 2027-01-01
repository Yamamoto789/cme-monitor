//! Synthetic order lifecycles. Nothing here comes from a recorded session, and
//! no expectation is derived from an ATAS label.
use super::*;

const ID: i64 = 40001;
type Row = Option<Level>;

fn at(q: i64, rank: u64) -> Row {
    Some((400, 'A', q, Some(rank)))
}
fn unranked(q: i64) -> Row {
    Some((400, 'A', q, None))
}
fn hit(ms: i64, p: i64, active: i64, qty: i64) -> Print {
    Print {
        ms,
        side: 'B',
        p,
        qty,
        active,
    }
}
#[derive(Default)]
struct Sim(Tracker);
impl Sim {
    fn fill(&mut self, qty: i64, ms: i64) {
        self.0.trade(hit(ms, 400, 90, qty), ID, ms);
    }
    fn book(&mut self, old: Row, new: Row, ms: i64) {
        self.0.order(ID, old, new, ms);
    }
    // One fill and the book updates it caused, in either callback order.
    fn step(&mut self, qty: i64, updates: &[(Row, Row)], ms: i64, trade_first: bool) {
        if trade_first {
            self.fill(qty, ms);
        }
        for &(old, new) in updates {
            self.book(old, new, ms);
        }
        if !trade_first {
            self.fill(qty, ms);
        }
        self.0.tick(ms);
    }
    fn raw(&mut self, ms: i64) -> Vec<Value> {
        self.0.tick(ms);
        list(&self.0, "raw", "iceberg")
    }
}
fn list(t: &Tracker, name: &str, kind: &str) -> Vec<Value> {
    let v = t.view(false);
    let all = if name == "events" {
        &v[name]
    } else {
        &v["audit"][name]
    };
    let all = all.as_array().unwrap();
    all.iter().filter(|e| e["kind"] == kind).cloned().collect()
}
fn facts(e: &Value) -> [i64; 4] {
    ["qty", "hidden", "refreshes", "fills"].map(|k| e[k].as_i64().unwrap())
}

#[test]
fn exhausted_display_counts_every_refill_in_either_callback_order() {
    for split in [false, true] {
        for trade_first in [false, true] {
            let mut s = Sim::default();
            for i in 0..3 {
                let (old, new) = (at(5, 10 + i), at(5, 11 + i));
                let updates = if split {
                    vec![(old, None), (None, new)]
                } else {
                    vec![(old, new)]
                };
                s.step(5, &updates, 1000 + 10 * i as i64, trade_first);
            }
            let raw = s.raw(2000);
            let case = (split, trade_first);
            assert_eq!(raw.len(), 1, "{case:?}");
            assert_eq!(facts(&raw[0]), [15, 10, 3, 3], "{case:?}");
            assert_eq!(raw[0]["priority"], true, "{case:?}");
            assert_eq!(
                (&raw[0]["ms"], &raw[0]["end"]),
                (&json!(1000), &json!(1020))
            );
        }
    }
}
#[test]
fn size_increases_are_not_refills() {
    // Every lot that trades was openly displayed. The owner adds size while one
    // lot is still resting, which also sends the order to the back of the queue.
    for ranked in [false, true] {
        for trade_first in [false, true] {
            for gap in [0, 400] {
                let row = |q, rank| if ranked { at(q, rank) } else { unranked(q) };
                let mut s = Sim::default();
                let mut ms = 1000;
                for i in 0..4 {
                    s.step(9, &[(row(10, i), row(1, i))], ms, trade_first);
                    s.raw(ms + gap);
                    s.book(row(1, i), row(10, i + 1), ms + gap + 10);
                    ms += gap + 20;
                }
                s.step(10, &[(row(10, 4), None)], ms, trade_first);
                assert!(s.raw(ms + 2000).is_empty(), "{ranked} {trade_first} {gap}");
            }
        }
    }
}
#[test]
fn a_mostly_cancelled_order_is_not_refilled() {
    let mut s = Sim::default();
    for i in 0..8 {
        let ms = 1000 + 20 * i as i64;
        s.fill(2, ms);
        s.book(at(8, i), None, ms);
        s.book(None, at(8, i + 1), ms + 5);
    }
    assert!(s.raw(2000).is_empty());
}
#[test]
fn one_fill_larger_than_the_display_proves_a_refill() {
    // Displayed 5, executed 12, so two refreshes happened inside one match.
    for trade_first in [false, true] {
        let mut s = Sim::default();
        s.step(12, &[(at(5, 10), at(3, 11))], 1000, trade_first);
        let raw = s.raw(1400);
        assert_eq!(raw.len(), 1, "{trade_first}");
        assert_eq!(facts(&raw[0]), [12, 7, 1, 1]);
        assert_eq!(raw[0]["end"], 1000);
        // The same fill without a new queue position is one weak refill at most.
        let mut s = Sim::default();
        s.step(12, &[(unranked(5), unranked(3))], 1000, trade_first);
        assert!(s.raw(1400).is_empty());
    }
}
#[test]
fn delete_and_new_keep_the_queue_position_as_evidence() {
    for (ranks, n) in [([10, 11], 1), ([10, 10], 0), ([11, 10], 0)] {
        let mut s = Sim::default();
        s.step(
            5,
            &[(at(5, ranks[0]), None), (None, at(5, ranks[1]))],
            1000,
            true,
        );
        s.step(5, &[(at(5, ranks[1]), None)], 1050, true);
        let raw = s.raw(1500);
        assert_eq!(raw.len(), n, "{ranks:?}");
        assert!(raw.iter().all(|e| facts(e) == [10, 5, 1, 2]));
    }
}
#[test]
fn hidden_quantity_threshold_and_first_time_come_from_fills() {
    let mut s = Sim::default();
    s.step(4, &[(at(4, 1), at(4, 2))], 1000, true);
    s.step(4, &[(at(4, 2), at(4, 3))], 1100, true);
    assert!(s.raw(1150).is_empty()); // 8 executed, 4 displayed
    s.step(1, &[(at(4, 3), at(3, 3))], 1200, true);
    let first = s.raw(1200);
    assert_eq!(facts(&first[0]), [9, 5, 2, 3]);
    assert_eq!(
        (&first[0]["ms"], &first[0]["end"]),
        (&json!(1000), &json!(1200))
    );
    // A later cancel of the remainder is not another execution.
    s.book(at(3, 3), None, 3000);
    assert_eq!(s.raw(3000), first);
}
#[test]
fn event_times_use_the_print_clock_when_a_batch_is_late() {
    let mut s = Sim::default();
    for (i, ms) in [1000, 1200, 1400].into_iter().enumerate() {
        let i = i as u64;
        s.0.trade(hit(ms, 400, 90, 5), ID, 2500);
        s.book(at(5, i), at(5, i + 1), 2500);
    }
    let raw = s.raw(2500);
    assert_eq!(
        (&raw[0]["ms"], &raw[0]["end"]),
        (&json!(1000), &json!(1400))
    );
}
#[test]
fn openly_added_size_is_not_hidden() {
    let mut s = Sim::default();
    // One genuine refill of 5, then 9 lots added in the open.
    s.step(5, &[(at(5, 1), at(5, 2))], 1000, true);
    s.step(4, &[(at(5, 2), at(1, 2))], 1100, true);
    s.book(at(1, 2), at(10, 3), 1150);
    s.step(9, &[(at(10, 3), at(1, 3))], 1200, true);
    assert!(s.raw(1700).is_empty()); // 18 executed, 14 displayed in the open
    s.step(1, &[(at(1, 3), at(5, 4))], 1800, true);
    assert_eq!(facts(&s.raw(1800)[0]), [19, 5, 2, 4]);
}
#[test]
fn a_resting_iceberg_keeps_its_total_between_visits() {
    let mut s = Sim::default();
    for i in 0..4 {
        let ms = 1000 + 8000 * i as i64;
        s.step(5, &[(at(5, i), at(5, i + 1))], ms, true);
        for pause in (500..8000).step_by(500) {
            s.0.tick(ms + pause);
        }
    }
    let raw = s.raw(33_000);
    assert_eq!(raw.len(), 1);
    assert_eq!(facts(&raw[0]), [20, 15, 4, 4]);
    assert_eq!(
        (&raw[0]["ms"], &raw[0]["end"]),
        (&json!(1000), &json!(25_000))
    );
    assert_eq!(s.0.view(false)["audit"]["rawSeq"], 1);
    // State ends with the order.
    s.book(at(5, 4), None, 33_100);
    s.0.tick(36_000);
    assert!(s.0.ice.is_empty());
}
#[test]
fn a_cancel_storm_does_not_blind_the_tracker() {
    let mut s = Sim::default();
    for i in 0..3 * MAX_KEYS as i64 {
        s.0.order(1_000_000 + i, at(1, 1), None, 1000 + i / 20);
    }
    assert!(s.0.ice.len() <= MAX_KEYS);
    let ms = 1000 + 3 * MAX_KEYS as i64 / 20;
    for i in 0..3 {
        s.step(5, &[(at(5, i), at(5, i + 1))], ms + i as i64, true);
    }
    assert_eq!(s.raw(ms + 10).len(), 1);
    assert!(s.0.ice.len() <= MAX_KEYS);
}
#[test]
fn an_iceberg_that_outlives_the_history_keeps_its_serial() {
    let native = |ms, qty| Print {
        side: 'A',
        ..hit(ms, 400, ID, qty)
    };
    let sweeps = |t: &mut Tracker, ms: i64| {
        for i in 0..70 {
            for step in 0..2 {
                let x = hit(ms + 10 * i, 500 + step, 700 + i, 1);
                t.trade(x, 0, x.ms);
                t.annotate(10, x, 0, x.ms);
            }
        }
    };
    let mut s = Sim::default();
    for i in 0..2 {
        s.step(5, &[(at(5, i), at(5, i + 1))], 1000 + i as i64, true);
    }
    let first = s.raw(1001)[0]["id"].clone();
    s.0.iceberg(15, native(1002, 12), 7);
    let label = list(&s.0, "native", "iceberg")[0]["id"].clone();
    sweeps(&mut s.0, 1100);
    assert!(s.raw(2500).is_empty()); // pushed out by newer sweeps
    let seq = |t: &Tracker| {
        let v = t.view(false);
        [
            v["audit"]["rawSeq"].clone(),
            v["audit"]["nativeSeq"].clone(),
        ]
    };
    let before = seq(&s.0);
    s.step(5, &[(at(5, 2), at(5, 3))], 2600, true);
    // A local update must not turn a labelled iceberg back into a candidate.
    assert!(list(&s.0, "events", "iceberg").is_empty());
    s.0.iceberg(13, native(2600, 17), 12);
    let (raw, label2) = (s.raw(2600), list(&s.0, "native", "iceberg"));
    assert_eq!((&raw[0]["id"], &label2[0]["id"]), (&first, &label));
    assert_eq!(facts(&raw[0]), [15, 10, 3, 3]);
    assert_eq!(label2[0]["ms"], 1002);
    assert_eq!(seq(&s.0), before);
}

// A small matching model with known answers. `refills` and `revealed` are what really
// came out of the reserve. Callback order varies per fill or lags by a whole step.
#[test]
fn random_lifecycles_match_the_known_reserve() {
    lifecycles(1..=3000, true);
}

#[test]
fn iceberg_holdout_reports_detection_and_size_errors_separately() {
    let report = lifecycles(100001..=130000, false);
    eprintln!("{report:?}");
    assert_eq!(report.positives, 15000);
    assert_eq!(report.negatives, 15000);
    assert_eq!(report.false_positives, 0);
    assert!(report.hits * 100 >= 98 * report.positives);
    assert!(report.hidden_high * 100 < report.positives);
    assert!(report.refreshes_high * 100 < report.positives);
}

#[derive(Default, Debug)]
struct Report {
    positives: usize,
    negatives: usize,
    hits: usize,
    false_positives: usize,
    hidden_high: usize,
    refreshes_high: usize,
}

fn lifecycles(seeds: std::ops::RangeInclusive<u64>, strict: bool) -> Report {
    let mut report = Report::default();
    let mut found = [[0; 2]; 8];
    for seed in seeds {
        let (mut high, mut over, mut signalled) = (false, false, false);
        let mut state = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15);
        let mut roll = |n: i64| {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            (state % n as u64) as i64
        };
        let (iceberg, amends, split) = (seed % 2 == 0, seed % 3 != 0, roll(2) == 0);
        // 0 fills first, 1 updates first, 2 either, 3 fills up to one step late.
        let order = roll(4);
        let display = 1 + roll(12);
        let mut reserve = if iceberg { 200 } else { 0 };
        let (mut shown, mut rank, mut ms) = (display, 1, 1000);
        let (mut executed, mut refills, mut revealed) = (0, 0, 0);
        let mut late: Option<(i64, i64)> = None;
        let mut s = Sim::default();
        for _ in 0..30 {
            let pause = if roll(5) == 0 { 7000 } else { 120 };
            let until = ms + 1 + roll(pause);
            // The bridge sends an empty batch when nothing else arrives.
            while ms + 400 < until {
                ms += 400;
                s.0.tick(ms);
            }
            ms = until;
            let old = at(shown, rank);
            let total = shown + reserve;
            if amends && roll(3) == 0 {
                if roll(2) == 0 || shown == 1 {
                    shown += 1 + roll(12);
                    rank += 1;
                } else {
                    shown -= 1 + roll(shown - 1);
                }
                if let Some((q, then)) = late.take() {
                    s.fill(q, then);
                }
                s.book(old, at(shown, rank), ms);
            } else {
                // Often the whole display, sometimes part of it or far more.
                let q = match roll(4) {
                    0 => 1 + roll(shown),
                    1 => shown + roll(2 * display),
                    _ => shown,
                }
                .min(total);
                executed += q;
                let mut left = shown - q;
                if left <= 0 && reserve > 0 {
                    while left <= 0 && reserve > 0 {
                        let more = display.min(reserve);
                        (left, reserve, revealed) = (left + more, reserve - more, revealed + more);
                    }
                    // Lots that also trade away at once never show up as a refresh.
                    refills += i64::from(left > 0);
                    rank += 1;
                }
                shown = left;
                let new = if shown > 0 { at(shown, rank) } else { None };
                let refreshed = new.is_some() && new.unwrap().3 != old.unwrap().3;
                let updates = if split && refreshed {
                    vec![(old, None), (None, new)]
                } else {
                    vec![(old, new)]
                };
                if let Some((q, then)) = late.take() {
                    s.fill(q, then);
                }
                let first = order == 0 || (order == 2 && roll(2) == 0);
                if first {
                    s.fill(q, ms);
                }
                for (old, new) in updates {
                    s.book(old, new, ms);
                }
                if order == 3 && roll(3) != 0 {
                    late = Some((q, ms));
                } else if !first {
                    s.fill(q, ms);
                }
            }
            s.0.tick(ms);
            for e in list(&s.0, "raw", "iceberg") {
                let [qty, hidden, refreshes, _] = facts(&e);
                high |= hidden > revealed;
                over |= refreshes > refills;
                signalled = true;
                assert!(iceberg, "seed {seed}: no reserve, yet {e}");
                // Late fills mixed with open changes can fit more than one history.
                // Only then may the lower bound slip, never the kind of order.
                if strict && (order < 3 || !amends) {
                    assert!(hidden <= revealed, "seed {seed}: {hidden} > {revealed}");
                    assert!(refreshes <= refills, "seed {seed}: {refreshes} > {refills}");
                }
                assert!(qty <= executed);
                let (start, end) = (e["ms"].as_i64().unwrap(), e["end"].as_i64().unwrap());
                assert!(start >= 1000 && start <= end && end <= ms);
            }
            if shown == 0 {
                break;
            }
        }
        if let Some((q, then)) = late {
            s.fill(q, then);
        }
        let raw = s.raw(ms + GRACE);
        assert!(raw.len() <= 1, "seed {seed}");
        if let Some(e) = raw.first() {
            let [_, hidden, refreshes, _] = facts(e);
            high |= hidden > revealed;
            over |= refreshes > refills;
            signalled = true;
        }
        let truth = iceberg && executed - display >= 5 && refills > 0;
        report.positives += usize::from(truth);
        report.negatives += usize::from(!truth);
        report.hits += usize::from(truth && !raw.is_empty());
        report.false_positives += usize::from(!truth && signalled);
        report.hidden_high += usize::from(high);
        report.refreshes_high += usize::from(over);
        if !strict || !iceberg {
            continue;
        }
        let i = order as usize * 2 + usize::from(amends);
        found[i][0] += usize::from(truth);
        found[i][1] += raw.len();
        // With fills first and no open changes the arithmetic is exact.
        if i == 0 {
            assert_eq!(raw.len(), usize::from(truth), "seed {seed}");
        }
        if let Some(e) = raw.first() {
            let [qty, hidden, refreshes, _] = facts(e);
            assert_eq!(qty, executed, "seed {seed}");
            if i == 0 {
                assert_eq!(
                    (hidden, refreshes),
                    (executed - display, refills),
                    "seed {seed}"
                );
            }
        }
    }
    if !strict {
        return report;
    }
    // [icebergs past the threshold, icebergs reported], without and with open changes.
    for (i, [truth, raw]) in found.into_iter().enumerate() {
        assert!(truth > 100 && raw <= truth, "{i}: {raw} of {truth}");
        assert!(i % 2 == 1 || raw == truth, "{i}: {raw} of {truth}");
    }
    report
}

#[test]
fn an_earlier_small_print_cannot_hide_a_stop_cascade() {
    for native in [false, true] {
        for (lead, last, qty, n) in [
            (60, 160, 50, 1),
            (60, 161, 50, 0), // the qualifying prints are 101 ms apart
            (60, 120, 49, 0), // the first lot is already outside the window
            (120, 120, 49, 0),
        ] {
            let mut t = Tracker::default();
            for x in [
                hit(1000, 400, 1, 1),
                hit(1000 + lead, 400, 2, 50),
                hit(1000 + last, 402, 3, qty),
            ] {
                if native {
                    t.annotate(8, x, 0, x.ms);
                } else {
                    t.trade(x, 0, x.ms);
                }
            }
            let found = list(&t, if native { "native" } else { "raw" }, "stop");
            assert_eq!(found.len(), n, "{native} {lead} {last} {qty}");
            assert!(found.iter().all(|e| {
                (&e["ms"], &e["qty"], &e["orders"], &e["native"])
                    == (&json!(1060), &json!(100), &json!(2), &json!(native))
            }));
        }
    }
}
#[test]
fn a_print_belongs_to_one_stop_cascade_only() {
    let mut t = Tracker::default();
    for (ms, p, id, qty) in [
        (1000, 400, 1, 60),
        (1090, 402, 2, 60),
        (1150, 404, 3, 60), // with the 1090 print alone this would qualify again
        (1190, 406, 4, 60),
    ] {
        t.trade(hit(ms, p, id, qty), 0, ms);
    }
    let raw = list(&t, "raw", "stop");
    let seen: Vec<_> = raw
        .iter()
        .map(|e| (e["ms"].clone(), e["qty"].clone()))
        .collect();
    assert_eq!(seen, [(json!(1150), json!(120)), (json!(1000), json!(120))]);
    // One aggressor of any size is a sweep, never a cascade of stops.
    let mut t = Tracker::default();
    for (ms, p) in [(1000, 400), (1050, 402), (1120, 404), (1180, 406)] {
        t.trade(hit(ms, p, 1, 500), 0, ms);
    }
    assert!(list(&t, "raw", "stop").is_empty());
}
#[test]
fn a_late_label_replaces_the_local_stop_candidate_it_overlaps() {
    // The label starts one print later, so the two events have different keys.
    let prints = [
        hit(1000, 400, 1, 10),
        hit(1010, 400, 2, 50),
        hit(1020, 402, 3, 50),
    ];
    let mut t = Tracker::default();
    for x in prints {
        t.trade(x, 0, x.ms);
    }
    t.tick(1500);
    let local = list(&t, "events", "stop");
    assert_eq!((local.len(), &local[0]["native"]), (1, &json!(false)));
    for x in &prints[1..] {
        t.annotate(8, *x, 0, 1600);
    }
    let chart = list(&t, "events", "stop");
    assert_eq!((chart.len(), &chart[0]["native"]), (1, &json!(true)));
    assert_eq!(chart[0]["id"], local[0]["id"]);
    // Both audits stay independent of that merge.
    let one = |name| {
        let v = list(&t, name, "stop");
        (v.len(), v[0]["qty"].clone())
    };
    assert_eq!(
        (one("raw"), one("native")),
        ((1, json!(110)), (1, json!(100)))
    );
    // A label elsewhere says nothing about this candidate.
    let mut t = Tracker::default();
    for x in prints {
        t.trade(x, 0, x.ms);
    }
    t.tick(1500);
    for x in &prints[1..] {
        t.annotate(8, Print { p: x.p + 20, ..*x }, 0, 1600);
    }
    assert_eq!(list(&t, "events", "stop").len(), 2);
}

#[test]
fn one_label_must_not_erase_a_second_cascade_at_the_same_prices() {
    let mut t = Tracker::default();
    let first = [hit(1000, 400, 1, 50), hit(1010, 402, 2, 50)];
    let other = [hit(1500, 400, 3, 50), hit(1510, 402, 4, 50)];
    for x in first.into_iter().chain(other) {
        t.trade(x, 0, x.ms);
    }
    t.tick(1900);
    assert_eq!(list(&t, "events", "stop").len(), 2);
    for x in first {
        t.annotate(8, x, 0, 2000);
    }
    let chart = list(&t, "events", "stop");
    assert_eq!(chart.len(), 2);
    assert!(chart
        .iter()
        .any(|e| e["ms"] == 1500 && e["native"] == false));
    assert!(chart.iter().any(|e| e["ms"] == 1000 && e["native"] == true));
}

#[test]
fn small_stop_sweep_survives_late_classification_and_distinct_sides() {
    for label_first in [false, true] {
        let mut t = Tracker::default();
        let a = hit(1000, 400, 91, 1);
        let b = hit(1001, 401, 91, 2);
        if label_first {
            t.annotate(8, a, 1, 1010);
        }
        for x in [a, b] {
            t.trade(x, 0, x.ms);
        }
        t.tick(1400);
        if !label_first {
            t.annotate(8, a, 1, 1450);
        }
        let v = t.view(false);
        assert_eq!(v["events"].as_array().unwrap().len(), 1);
        assert_eq!(v["events"][0]["stopTagged"], true);
        assert_eq!(v["events"][0]["qty"], 3);
        assert_eq!(v["audit"]["nativeSeq"], 0);
        assert_eq!(v["audit"]["rawSeq"], 1);
    }
    let mut t = Tracker::default();
    for x in [hit(1000, 400, 91, 1), hit(1001, 401, 91, 2)] {
        t.trade(x, 0, x.ms);
    }
    t.annotate(
        9,
        Print {
            side: 'A',
            ..hit(1000, 400, 91, 1)
        },
        1,
        1040,
    );
    t.tick(1600);
    assert_eq!(t.counts(), [0, 1, 0]);
    assert!(t.view(false)["events"][0].get("stopTagged").is_none());
}

#[test]
fn sweep_alignment_is_unambiguous_and_keeps_original_times() {
    for (offset, count) in [(0, 1), (251, 1), (1500, 1), (1501, 0)] {
        let mut t = Tracker::default();
        for x in [hit(3000, 400, 88888888, 2), hit(3001, 401, 88888888, 1)] {
            t.trade(x, 0, x.ms);
            t.annotate(
                10,
                Print {
                    ms: x.ms - offset,
                    ..x
                },
                0,
                x.ms + 100,
            );
        }
        t.tick(3600);
        assert_eq!(t.sweep_links().len(), count);
        let view = t.view(false);
        assert_eq!(view["audit"]["raw"][0]["end"], 3001);
        assert_eq!(view["audit"]["native"][0]["end"], 3001 - offset);
        assert!(!view.to_string().contains("88888888"));
        assert!(t.view(true)["audit"].get("sweepLinks").is_none());
        if count > 0 {
            assert_eq!(view["events"][0]["end"], 3001);
            assert_eq!(view["events"][0]["clockShift"], offset);
            assert_eq!(t.counts(), [0, 1, 0]);
            assert_eq!(view["audit"]["sweepLinks"], json!([[1, 1]]));
        }
    }
    let mut t = Tracker::default();
    for x in [hit(3000, 400, 91, 1), hit(3001, 401, 91, 2)] {
        t.trade(x, 0, x.ms);
        t.annotate(10, Print { active: 92, ..x }, 0, x.ms);
        t.annotate(
            11,
            Print {
                side: 'A',
                p: 900 - x.p,
                ..x
            },
            0,
            x.ms,
        );
    }
    assert!(t.sweep_links().is_empty());
    for x in [hit(3300, 400, 91, 1), hit(3301, 401, 91, 2)] {
        t.trade(x, 0, x.ms);
        t.annotate(10, x, 0, x.ms);
    }
    assert!(t.sweep_links().is_empty());
}

#[test]
fn label_first_aligns_only_after_complete_agreement() {
    let mut t = Tracker::default();
    for x in [hit(1000, 400, 23, 1), hit(1001, 401, 23, 3)] {
        t.annotate(10, x, 0, 1300);
    }
    for x in [hit(1400, 400, 23, 1), hit(1401, 401, 23, 2)] {
        t.trade(x, 0, x.ms);
    }
    let v = t.view(false);
    assert_eq!(v["events"][0]["end"], 1001);
    assert!(v["events"][0].get("clockShift").is_none());
    t.trade(hit(1402, 401, 23, 1), 0, 1402); // total now matches, print count differs
    assert!(t.view(false)["events"][0].get("clockShift").is_none());
    let mut t = Tracker::default();
    for x in [hit(1000, 400, 23, 1), hit(1001, 401, 23, 3)] {
        t.annotate(10, x, 0, 1300);
    }
    for x in [hit(1400, 400, 23, 1), hit(1401, 401, 23, 3)] {
        t.trade(x, 0, x.ms);
    }
    assert_eq!(t.view(false)["events"][0]["clockShift"], 400);
    for x in [hit(1600, 400, 23, 1), hit(1601, 401, 23, 3)] {
        t.trade(x, 0, x.ms);
    }
    assert!(t.view(false)["events"][0].get("clockShift").is_none());
    assert!(t.sweep_links().is_empty());
}

#[test]
fn chain_absorbs_member_sweeps_once_without_adding_their_volume() {
    for late in [false, true] {
        let mut t = Tracker {
            provider: 1,
            ..Default::default()
        };
        let prints = [
            hit(1000, 400, 17, 45),
            hit(1001, 401, 19, 30),
            hit(1002, 402, 19, 25),
        ];
        for x in prints {
            t.trade(x, 0, x.ms);
        }
        if late {
            t.tick(1450);
            assert_eq!(t.counts(), [0, 1, 0]);
        }
        for x in prints {
            t.annotate(8, x, 0, 1500);
        }
        t.tick(1650);
        let v = t.view(false);
        assert_eq!(t.counts(), [0, 0, 1]);
        assert_eq!(v["events"][0]["crossed"], true);
        assert_eq!(v["events"][0]["qty"], 100);
        assert_eq!(v["audit"]["rawSeq"], 2);
        assert_eq!(v["audit"]["nativeSeq"], 1);
        if late {
            assert_eq!(v["withdrawn"], json!([1]));
        }
        assert!(t.view(true).get("withdrawn").is_none());
    }
}
