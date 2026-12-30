//! Live-only ATAS classification. Raw prints are the only volume source.
//! Annotation callbacks supply evidence and never enter Book::trade.
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};

const WINDOW: i64 = 100;
const HISTORY: usize = 64;
const MAX_KEYS: usize = 8192;
const GRACE: i64 = 350;

#[derive(Clone, Copy)]
pub struct Print {
    pub ms: i64,
    pub side: char,
    pub p: i64,
    pub qty: i64,
    pub active: i64,
}
#[derive(Clone, Default)]
struct Event {
    id: u64,
    kind: &'static str,
    side: char,
    ms: i64,
    end: i64,
    lo: i64,
    hi: i64,
    qty: i64,
    orders: usize,
    fills: usize,
    hidden: i64,
    refreshes: u32,
    priority: bool,
    native: bool,
    // Never include exchange keys in outbound JSON.
    key: i64,
}
impl Event {
    fn public(&self) -> Value {
        json!({"id":self.id,"kind":self.kind,"side":self.side,"ms":self.ms,
            "end":self.end,"lo":self.lo,"hi":self.hi,"qty":self.qty,"orders":self.orders,
            "fills":self.fills,"hidden":self.hidden,"refreshes":self.refreshes,
            "priority":self.priority,"native":self.native})
    }
}

#[derive(Default)]
struct Cluster {
    event: Event,
    ids: HashSet<i64>,
    last: i64,
}
impl Cluster {
    fn add(&mut self, t: Print, kind: &'static str, native: bool) -> Option<Event> {
        let e = &mut self.event;
        let forward = if t.side == 'B' {
            t.p >= self.last
        } else {
            t.p <= self.last
        };
        if e.side != t.side
            || t.ms < e.end
            || t.ms - e.ms > WINDOW
            || !forward
            || (kind == "sweep" && e.key != t.active)
            || self.ids.len() >= MAX_KEYS
        {
            *e = Event {
                kind,
                side: t.side,
                ms: t.ms,
                lo: t.p,
                hi: t.p,
                key: t.active,
                native,
                ..Default::default()
            };
            self.ids.clear();
        }
        self.last = t.p;
        self.ids.insert(t.active);
        e.end = t.ms;
        e.qty += t.qty;
        e.orders = self.ids.len();
        e.fills += 1;
        e.lo = e.lo.min(t.p);
        e.hi = e.hi.max(t.p);
        let pass = if kind == "sweep" {
            e.hi > e.lo
        } else {
            e.qty >= 100 && e.hi - e.lo >= 2 && (native || e.orders >= 2)
        };
        pass.then(|| e.clone())
    }
}

#[derive(Default)]
struct Events {
    history: VecDeque<Event>,
    next: u64,
}
impl Events {
    fn publish(&mut self, mut e: Event) {
        let prior = self.history.iter().position(|v| {
            v.kind == e.kind
                && v.side == e.side
                && if e.kind == "iceberg" {
                    v.key == e.key && v.lo == e.lo
                } else {
                    v.key == e.key
                        && (v.ms == e.ms || (v.native != e.native && (v.ms - e.ms).abs() <= 1000))
                }
        });
        if let Some(i) = prior {
            let old = &self.history[i];
            if old.native && !e.native {
                return;
            }
            if old.native == e.native && old.end > e.end {
                return;
            }
            e.id = old.id;
            self.history.remove(i);
        } else {
            self.next += 1;
            e.id = self.next;
        }
        self.history.push_front(e);
        self.history.truncate(HISTORY);
    }
    fn public(&self, settling: bool) -> Vec<Value> {
        self.history
            .iter()
            .take(if settling { 0 } else { HISTORY })
            .map(Event::public)
            .collect()
    }
}

#[derive(Default)]
struct Ice {
    start: i64,
    last: i64,
    peak: i64,
    executed: i64,
    fills: usize,
    cut: i64,
    unpaired: i64,
    hit: bool,
    refills: u32,
    priority: bool,
}
impl Ice {
    fn pair(&mut self) {
        let matched = self.unpaired.min(self.cut);
        if matched > 0 {
            self.hit = true;
            self.unpaired -= matched;
            self.cut -= matched;
        }
    }
}

