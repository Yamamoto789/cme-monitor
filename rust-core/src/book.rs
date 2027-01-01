//! Local ES/NQ book. Prices are integer quarter-point ticks. No I/O or credentials.
pub mod direct;
use crate::flow::Flow;
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};

pub type Price = i64;
type Depth = BTreeMap<Price, (char, i64)>;
pub type Row = (Price, char, i64, Option<usize>, Option<Vec<i64>>);
pub type Tick = (u64, i64, Price, i64, char);
pub type Request = (Price, Option<String>); // Some(tag) subscribes + requests image, None cancels.
const HEAT_CAP: usize = 16_384;
#[derive(Default)]
struct Peaks {
    end: u64,
    log: VecDeque<(Price, char, i64)>,
}
impl Peaks {
    fn clear(&mut self) {
        self.end += 1; // fence old cursors even when the ring was empty
        self.log.clear();
    }
    fn push(&mut self, row: (Price, char, i64)) {
        if self.log.len() == HEAT_CAP {
            self.log.pop_front();
        }
        self.end += 1;
        self.log.push_back(row);
    }
}
const MAX_PENDING: usize = 10_000;

#[derive(Debug)]
struct Order {
    side: char,
    qty: i64,
    priority: Option<u64>,
    born: Option<f64>,
    initial: i64,
    ordinal: u64,
}

#[derive(Debug)]
pub struct Update {
    pub seq: u64,
    pub action: i32,
    pub id: String,
    pub side: Option<char>,
    pub size: Option<i64>,
    pub priority: Option<u64>,
}

#[derive(Default)]
struct Level {
    tag: String,
    serial: u64,
    started: f64,
    ack: bool,
    ready: bool,
    mismatch: Option<f64>,
    seq: u64,
    ordinal: u64,
    orders: HashMap<String, Order>,
    pending: Vec<Update>,
}

impl Level {
    fn consistent(&self, side: char, qty: i64) -> bool {
        self.ack
            && self.ready
            && !self.orders.is_empty()
            && self.orders.values().try_fold(0i64, |sum, o| {
                if o.side == side {
                    sum.checked_add(o.qty)
                } else {
                    None
                }
            }) == Some(qty)
    }

    fn queue(&self) -> Option<Vec<i64>> {
        // Equal priorities retain insertion order, independent of HashMap iteration.
        let mut first = Vec::with_capacity(9);
        for order in self.orders.values() {
            let entry = (order.priority?, order.ordinal, order.qty);
            let index = first.partition_point(|x| *x < entry);
            if index < 8 {
                first.insert(index, entry);
                first.truncate(8);
            }
        }
        Some(first.into_iter().map(|(_, _, q)| q).collect())
    }

    fn apply(&mut self, price: Price, u: Update, now: f64, flow: &mut Flow) -> bool {
        if !self.ready {
            if self.pending.len() >= MAX_PENDING {
                return false;
            }
            self.pending.push(u);
            return true;
        }
        let old = self.orders.get(&u.id);
        if u.id.is_empty()
            || u.id == "0"
            || (u.seq != 0 && u.seq < self.seq)
            || !(1..=3).contains(&u.action)
            || (u.action == 1) == old.is_some()
            || (u.action != 3 && u.size.unwrap_or(0) <= 0)
            || old.is_some_and(|o| u.side.is_some_and(|s| s != o.side))
        {
            return false;
        }
        let Some(side) = old.map(|o| o.side).or(u.side) else {
            return false;
        };
        if u.seq != 0 {
            self.seq = u.seq;
        }
        let size = if u.action == 3 {
            0
        } else {
            u.size.unwrap_or(0)
        };
        let diff = size - old.map_or(0, |o| o.qty);
        if diff < 0 {
            let prev = old.expect("only existing quantities can decrease");
            flow.cut(price, &u.id, -diff, side, now, prev.born, prev.initial);
        } else if diff > 0 {
            flow.increase(price, &u.id, diff, side, now, u.action == 1);
        }
        if size == 0 {
            self.orders.remove(&u.id);
        } else if let Some(o) = self.orders.get_mut(&u.id) {
            o.qty = size;
            o.priority = u.priority.or(o.priority);
        } else {
            self.ordinal += 1;
            self.orders.insert(
                u.id,
                Order {
                    side,
                    qty: size,
                    priority: u.priority,
                    born: Some(now),
                    initial: size,
                    ordinal: self.ordinal,
                },
            );
        }
        true
    }
}

