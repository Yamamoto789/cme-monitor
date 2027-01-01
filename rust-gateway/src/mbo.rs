//! Live-only ATAS classification. Raw prints are the only volume source.
//! Annotation callbacks supply evidence and never enter Book::trade.
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};

mod alignment;

const WINDOW: i64 = 100;
const HISTORY: usize = 64;
const MAX_KEYS: usize = 8192;
const MAX_ICE: usize = 1024;
const GRACE: i64 = 350;
// A fill and the book update it caused may arrive in either order, this far apart.
const PAIR: i64 = 1500;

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
    stop_tagged: bool,
    crossed: bool,
    chart_clock: Option<(i64, i64)>,
    // Never include exchange keys in outbound JSON.
    key: i64,
}
impl Event {
    fn public(&self) -> Value {
        let mut row = json!({"id":self.id,"kind":self.kind,"side":self.side,"ms":self.ms,
            "end":self.end,"lo":self.lo,"hi":self.hi,"qty":self.qty,"orders":self.orders,
            "fills":self.fills,"hidden":self.hidden,"refreshes":self.refreshes,
            "priority":self.priority,"native":self.native});
        if self.stop_tagged {
            row["stopTagged"] = json!(true);
        }
        if self.crossed {
            row["crossed"] = json!(true);
        }
        if let Some((ms, end)) = self.chart_clock {
            row["clockShift"] = json!(end - self.end);
            row["ms"] = json!(ms);
            row["end"] = json!(end);
        }
        row
    }
    // Whether both describe one occurrence, whichever source saw it first.
    fn same(&self, e: &Event) -> bool {
        self.kind == e.kind
            && self.side == e.side
            && if self.native == e.native {
                self.key == e.key && self.ms == e.ms
            } else {
                // A label may start a cascade at another print than local inference.
                if e.kind == "sweep" {
                    return self.key == e.key && self.end.abs_diff(e.end) <= PAIR as u64;
                }
                (self.ms - e.ms).abs() <= 1000
                    && (self.key == e.key
                        || (e.kind == "stop"
                            && self.ms <= e.end
                            && e.ms <= self.end
                            && self.lo <= e.hi
                            && e.lo <= self.hi))
            }
    }
}

#[derive(Default)]
struct Cluster {
    event: Event,
    // Prints behind the event, oldest first. Prices only move with the aggressor.
    run: VecDeque<Print>,
    ids: HashMap<i64, usize>,
    formed: bool,
}
impl Cluster {
    fn add(&mut self, t: Print, kind: &'static str, native: bool) -> Option<Event> {
        let forward = self.run.back().is_some_and(|last| {
            if t.side == 'B' {
                t.p >= last.p
            } else {
                t.p <= last.p
            }
        });
        let mut fresh = self.event.side != t.side
            || t.ms < self.event.end
            || !forward
            || (kind == "sweep" && self.event.key != t.active)
            || self.run.len() >= MAX_KEYS;
        if !fresh && t.ms - self.event.ms > WINDOW {
            // Prints of a finished event are never reused. Until a stop run qualifies,
            // an early print must not anchor the window and hide what follows it.
            fresh = kind == "sweep" || self.formed;
            while !fresh && self.run.front().is_some_and(|v| t.ms - v.ms > WINDOW) {
                self.drop_first();
            }
        }
        if fresh {
            self.event = Event::default();
            self.run.clear();
            self.ids.clear();
            self.formed = false;
        }
        self.run.push_back(t);
        *self.ids.entry(t.active).or_default() += 1;
        let first = self.run[0];
        self.event = Event {
            kind,
            side: t.side,
            ms: first.ms,
            end: t.ms,
            lo: first.p.min(t.p),
            hi: first.p.max(t.p),
            qty: self.event.qty + t.qty,
            orders: self.ids.len(),
            fills: self.run.len(),
            key: first.active,
            native,
            ..Default::default()
        };
        let e = &self.event;
        self.formed = if kind == "sweep" {
            e.hi > e.lo
        } else {
            e.qty >= 100 && e.hi - e.lo >= 2 && (native || e.orders >= 2)
        };
        self.formed.then(|| e.clone())
    }
    fn drop_first(&mut self) {
        let Some(t) = self.run.pop_front() else {
            return;
        };
        self.event.qty -= t.qty;
        if let Some(n) = self.ids.get_mut(&t.active) {
            *n -= 1;
            if *n == 0 {
                self.ids.remove(&t.active);
            }
        }
    }
}