#[derive(Default)]
pub struct Tracker {
    pub prints: u64,
    pub active: u64,
    pub annotated: u64,
    pub provider: i64,
    pub flagged: [u64; 3],
    events: Events,
    // Audit only. Neither history feeds the merged chart events or each other:
    // `raw` never sees annotations, `native` never sees local inference.
    raw: Events,
    native: Events,
    ticked: i64,
    sweep: Cluster,
    stop: Cluster,
    ats_sweep: Cluster,
    ats_stop: Cluster,
    // Hold local classifications briefly for the independent annotation callback.
    pending: VecDeque<Event>,
    last_annotated: i64,
    classified: HashMap<i64, i64>,
    seen: HashMap<i64, i64>,
    ice: HashMap<(i64, i64, char), Ice>,
    last_gc: i64,
}
impl Tracker {
    pub fn view(&self, settling: bool) -> Value {
        json!({"active":self.active,"prints":self.prints,"annotated":self.annotated,"events":self.events.public(settling),"flagged":self.flagged,"provider":self.provider,
            "audit":{"raw":self.raw.public(settling),"native":self.native.public(settling),
                "rawSeq":self.raw.next,"nativeSeq":self.native.next,"at":self.ticked}})
    }
    pub fn counts(&self) -> [usize; 3] {
        ["iceberg", "sweep", "stop"]
            .map(|k| self.events.history.iter().filter(|e| e.kind == k).count())
    }
    fn hold(&mut self, event: Event) {
        if let Some(e) = self
            .pending
            .iter_mut()
            .rev()
            .take(4)
            .find(|e| e.kind == event.kind && e.key == event.key && e.ms == event.ms)
        {
            *e = event;
        } else {
            if self.pending.len() >= 1024 {
                self.pending.pop_front();
            }
            self.pending.push_back(event);
        }
    }
    pub fn tick(&mut self, ms: i64) {
        self.ticked = ms;
        while self.pending.front().is_some_and(|e| ms - e.end >= GRACE) {
            let e = self.pending.pop_front().unwrap();
            let suppressed = match e.kind {
                "stop" => {
                    self.provider == 1
                        || (self.last_annotated > 0 && self.last_annotated >= e.ms - 1500)
                }
                "sweep" => self.classified.contains_key(&e.key),
                _ => false,
            };
            if !suppressed {
                self.events.publish(e);
            }
        }
        if ms - self.last_gc >= 500 {
            self.last_gc = ms;
            self.ice.retain(|_, x| ms - x.last <= 5000);
            self.classified.retain(|_, v| ms - *v <= 2500);
            self.seen.retain(|_, v| ms - *v <= 5000);
        }
    }
    fn ice_entry(&mut self, key: (i64, i64, char), ms: i64) -> Option<&mut Ice> {
        if self.ice.len() >= MAX_KEYS && !self.ice.contains_key(&key) {
            return None;
        }
        let x = self.ice.entry(key).or_default();
        if x.start == 0 || ms - x.last > 5000 || ms < x.last {
            *x = Ice {
                start: ms,
                ..Default::default()
            };
        }
        if ms - x.last > 1500 {
            x.cut = 0;
            x.unpaired = 0;
            x.hit = false;
        }
        x.last = ms;
        Some(x)
    }
    pub fn trade(&mut self, t: Print, passive: i64, now: i64) {
        self.prints += 1;
        self.active += u64::from(t.active > 0);
        if t.active <= 0 || t.side == 'N' {
            self.sweep = Cluster::default();
            self.stop = Cluster::default();
        } else {
            if let Some(e) = self.sweep.add(t, "sweep", false) {
                self.raw.publish(e.clone());
                self.hold(e);
            }
            if let Some(e) = self.stop.add(t, "stop", false) {
                self.raw.publish(e.clone());
                self.hold(e);
            }
        }
        if passive <= 0 || t.side == 'N' {
            return;
        }
        let key = (passive, t.p, if t.side == 'B' { 'A' } else { 'B' });
        if let Some(x) = self.ice_entry(key, now) {
            x.executed += t.qty;
            x.fills += 1;
            x.unpaired += t.qty;
            x.pair();
            self.check_ice(key);
        }
    }
    // Old and new are absolute price, side, quantity, queue priority.
    pub fn order(&mut self, id: i64, old: Option<Level>, new: Option<Level>, ms: i64) {
        let Some((p, s, q, pri)) = old.or(new) else {
            return;
        };
        let key = (id, p, s);
        if new.is_some_and(|v| v.0 != p || v.1 != s) {
            self.ice.remove(&key);
            return;
        }
        let prev = old.map_or(0, |v| v.2);
        let next = new.map_or(0, |v| v.2);
        let renewed = old.is_some() && pri.is_some() && new.is_some_and(|v| v.3 > pri);
        if prev <= next && !self.ice.contains_key(&key) {
            return;
        }
        let Some(x) = self.ice_entry(key, ms) else {
            return;
        };
        x.peak = x.peak.max(q).max(next);
        if prev > next {
            x.cut += prev - next;
            x.pair();
        }
        // Same visible quantity with changed priority and a passive execution
        // can represent a full refill without a separate reduction callback.
        if renewed && next >= prev && x.unpaired > 0 {
            x.hit = true;
            x.unpaired = 0;
        }
        if x.hit && (next > prev || (renewed && next == prev)) {
            x.refills += 1;
            x.hit = false;
            x.priority |= renewed;
        }
        self.check_ice(key);
    }
    fn check_ice(&mut self, key: (i64, i64, char)) {
        let x = &self.ice[&key];
        let hidden = x.executed - x.peak;
        if x.peak == 0 || hidden < 5 || x.refills < if x.priority { 1 } else { 2 } {
            return;
        }
        let e = Event {
            kind: "iceberg",
            key: key.0,
            side: key.2,
            lo: key.1,
            hi: key.1,
            ms: x.start,
            end: x.last,
            qty: x.executed,
            fills: x.fills,
            orders: 1,
            hidden,
            priority: x.priority,
            refreshes: x.refills,
            ..Default::default()
        };
        self.raw.publish(e.clone());
        self.events.publish(e);
    }
    pub fn annotate(&mut self, kind: i64, t: Print, serial: i64, now: i64) {
        if serial > 0 && self.seen.contains_key(&serial) {
            return;
        }
        if serial > 0 && self.seen.len() < MAX_KEYS {
            self.seen.insert(serial, now);
        }
        self.annotated += 1;
        self.last_annotated = now;
        if t.active <= 0 {
            return;
        }
        let stop = matches!(kind, 8 | 9);
        let sweep = matches!(kind, 10 | 11);
        if (sweep || stop) && self.classified.len() < MAX_KEYS {
            self.classified.insert(t.active, now);
        }
        // A late ATAS stop classification supersedes a tentative local sweep.
        // Defer display of cascades whenever a native stream is active.
        if stop {
            self.events
                .history
                .retain(|e| e.native || e.kind != "sweep" || e.key != t.active);
            self.flagged[2] += 1;
            self.ats_sweep = Cluster::default();
            if let Some(e) = self.ats_stop.add(t, "stop", true) {
                self.native.publish(e.clone());
                self.events.publish(e);
            }
        } else if sweep {
            self.flagged[1] += 1;
            if let Some(e) = self.ats_sweep.add(t, "sweep", true) {
                self.native.publish(e.clone());
                self.events.publish(e);
            }
        }
    }
    pub fn iceberg(&mut self, kind: i64, t: Print, hidden: i64) {
        if t.active <= 0 || hidden < 5 {
            return;
        }
        self.flagged[0] += 1;
        // Each history supplies its own prior: the chart may inherit local fills,
        // refills and start time, but the native audit must never do so.
        for events in [&mut self.events, &mut self.native] {
            let prior = events.history.iter().find(|v| {
                v.kind == "iceberg" && v.key == t.active && v.lo == t.p && v.side == t.side
            });
            let e = Event {
                kind: "iceberg",
                key: t.active,
                side: t.side,
                ms: prior.map_or(t.ms, |e| e.ms.min(t.ms)),
                end: t.ms,
                lo: t.p,
                hi: t.p,
                qty: t.qty,
                orders: 1,
                hidden,
                priority: kind >= 14,
                native: true,
                fills: prior.map_or(0, |e| e.fills),
                refreshes: prior.map_or(0, |e| e.refreshes),
                ..Default::default()
            };
            events.publish(e);
        }
    }
}
type Level = (i64, char, i64, Option<u64>);