#[derive(Default)]
pub struct Book {
    symbol: String,
    limit: usize,
    depth: Depth,
    // Optional independent chart DOM. Never mix it into the order-id ledger.
    chart_depth: Option<Depth>,
    stage: Option<Depth>,
    levels: HashMap<Price, Level>,
    tags: HashMap<String, Price>,
    failures: HashMap<Price, (u8, f64)>,
    requests: Vec<Request>,
    serial: u64,
    pub(crate) flow: Flow,
    pub(crate) bbo: BTreeMap<char, Price>,
    pub(crate) trades: VecDeque<Tick>,
    pub(crate) cursor: u64,
    // First trade, B/A/unknown since image epoch, latest UTC midnight, B/A/unknown today.
    totals: [i64; 8],
    // UTC day and classified volume evicted from its head, for windows spanning midnight.
    evicted: [i64; 3],
    peaks: Peaks,
    pub(crate) gaps: u64,
    pub(crate) image: bool,
}

impl Book {
    pub fn new(symbol: String, limit: usize) -> Self {
        Self {
            symbol,
            limit,
            ..Self::default()
        }
    }

    pub fn totals(&self) -> [i64; 8] {
        self.totals
    }
    pub fn evicted(&self) -> [i64; 3] {
        self.evicted
    }
    pub fn heat_cursor(&self) -> u64 {
        self.peaks.end
    }
    // One bounded journal for all readers. Never overwrite the executable ladder.
    pub fn peaks_since(&self, cursor: u64) -> (bool, Vec<(Price, char, i64)>) {
        let start = self.peaks.end - self.peaks.log.len() as u64;
        let lost = cursor < start || cursor > self.peaks.end;
        let mut maxima = BTreeMap::<(Price, char), i64>::new();
        for &(p, side, q) in self
            .peaks
            .log
            .iter()
            .skip(cursor.saturating_sub(start) as usize)
        {
            let max = maxima.entry((p, side)).or_default();
            *max = (*max).max(q);
        }
        (
            lost,
            maxima.into_iter().map(|((p, s), q)| (p, s, q)).collect(),
        )
    }

    pub fn requests(&mut self) -> Vec<Request> {
        std::mem::take(&mut self.requests)
    }

    fn remove(&mut self, p: Price, now: f64, failed: bool) {
        let Some(level) = self.levels.remove(&p) else {
            return;
        };
        self.tags.remove(&level.tag);
        self.requests.push((p, None));
        if failed {
            self.flow.invalidate(p);
            let (count, until) = self.failures.entry(p).or_default();
            *count = (*count + 1).min(6);
            *until = now + 3.0 * f64::from(1u32 << (*count - 1));
            self.gaps += 1;
        }
    }

    fn prices_by_age(&self) -> Vec<Price> {
        let mut prices: Vec<_> = self.levels.keys().copied().collect();
        prices.sort_unstable_by_key(|p| self.levels[p].serial);
        prices
    }

    pub fn invalidate_all(&mut self, now: f64) {
        for p in self.prices_by_age() {
            self.remove(p, now, true);
        }
    }

    pub fn reconcile(&mut self, now: f64) {
        self.flow.expire(now);
        self.failures.retain(|p, (count, until)| {
            if self.depth.contains_key(p) {
                true
            } else {
                // Keep any running cooldown, but a price that left depth starts fresh.
                *count = 0;
                *until > now
            }
        });
        let mut bids = self
            .depth
            .iter()
            .rev()
            .filter(|(_, v)| v.0 == 'B')
            .map(|(&p, _)| p);
        let mut asks = self
            .depth
            .iter()
            .filter(|(_, v)| v.0 == 'A')
            .map(|(&p, _)| p);
        let limit = if self.limit == 0 {
            self.depth.len()
        } else {
            self.limit.min(self.depth.len())
        };
        let mut prices = Vec::with_capacity(limit);
        while prices.len() < limit {
            let pair = [bids.next(), asks.next()];
            if pair == [None, None] {
                break;
            }
            prices.extend(pair.into_iter().flatten().take(limit - prices.len()));
        }
        let selected: HashSet<_> = prices.iter().copied().collect();
        for p in self.prices_by_age() {
            if !selected.contains(&p) {
                self.remove(p, now, false);
                continue;
            }
            let l = self.levels.get_mut(&p).unwrap();
            let (side, qty) = self.depth[&p];
            let failed = if !l.ready || !l.ack {
                now - l.started > 8.0
            } else if !l.consistent(side, qty) {
                now - *l.mismatch.get_or_insert(now) > 2.0
            } else {
                self.failures.remove(&p);
                l.mismatch = None;
                false
            };
            if failed {
                self.remove(p, now, true);
            }
        }
        let mut remaining = 3;
        for p in prices {
            if self.levels.contains_key(&p) || self.failures.get(&p).is_some_and(|v| v.1 > now) {
                continue;
            }
            self.serial += 1;
            let tag = format!("{}-{}", self.symbol, self.serial);
            self.levels.insert(
                p,
                Level {
                    tag: tag.clone(),
                    serial: self.serial,
                    started: now,
                    ..Level::default()
                },
            );
            self.tags.insert(tag.clone(), p);
            self.requests.push((p, Some(tag)));
            remaining -= 1;
            if remaining == 0 {
                break;
            }
        }
    }