#[derive(Default)]
struct Events {
    history: VecDeque<Event>,
    // Last state of each iceberg. One that outlives the history keeps its serial.
    ice: HashMap<IceKey, Event>,
    next: u64,
}
impl Events {
    fn publish(&mut self, mut e: Event) {
        let place = (e.key, e.lo, e.side);
        let ice = e.kind == "iceberg";
        let prior = if ice {
            self.ice.get(&place)
        } else {
            // One late label replaces at most one local occurrence. Prefer an
            // existing label, then an identical aggressor and the nearest start.
            self.history
                .iter()
                .filter(|v| v.same(&e))
                .min_by_key(|v| (!v.native, v.key != e.key, v.ms.abs_diff(e.ms)))
        };
        if let Some(old) = prior {
            if old.native && !e.native {
                return;
            }
            if old.native == e.native && old.end > e.end {
                return;
            }
            e.id = old.id;
            self.history.retain(|v| v.id != e.id);
        } else {
            self.next += 1;
            e.id = self.next;
        }
        if ice {
            if self.ice.len() >= MAX_ICE && !self.ice.contains_key(&place) {
                let oldest = self.ice.iter().min_by_key(|(_, v)| v.end).map(|(&k, _)| k);
                self.ice.remove(&oldest.unwrap());
            }
            self.ice.insert(place, e.clone());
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

// Exchange order ID, price, resting side.
type IceKey = (i64, i64, char);

/// Visible size that grew or went to the back of the queue. The exchange refreshes a
/// native iceberg only once its display is used up, while an owner may add size at any
/// time. It counts as a refill only if passive fills cover all `need` lots shown before.
struct Refill {
    need: i64,
    grown: i64,
    renewed: bool,
    at: i64,
}
/// One resting order at one price. `start` and `end` are print times. All other times
/// are gateway times.
#[derive(Default)]
struct Ice {
    start: i64,
    end: i64,
    touched: i64,
    executed: i64,
    fills: usize,
    // Shown size and queue position in the latest update, None until one arrives.
    shown: Option<i64>,
    rank: Option<u64>,
    // Openly displayed: the largest size, and the first one plus later additions.
    peak: i64,
    open: i64,
    // Reductions still without a fill, and fills still without a reduction. Fills keep
    // their own size, because the update after a fill reflects all of it.
    cut: i64,
    cut_at: i64,
    spare: i64,
    unpaired: VecDeque<i64>,
    split: bool,
    filled_at: i64,
    waiting: Vec<Refill>,
    refills: u32,
    priority: bool,
    hidden: i64,
}
impl Ice {
    fn expire(&mut self, ms: i64) {
        if ms - self.cut_at > PAIR {
            self.cut = 0;
        }
        if ms - self.filled_at > PAIR {
            self.spare = 0;
            self.unpaired.clear();
            self.split = false;
        }
        self.waiting.retain(|r| ms - r.at <= PAIR);
    }
    // A plain reduction has the first claim on a fill, a possible refill the second.
    fn pair(&mut self) {
        let matched = self.spare.min(self.cut);
        self.cut -= matched;
        self.take(matched);
    }
    fn take(&mut self, mut n: i64) {
        self.spare -= n;
        while let Some(left) = self.unpaired.front_mut().filter(|_| n > 0) {
            let used = n.min(*left);
            *left -= used;
            n -= used;
            self.split = *left > 0;
            if !self.split {
                self.unpaired.pop_front();
            }
        }
    }
    // One fill may fit several changes. A returned ID whose fills are all known needs no
    // more proof. Otherwise prefer the same batch, then the least extra size, and
    // none while that one still lacks its fill.
    fn refill(&mut self) -> bool {
        let before = self.refills;
        while let Some(i) = (0..self.waiting.len())
            .rev()
            .min_by_key(|&i| {
                (
                    self.waiting[i].need > 0,
                    self.waiting[i].at != self.filled_at,
                    self.waiting[i].grown,
                )
            })
            .filter(|&i| self.waiting[i].need <= self.spare)
        {
            let r = self.waiting.remove(i);
            self.take(r.need);
            // The rest of that fill came out of the size just added. It cannot vouch
            // for another change as well.
            if std::mem::take(&mut self.split) {
                self.spare -= self.unpaired.pop_front().unwrap_or(0);
            }
            self.open -= r.grown;
            self.refills += 1;
            self.priority |= r.renewed;
            // When updates run ahead of fills, the others may still be owed theirs.
            for other in &mut self.waiting {
                other.at = other.at.max(r.at);
            }
        }
        self.refills > before
    }
    // A partly filled order that still rests keeps its total between visits.
    fn live(&self, ms: i64) -> bool {
        let idle = ms - self.touched;
        idle <= PAIR
            || self.fills > 0
                && match self.shown {
                    Some(q) => q > 0,
                    None => idle <= 5000,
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
    stop_marks: HashMap<(i64, char), alignment::StopMark>,
    withdrawn: VecDeque<u64>,
    // Audit only. Per-aggressor callback flags never feed either detector.
    labels: HashMap<(i64, char), (i64, u8)>,
    seen: HashMap<i64, i64>,
    ice: HashMap<IceKey, Ice>,
    // Fills that may complete an earlier refill, checked once their own update had
    // time to claim them.
    due: VecDeque<(i64, IceKey)>,
    // Recheck only keys touched by this batch, after all its reductions have arrived.
    batch_fills: Vec<IceKey>,
    last_gc: i64,
    purged: i64,
}
impl Tracker {
    pub fn view(&self, settling: bool) -> Value {
        let mut view = json!({"active":self.active,"prints":self.prints,"annotated":self.annotated,"events":self.events.public(settling),"flagged":self.flagged,"provider":self.provider,
            "audit":{"raw":self.raw.public(settling),"native":self.native.public(settling),
                "rawSeq":self.raw.next,"nativeSeq":self.native.next,"at":self.ticked}});
        if !settling {
            view["audit"]["sweepLinks"] = json!(self.sweep_links());
            if !self.withdrawn.is_empty() {
                view["withdrawn"] = json!(self.withdrawn);
            }
        }
        if !settling && !self.raw.history.is_empty() {
            // Export only local serials and flags. Callback time and tape
            // receipt time can differ, so these are hints, never scored hits.
            let flags: Vec<_> = self
                .raw
                .history
                .iter()
                .filter(|e| e.kind == "sweep")
                .map(|e| {
                    let bits = self
                        .labels
                        .get(&(e.key, e.side))
                        .filter(|(ms, _)| ms.abs_diff(e.end) <= 1500)
                        .map_or(0, |v| v.1);
                    (e.id, bits)
                })
                .collect();
            view["audit"]["sweepLabels"] = json!(flags);
        }
        view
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
        while let Some(key) = self.batch_fills.pop() {
            if let Some(x) = self.ice.get_mut(&key) {
                if x.waiting.last().is_some_and(|r| r.at == x.filled_at) && x.refill() {
                    self.check_ice(key);
                }
            }
        }
        while self.pending.front().is_some_and(|e| ms - e.end >= GRACE) {
            let e = self.pending.pop_front().unwrap();
            if e.kind == "sweep" {
                self.chart_sweep(e);
                continue;
            }
            let suppressed = match e.kind {
                "stop" => {
                    self.provider == 1
                        || (self.last_annotated > 0 && self.last_annotated >= e.ms - 1500)
                }
                _ => false,
            };
            if !suppressed {
                self.events.publish(e);
            }
        }
        while self.due.front().is_some_and(|v| v.0 <= ms) {
            let key = self.due.pop_front().unwrap().1;
            let refilled = |x: &mut Ice| ms - x.filled_at >= GRACE && x.refill();
            if self.ice.get_mut(&key).is_some_and(refilled) {
                self.check_ice(key);
            }
        }
        if ms - self.last_gc >= 500 {
            self.last_gc = ms;
            self.ice.retain(|_, x| x.live(ms));
            self.stop_marks.retain(|_, v| ms - v.ms <= 6000);
            self.labels.retain(|_, v| ms - v.0 <= 6000);
            self.seen.retain(|_, v| ms - *v <= 5000);
        }
    }
    fn ice_entry(&mut self, key: IceKey, ms: i64) -> Option<&mut Ice> {
        if self.ice.len() >= MAX_KEYS && !self.ice.contains_key(&key) {
            // Mostly cancels waiting for a fill that never comes. They must not keep
            // out orders that trade. Scan at most once per batch.
            if self.purged != ms {
                self.purged = ms;
                self.ice
                    .retain(|_, x| x.touched == ms || (x.fills > 0 && ms - x.touched <= 5000));
            }
            if self.ice.len() >= MAX_KEYS {
                return None;
            }
        }
        let x = self.ice.entry(key).or_default();
        x.expire(ms);
        x.touched = ms;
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
                self.align_chart(e.key, e.side);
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
            if x.fills == 0 {
                x.start = t.ms;
            }
            x.end = x.end.max(t.ms);
            x.executed += t.qty;
            x.fills += 1;
            // Keep pending evidence bounded even if a passive ID stops updating.
            if x.unpaired.len() >= HISTORY {
                x.spare -= x.unpaired.pop_front().unwrap_or_default();
                x.split = false;
            }
            let first_in_batch = x.filled_at != now;
            x.spare += t.qty;
            x.unpaired.push_back(t.qty);
            x.filled_at = now;
            x.pair();
            // This may be the late fill of a refill already seen, or an ordinary fill
            // whose own reduction is still to come. Decide when that is known.
            if first_in_batch && !x.waiting.is_empty() {
                self.batch_fills.push(key);
                self.due.push_back((now + GRACE, key));
            }
            self.check_ice(key);
        }
    }
    // Old and new are absolute price, side, quantity, queue priority.
    pub fn order(&mut self, id: i64, old: Option<Level>, new: Option<Level>, ms: i64) {
        let Some((p, s, ..)) = old.or(new) else {
            return;
        };
        let key = (id, p, s);
        if new.is_some_and(|v| v.0 != p || v.1 != s) {
            self.ice.remove(&key);
            return;
        }
        let prev = old.map_or(0, |v| v.2);
        let next = new.map_or(0, |v| v.2);
        let rank = new.and_then(|v| v.3);
        let later = |before: Option<u64>| before.is_some() && rank > before;
        let mut renewed = old.is_some_and(|v| later(v.3));
        if (old.is_none() || (prev == next && !renewed)) && !self.ice.contains_key(&key) {
            return;
        }
        let Some(x) = self.ice_entry(key, ms) else {
            return;
        };
        // A refresh may also arrive as a delete followed by the same ID.
        let returned = old.is_none() && x.shown == Some(0) && ms - x.cut_at <= PAIR;
        renewed |= returned && later(x.rank);
        if x.peak == 0 {
            x.open = if old.is_some() { prev } else { next };
        }
        let grown = if x.peak == 0 && old.is_none() {
            0
        } else {
            (next - prev).max(0)
        };
        x.peak = x.peak.max(prev).max(next);
        x.open += grown;
        if prev > next {
            x.cut += prev - next;
            x.cut_at = ms;
            x.pair();
        }
        if returned || (old.is_some() && next > 0 && (grown > 0 || renewed)) {
            if x.waiting.len() >= 8 {
                x.waiting.remove(0);
            }
            x.waiting.push(Refill {
                need: if returned {
                    std::mem::take(&mut x.cut)
                } else {
                    prev.min(next)
                },
                grown,
                renewed,
                at: ms,
            });
        }
        x.shown = Some(next);
        x.rank = rank.or(old.and_then(|v| v.3)).or(x.rank);
        // The rest of a fill that emptied the display belongs to the same ID returning.
        if next > 0 && x.refill() {
            self.check_ice(key);
        }
    }
    // Called after a fill or a confirmed refill only, so an event never moves to the
    // time of a cancel. Its end is the last fill, not when the batch was processed.
    fn check_ice(&mut self, key: IceKey) {
        let Some(x) = self.ice.get_mut(&key) else {
            return;
        };
        // What was proven earlier stays proven when more size is shown openly.
        let hidden = (x.executed - x.peak.max(x.open)).max(x.hidden);
        if x.peak == 0 || hidden < 5 || x.refills < if x.priority { 1 } else { 2 } {
            return;
        }
        x.hidden = hidden;
        let e = Event {
            kind: "iceberg",
            key: key.0,
            side: key.2,
            lo: key.1,
            hi: key.1,
            ms: x.start,
            end: x.end,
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
        let key = (t.active, t.side);
        if self.labels.len() < MAX_KEYS || self.labels.contains_key(&key) {
            let entry = self.labels.entry(key).or_insert((t.ms, 0));
            if entry.0.abs_diff(t.ms) > 1500 {
                *entry = (t.ms, 0);
            }
            entry.0 = entry.0.max(t.ms);
            entry.1 |= if stop {
                2
            } else if sweep {
                4
            } else {
                1
            };
        }
        if stop {
            self.mark_stop(t);
            self.flagged[2] += 1;
            self.ats_sweep = Cluster::default();
            if let Some(e) = self.ats_stop.add(t, "stop", true) {
                self.native.publish(e.clone());
                self.chart_stop(e);
            }
        } else if sweep {
            self.flagged[1] += 1;
            if let Some(e) = self.ats_sweep.add(t, "sweep", true) {
                self.native.publish(e.clone());
                self.chart_sweep(e);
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
            let prior = events.ice.get(&(t.active, t.p, t.side));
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
mod evidence_tests;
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
    fn audit_sweep_labels_are_side_scoped_and_separate_from_scoring() {
        let mut t = Tracker::default();
        let x = p(1000, 97979797, 400, 3);
        t.annotate(6, x, 1, 1000);
        t.trade(x, 0, 1000);
        t.trade(p(1001, x.active, 401, 1), 0, 1001);
        let raw = audit(&t)["raw"].clone();
        t.annotate(9, Print { side: 'A', ..x }, 2, 1020);
        assert_eq!(audit(&t)["sweepLabels"], json!([[1, 1]]));
        t.annotate(8, x, 3, 1050);
        t.annotate(10, x, 4, 1100);
        assert_eq!(audit(&t)["sweepLabels"], json!([[1, 7]]));
        assert_eq!(audit(&t)["raw"], raw);
        assert!(!audit(&t).to_string().contains("97979797"));
        assert!(t.view(true)["audit"].get("sweepLabels").is_none());
        t.tick(8000);
        assert!(t.labels.is_empty());
        assert_eq!(audit(&t)["sweepLabels"], json!([[1, 0]]));
    }
    #[test]
    fn audit_starts_empty_and_reports_last_tick() {
        let mut t = Tracker::default();
        assert_eq!(
            audit(&t),
            json!({"raw":[],"native":[],"rawSeq":0,"nativeSeq":0,"at":0,"sweepLinks":[]})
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