#[cfg(test)]
mod tests {
    use super::*;
    fn p(ms: i64, active: i64, price: i64, qty: i64) -> Print {
        Print {
            ms,
            side: 'B',
            active,
            p: price,
            qty,
        }
    }
    #[test]
    fn sweep_groups_by_aggressor_not_just_time_and_price() {
        let mut t = Tracker::default();
        for x in [
            p(1000, 1, 400, 10),
            p(1010, 2, 401, 10),
            p(1020, 0, 402, 10),
            p(1030, 3, 403, 10),
        ] {
            t.trade(x, 0, x.ms);
        }
        t.tick(1500);
        assert_eq!(t.counts(), [0; 3]);
        for x in [
            p(2000, 55, 401, 50),
            p(2050, 55, 402, 40),
            p(2100, 55, 403, 20),
        ] {
            t.trade(x, 0, x.ms);
        }
        t.tick(2500);
        assert_eq!(t.counts(), [0, 1, 0]);
        let e = &t.events.history[0];
        assert_eq!((e.qty, e.fills, e.orders, e.hi - e.lo), (110, 3, 1, 2));
    }
    #[test]
    fn stop_requires_range_volume_time_and_classification() {
        for (elapsed, qty, range, n) in [
            (100, 50, 2, 1),
            (101, 50, 2, 0),
            (99, 49, 2, 0),
            (99, 50, 1, 0),
        ] {
            let mut t = Tracker::default();
            for x in [p(1000, 7, 400, 50), p(1000 + elapsed, 8, 400 + range, qty)] {
                t.annotate(8, x, 0, x.ms + 5);
            }
            assert_eq!(t.counts(), [0, 0, n]);
            if n == 1 {
                assert!(t.events.history[0].native);
            }
        }
    }
    #[test]
    fn raw_cascades_are_only_candidates_and_annotations_take_precedence() {
        for annotated in [false, true] {
            let mut t = Tracker::default();
            for x in [p(1000, 77, 400, 50), p(1010, 78, 402, 50)] {
                t.trade(x, 0, x.ms);
                if annotated {
                    t.annotate(6, x, 0, x.ms + 10);
                }
            }
            t.tick(1600);
            if annotated {
                assert_eq!(t.counts(), [0; 3]);
            } else {
                assert_eq!(t.counts(), [0, 0, 1]);
                assert!(!t.events.history[0].native);
            }
        }
    }
    #[test]
    fn late_native_stop_supersedes_local_sweep() {
        let mut t = Tracker::default();
        for x in [p(1000, 42, 400, 40), p(1010, 42, 402, 60)] {
            t.trade(x, 0, x.ms);
        }
        t.tick(1500);
        assert_eq!(t.counts(), [0, 1, 0]);
        for x in [p(1000, 42, 400, 40), p(1010, 42, 402, 60)] {
            t.annotate(8, x, 0, 1700);
        }
        assert_eq!(t.counts(), [0, 0, 1]);
    }
    #[test]
    fn native_stops_cannot_also_be_sweeps() {
        let mut t = Tracker::default();
        for x in [p(1000, 92, 400, 55), p(1020, 92, 402, 45)] {
            t.trade(x, 0, x.ms);
            t.annotate(8, x, x.ms, x.ms + 8);
            t.annotate(8, x, x.ms, x.ms + 8);
        }
        t.tick(1600);
        assert_eq!(t.counts(), [0, 0, 1]);
        assert_eq!(t.events.history[0].qty, 100);
    }
    #[test]
    fn annotation_and_raw_do_not_double_count_sell_sweep() {
        let mut t = Tracker::default();
        for mut x in [
            p(1000, 77777777, 404, 7),
            p(1020, 77777777, 402, 5),
            p(1030, 77777777, 401, 3),
        ] {
            x.side = 'A';
            t.trade(x, 0, x.ms);
            t.annotate(11, x, 0, x.ms + 20);
        }
        t.tick(1500);
        assert_eq!(t.counts(), [0, 1, 0]);
        let e = &t.events.history[0];
        assert!(e.native);
        assert_eq!((e.qty, e.side, e.lo, e.hi), (15, 'A', 401, 404));
        assert!(!t.view(false).to_string().contains("77777777"));
        assert_eq!(t.view(true)["events"], json!([]));
    }
    #[test]
    fn iceberg_requires_passive_fills_and_refills_then_can_be_upgraded() {
        let mut t = Tracker::default();
        let l = Some((400, 'A', 5, Some(10)));
        for i in 0..2 {
            let ms = 1000 + i * 50;
            t.order(40001, l, None, ms);
            t.trade(p(ms, 90, 400, 5), 40001, ms);
            t.order(40001, None, l, ms);
        }
        assert_eq!(t.counts(), [1, 0, 0]);
        let e = &t.events.history[0];
        assert_eq!((e.side, e.hidden, e.qty, e.refreshes), ('A', 5, 10, 2));
        let id = e.id;
        t.iceberg(
            15,
            Print {
                side: 'A',
                ..p(1100, 40001, 400, 15)
            },
            10,
        );
        assert_eq!(t.counts(), [1, 0, 0]);
        let e = &t.events.history[0];
        assert!(e.native && e.priority);
        assert_eq!((e.id, e.hidden), (id, 10));
        assert!(!t.view(false).to_string().contains("40001"));
    }
    #[test]
    fn no_ice_on_cancellations_or_other_passive_id() {
        let mut t = Tracker::default();
        let l = Some((400, 'A', 5, Some(10)));
        for i in 0..6 {
            let ms = 1000 + i * 50;
            t.order(11, l, None, ms);
            t.trade(p(ms, 90, 400, 5), 12, ms);
            t.order(11, None, l, ms);
        }
        assert_eq!(t.counts(), [0; 3]);
        t.tick(9000);
        assert!(t.ice.is_empty());
    }
    fn audit(t: &Tracker) -> Value {
        t.view(false)["audit"].clone()
    }
    fn len(v: &Value) -> usize {
        v.as_array().unwrap().len()
    }
    #[test]
    fn audit_starts_empty_and_reports_last_tick() {
        let mut t = Tracker::default();
        assert_eq!(
            audit(&t),
            json!({"raw":[],"native":[],"rawSeq":0,"nativeSeq":0,"at":0})
        );
        t.tick(1234);
        t.tick(1250);
        assert_eq!(audit(&t)["at"], 1250);
    }
    #[test]
    fn audit_raw_ignores_annotations_and_provider() {
        let run = |provider, kind: Option<i64>| {
            let mut t = Tracker {
                provider,
                ..Default::default()
            };
            // One aggressor sweeps; the second completes a local stop candidate.
            for x in [
                p(1000, 71, 400, 50),
                p(1010, 71, 402, 30),
                p(1020, 72, 402, 30),
            ] {
                if let Some(k) = kind {
                    t.annotate(k, x, 0, x.ms);
                }
                t.trade(x, 0, x.ms);
            }
            // Published with the candidate itself, not after the display grace.
            assert_eq!(len(&audit(&t)["raw"]), 2);
            t.tick(1600);
            t
        };
        let base = run(0, None);
        let expected = audit(&base);
        assert_eq!(base.counts(), [0, 1, 1]);
        assert_eq!(expected["rawSeq"], 2);
        assert_eq!(
            (len(&expected["native"]), &expected["nativeSeq"]),
            (0, &json!(0))
        );
        // Cascade, stop and sweep annotations, with the classification stream on.
        for (kind, chart, native) in [(6, [0, 1, 0], 0), (8, [0, 0, 1], 1), (10, [0, 1, 0], 1)] {
            let t = run(1, Some(kind));
            let a = audit(&t);
            assert_eq!(t.counts(), chart);
            assert_eq!(a["raw"], expected["raw"]);
            assert_eq!(a["rawSeq"], 2);
            assert_eq!(
                (len(&a["native"]), &a["nativeSeq"]),
                (native, &json!(native))
            );
            assert!(a["raw"]
                .as_array()
                .unwrap()
                .iter()
                .all(|e| e["native"] == false));
            assert!(a["native"]
                .as_array()
                .unwrap()
                .iter()
                .all(|e| e["native"] == true));
        }
    }
    #[test]
    fn audit_updates_keep_ids_and_histories_are_bounded_separately() {
        let mut t = Tracker::default();
        for i in 0..70 {
            let ms = 1000 + i * 200;
            for x in [
                p(ms, 500 + i, 400, 1),
                p(ms + 10, 500 + i, 401, 1),
                p(ms + 20, 500 + i, 402, 1),
            ] {
                t.trade(x, 0, x.ms);
                if i < 3 {
                    t.annotate(10, x, 0, x.ms);
                }
            }
        }
        let a = audit(&t);
        assert_eq!((len(&a["raw"]), len(&a["native"])), (HISTORY, 3));
        assert_eq!((&a["rawSeq"], &a["nativeSeq"]), (&json!(70), &json!(3)));
        for (list, top) in [("raw", 70), ("native", 3)] {
            for (i, e) in a[list].as_array().unwrap().iter().enumerate() {
                assert_eq!(e["id"], top - i);
                assert_eq!((&e["fills"], &e["qty"]), (&json!(3), &json!(3)));
            }
        }
    }
    #[test]
    fn audit_native_iceberg_never_inherits_local_evidence() {
        let ats = |ms, qty| Print {
            side: 'A',
            ..p(ms, 40001, 400, qty)
        };
        let local = |t: &mut Tracker| {
            let l = Some((400, 'A', 5, Some(10)));
            for i in 0..2 {
                let ms = 1000 + i * 50;
                t.order(40001, l, None, ms);
                t.trade(p(ms, 90, 400, 5), 40001, ms);
                t.order(40001, None, l, ms);
            }
        };
        let mut t = Tracker::default();
        local(&mut t);
        let raw = audit(&t)["raw"].clone();
        t.iceberg(13, ats(1100, 15), 10);
        t.iceberg(15, ats(1200, 20), 15);
        let v = t.view(false);
        let (chart, a) = (&v["events"][0], &v["audit"]);
        assert_eq!((&chart["ms"], &chart["fills"]), (&json!(1000), &json!(2)));
        assert_eq!(chart["refreshes"], 2);
        assert_eq!(a["raw"], raw);
        assert_eq!(
            a["native"],
            json!([{"id":1,"kind":"iceberg","side":"A","ms":1100,"end":1200,"lo":400,"hi":400,
                "qty":20,"orders":1,"fills":0,"hidden":15,"refreshes":0,"priority":true,"native":true}])
        );
        // The reverse arrival order must not hide the local candidate either.
        let mut t = Tracker::default();
        t.iceberg(15, ats(1000, 15), 10);
        local(&mut t);
        assert_eq!(audit(&t)["raw"], raw);
        assert_eq!((t.counts(), t.events.history[0].native), ([1, 0, 0], true));
    }
    #[test]
    fn audit_hides_samples_while_settling_and_never_exposes_keys() {
        let mut t = Tracker::default();
        for x in [
            p(1000, 88888888, 400, 50),
            p(1010, 88888888, 402, 30),
            p(1020, 88888889, 402, 30),
        ] {
            t.trade(x, 77777777, x.ms);
            t.annotate(8, x, 66_666_000_000 + x.ms, x.ms);
        }
        t.iceberg(15, p(1030, 99999999, 400, 15), 10);
        t.tick(1500);
        let v = t.view(false);
        assert_eq!(
            (len(&v["audit"]["raw"]), len(&v["audit"]["native"])),
            (2, 2)
        );
        let keys = |e: &Value| e.as_object().unwrap().keys().cloned().collect::<Vec<_>>();
        for list in ["raw", "native"] {
            for e in v["audit"][list].as_array().unwrap() {
                assert_eq!(keys(e), keys(&v["events"][0]));
            }
        }
        let text = v.to_string();
        for id in ["8888888", "77777777", "66666", "99999999"] {
            assert!(!text.contains(id));
        }
        assert_eq!(
            t.view(true)["audit"],
            json!({"raw":[],"native":[],"rawSeq":2,"nativeSeq":2,"at":1500})
        );
    }
}