    // Multipart (4,5,6) changes are only published when the final part arrives.
    pub fn mbp(&mut self, kind: i32, changes: Option<Vec<(Price, char, i64)>>, now: f64) {
        if !(1..=7).contains(&kind) {
            return;
        }
        if kind <= 2 || changes.is_none() || (matches!(kind, 5 | 6) && self.stage.is_none()) {
            if kind > 2 {
                self.gaps += 1;
            }
            self.depth.clear();
            self.stage = None;
            self.image = false;
            self.peaks.clear();
            for p in self.prices_by_age() {
                self.remove(p, now, false);
            }
            self.flow.reset();
            self.bbo.clear();
            return;
        }
        match kind {
            3 => {
                self.stage = None;
                self.depth.clear();
                self.image = true;
                self.peaks.clear();
            }
            4 => self.stage = Some(self.depth.clone()),
            7 => self.stage = None,
            _ => {}
        }
        let target = self.stage.as_mut().unwrap_or(&mut self.depth);
        for (p, side, qty) in changes.unwrap() {
            if p <= 0 {
                continue;
            }
            if qty > 0 {
                if kind == 7 && self.image && target.get(&p) != Some(&(side, qty)) {
                    self.peaks.push((p, side, qty));
                }
                target.insert(p, (side, qty));
            } else if target.get(&p).is_some_and(|v| v.0 == side) {
                target.remove(&p);
            }
        }
        if kind == 6 {
            let committed = self.stage.take().unwrap();
            if self.image {
                for (&p, &(side, qty)) in &committed {
                    if self.depth.get(&p) != Some(&(side, qty)) {
                        self.peaks.push((p, side, qty));
                    }
                }
            }
            self.depth = committed;
        }
    }

    pub fn ack(&mut self, tag: &str, success: bool, now: f64) {
        if let Some(&p) = self.tags.get(tag) {
            if success {
                self.levels.get_mut(&p).unwrap().ack = true;
            } else {
                self.remove(p, now, true);
            }
        }
    }

    pub fn snapshot(
        &mut self,
        tag: &str,
        seq: u64,
        done: bool,
        rows: Vec<(Price, char, String, i64, Option<u64>)>,
        now: f64,
    ) {
        let Some(&p) = self.tags.get(tag) else {
            return;
        };
        let l = self.levels.get_mut(&p).unwrap();
        if l.ready {
            return;
        }
        for (price, side, id, qty, priority) in rows {
            if price != p
                || !matches!(side, 'A' | 'B')
                || id.is_empty()
                || id == "0"
                || qty <= 0
                || l.orders.contains_key(&id)
            {
                self.remove(p, now, true);
                return;
            }
            l.ordinal += 1;
            l.orders.insert(
                id,
                Order {
                    side,
                    qty,
                    priority,
                    born: None,
                    initial: qty,
                    ordinal: l.ordinal,
                },
            );
        }
        l.seq = l.seq.max(seq);
        if done {
            l.ready = true;
            let baseline = l.seq;
            for u in std::mem::take(&mut l.pending) {
                if u.seq != 0 && u.seq <= baseline {
                    continue;
                }
                if !l.apply(p, u, now, &mut self.flow) {
                    self.remove(p, now, true);
                    break;
                }
            }
        }
    }

    pub fn update(&mut self, p: Price, prev: Option<Price>, u: Update, now: f64) {
        if let Some(old) = prev.filter(|&old| old != p) {
            self.remove(old, now, true);
        }
        if let Some(l) = self.levels.get_mut(&p) {
            if !l.apply(p, u, now, &mut self.flow) {
                self.remove(p, now, true);
            }
        }
    }

    pub fn quote(&mut self, side: char, p: Price) {
        if p > 0 {
            self.bbo.insert(side, p);
        } else {
            self.bbo.remove(&side);
        }
    }

    pub fn trade(&mut self, ms: i64, p: Price, qty: i64, side: char, id: &str, now: f64) {
        if p <= 0 || qty <= 0 {
            return;
        }
        self.cursor += 1;
        let t = &mut self.totals;
        if self.cursor == 1 {
            t[0] = ms;
        }
        let slot = match side {
            'B' => 1,
            'A' => 2,
            _ => 3,
        };
        t[slot] = t[slot].saturating_add(qty);
        let day = ms.div_euclid(86_400_000) * 86_400_000;
        if day > t[4] {
            t[4] = day;
            t[5..].fill(0);
        }
        if day == t[4] {
            t[slot + 4] = t[slot + 4].saturating_add(qty);
        }
        if self.trades.len() == 60_000 {
            let (_, at, _, q, s) = self.trades.pop_front().unwrap();
            let day = at.div_euclid(86_400_000) * 86_400_000;
            if day > self.evicted[0] {
                self.evicted = [day, 0, 0];
            }
            if day == self.evicted[0] && matches!(s, 'A' | 'B') {
                let v = &mut self.evicted[if s == 'B' { 1 } else { 2 }];
                *v = v.saturating_add(q);
            }
        }
        self.trades.push_back((self.cursor, ms, p, qty, side));
        if matches!(side, 'A' | 'B') {
            let resting = self.depth.get(&p).is_some_and(|v| v.0 != side);
            self.flow
                .trade(p, id, qty, side, now, self.levels.contains_key(&p), resting);
        }
    }

    pub fn pending_updates(&self) -> usize {
        self.levels.values().map(|l| l.pending.len()).sum()
    }

    pub fn rows(&self) -> Vec<Row> {
        self.chart_depth
            .as_ref()
            .unwrap_or(&self.depth)
            .iter()
            .rev()
            .map(|(&p, &(side, qty))| {
                let valid = self.levels.get(&p).filter(|l| l.consistent(side, qty));
                (
                    p,
                    side,
                    qty,
                    valid.map(|l| l.orders.len()),
                    valid.and_then(Level::queue),
                )
            })
            .collect()
    }
}

/// Public events do not expose order IDs to API consumers.
pub type Event = (i64, &'static str, i64, i64, char);
/// Owned so that large trade backlogs can be encoded after releasing the book lock.
pub struct View {
    pub rows: Vec<Row>,
    pub ticks: Vec<Tick>,
    pub cursor: u64,
    pub gaps: u64,
    pub image: bool,
    pub bbo: BTreeMap<char, Price>,
    pub pairs: u64,
    pub events: Vec<Event>,
    pub signals: Vec<Event>,
}

impl Book {
    pub fn view(&self, cursor: u64) -> View {
        let take = self
            .cursor
            .saturating_sub(cursor)
            .min(self.trades.len() as u64) as usize;
        View {
            rows: self.rows(),
            ticks: self
                .trades
                .range(self.trades.len() - take..)
                .copied()
                .collect(),
            cursor: self.cursor,
            gaps: self.gaps,
            image: self.image,
            bbo: self.bbo.clone(),
            pairs: self.flow.pairs,
            events: self.flow.events.iter().take(30).copied().collect(),
            signals: self.flow.signals.iter().copied().collect(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn subscribed() -> (Book, String) {
        let mut b = Book::new("ESH7".into(), 1);
        b.mbp(3, Some(vec![(400, 'B', 10), (401, 'A', 8)]), 1.);
        b.reconcile(1.);
        let requests = b.requests();
        assert_eq!(requests.len(), 1);
        let tag = requests[0].1.clone().unwrap();
        b.ack(&tag, true, 1.);
        (b, tag)
    }

    fn change(seq: u64) -> Update {
        Update {
            seq,
            action: 2,
            id: "x".into(),
            side: None,
            size: Some(10),
            priority: None,
        }
    }

    #[test]
    fn snapshot_replays_only_newer_changes_and_invalidates_old_ids() {
        let (mut b, tag) = subscribed();
        b.update(400, None, change(2), 1.);
        b.update(400, None, change(3), 1.);
        b.snapshot(
            &tag,
            2,
            true,
            vec![(400, 'B', "x".into(), 8, Some(u64::MAX))],
            2.,
        );
        assert_eq!(b.rows()[1].4, Some(vec![10]));
        b.update(400, None, change(2), 3.);
        assert_eq!(b.requests(), vec![(400, None)]);
        b.reconcile(6.);
        let new_tag = b.requests()[0].1.clone().unwrap();
        b.ack(&tag, true, 7.);
        b.snapshot(
            &new_tag,
            4,
            true,
            vec![(400, 'B', "y".into(), 10, None)],
            7.,
        );
        assert_eq!(b.rows()[1].3, None);
        b.ack(&new_tag, true, 7.);
        assert_eq!((b.rows()[1].3, b.rows()[1].4.clone()), (Some(1), None));
    }

    #[test]
    fn pending_limit_fails_closed() {
        let (mut b, _) = subscribed();
        for seq in 0..=MAX_PENDING {
            b.update(400, None, change(seq as u64), 1.);
        }
        assert_eq!(b.requests(), vec![(400, None)]);
        assert_eq!(b.gaps, 1);
        assert!(b.levels.is_empty());
    }

    #[test]
    fn queue_is_stable_and_capped() {
        let (mut b, tag) = subscribed();
        let orders = (0..10)
            .map(|i| (400, 'B', i.to_string() + "x", i + 1, Some(1)))
            .collect();
        b.snapshot(&tag, 1, true, orders, 1.);
        assert_eq!(b.rows()[1].3, None);
        b.mbp(7, Some(vec![(400, 'B', 55)]), 2.);
        assert_eq!(b.rows()[1].4, Some((1..=8).collect()));
    }

    #[test]
    fn cursor_retains_only_latest_trades() {
        let mut b = Book::new("NQH7".into(), 0);
        for ms in 0..60_002 {
            b.trade(ms, 400, 1, 'N', "", 1.);
        }
        assert_eq!(b.trades.len(), 60_000);
        assert_eq!(b.trades.front().unwrap().0, 3);
        assert_eq!(b.cursor, 60_002);
    }
}

#[cfg(test)]
mod retention_tests {
    use super::*;
    #[test]
    fn utc_and_epoch_totals_survive_eviction() {
        let mut b = Book::new("ESH7".into(), 0);
        for i in 0..90_000 {
            b.trade(
                10 + i,
                400,
                1 + i % 3,
                ['B', 'A', 'N'][i as usize % 3],
                "",
                1.,
            );
        }
        assert_eq!(
            b.totals(),
            [10, 30000, 60000, 90000, 0, 30000, 60000, 90000]
        );
        assert_eq!(b.trades.len(), 60000);
        assert_eq!(b.evicted(), [0, 10000, 20000]);
        assert_eq!(b.trades.front().unwrap().0, 30001);
        b.trade(86400000, 400, 7, 'B', "", 2.);
        b.trade(86399999, 400, 3, 'A', "", 2.);
        assert_eq!(b.totals(), [10, 30007, 60003, 90000, 86400000, 7, 0, 0]);
    }
    #[test]
    fn spikes_survive_coalescing_but_not_snapshot_fences() {
        let mut b = Book::new("ESH7".into(), 0);
        let change = |q| Some(vec![(400, 'B', q)]);
        b.mbp(3, change(2), 0.);
        let start = b.heat_cursor();
        b.mbp(4, change(900), 1.);
        b.mbp(5, change(20), 1.);
        assert_eq!(b.peaks_since(start), (false, vec![]));
        b.mbp(6, Some(vec![]), 1.);
        let mid = b.heat_cursor();
        b.mbp(7, change(2), 2.);
        assert_eq!(b.peaks_since(start), (false, vec![(400, 'B', 20)]));
        assert_eq!(b.peaks_since(mid), (false, vec![(400, 'B', 2)]));
        assert_eq!(b.rows()[0].2, 2);
        for i in 0..=HEAT_CAP {
            b.mbp(7, change(3 + (i % 2) as i64), 3.);
        }
        assert!(b.peaks_since(mid).0);
        assert_eq!(b.peaks.log.len(), HEAT_CAP);
        b.mbp(3, change(1), 4.);
        assert_eq!(b.peaks_since(mid), (true, vec![]));
    }
    #[test]
    fn direct_mbo_spike_preserves_final_queue() {
        let mut b = Book::new("NQH7".into(), 0);
        let mut d = direct::Direct::default();
        assert!(d.apply(&mut b, 1, Some((400, 'B', 2, Some(1))), 0.));
        assert!(d.apply(&mut b, 2, Some((401, 'A', 1, Some(1))), 0.));
        assert!(d.finish(&mut b, 0.));
        let start = b.heat_cursor();
        assert!(d.apply(&mut b, 3, Some((400, 'B', 50, Some(2))), 1.));
        assert!(d.apply(&mut b, 3, None, 1.1));
        assert!(d.finish(&mut b, 1.1));
        assert_eq!(b.peaks_since(start), (false, vec![(400, 'B', 52)]));
        assert_eq!(b.rows()[1].2, 2);
    }
}
