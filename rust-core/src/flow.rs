//! Trade and order pairing plus rolling absorption. Port of the flow half of `rithmic_book.py`.
//!
//! `now` is a wall clock, so it may step backwards. Every timeout below keeps the Python result then too.
use std::collections::hash_map::Entry;
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::hash::Hash;

/// Milliseconds, kind, price in ticks, size, side.
type Event = (i64, &'static str, i64, i64, char);

const EVENTS: usize = 80;
const SIGNALS: usize = 64;

/// Exchange order ID. Plain decimal IDs avoid an allocation. Anything else, such as a leading zero, stays text.
#[derive(Clone, PartialEq, Eq, Hash)]
enum Oid {
    Number(u64),
    Text(Box<str>),
}

impl Oid {
    fn new(text: &str) -> Self {
        let digits = text.as_bytes();
        // Nineteen digits always fit in u64.
        if matches!(digits.len(), 1..=19)
            && digits[0] != b'0'
            && digits.iter().all(u8::is_ascii_digit)
        {
            Oid::Number(digits.iter().fold(0, |n, d| n * 10 + u64::from(d - b'0')))
        } else {
            Oid::Text(text.into())
        }
    }
}

#[derive(Clone, PartialEq, Eq, Hash)]
struct Key {
    price: i64,
    oid: Oid,
    side: char,
}

/// One side of a pair waiting for the other: a reduction (`cut`) or a trade.
struct Match {
    at: f64,
    cut: bool,
    key: Key,
    qty: i64,
    born: Option<f64>,
    initial: i64,
    /// Next older open entry with the same key. Stale once it is below `Flow::head`.
    older: Option<u64>,
    /// Removed by `invalidate`, only waiting to leave the queue.
    dropped: bool,
}

/// Map whose entries expire by age. The log stays sorted by time and may hold outdated entries.
struct Aged<K, V> {
    map: HashMap<K, (f64, V)>,
    log: VecDeque<(f64, K)>,
}

impl<K, V> Default for Aged<K, V> {
    fn default() -> Self {
        Self {
            map: HashMap::new(),
            log: VecDeque::new(),
        }
    }
}

impl<K: Clone + Eq + Hash, V> Aged<K, V> {
    fn put(&mut self, key: K, at: f64, value: V) {
        // Almost always the end. Earlier only after the clock stepped back.
        let index = self.log.partition_point(|entry| entry.0 <= at);
        self.log.insert(index, (at, key.clone()));
        self.map.insert(key, (at, value));
    }

    fn expire(&mut self, now: f64, limit: f64) {
        while self.log.front().is_some_and(|entry| now - entry.0 > limit) {
            let Some((at, key)) = self.log.pop_front() else {
                break;
            };
            if let Entry::Occupied(entry) = self.map.entry(key) {
                if entry.get().0 == at {
                    entry.remove();
                }
            }
        }
    }

    fn clear(&mut self) {
        self.map.clear();
        self.log.clear();
    }
}

/// Recent refills of an order that traded.
struct Hit {
    traded: bool,
    refills: u32,
}

/// Rolling trades at one price. Sums are wide enough that no i64 input can overflow them.
#[derive(Default)]
struct Traded {
    count: usize,
    buy: i128,
    sell: i128,
}

impl Traded {
    fn volume(&mut self, aggressor: char) -> &mut i128 {
        if aggressor == 'B' {
            &mut self.buy
        } else {
            &mut self.sell
        }
    }
}

#[derive(Default)]
pub(crate) struct Flow {
    pub pairs: u64,
    /// Newest first, like `signals`.
    pub events: VecDeque<Event>,
    pub signals: VecDeque<Event>,
    /// Arrival order. The entry with sequence `n` sits at index `n - head`.
    matches: VecDeque<Match>,
    head: u64,
    /// Newest entry with quantity left. Older ones follow `Match::older`, all of the same kind.
    open: HashMap<Key, u64>,
    /// Queued entries per price, including fully matched ones.
    queued: HashMap<i64, usize>,
    hits: Aged<(i64, Oid), Hit>,
    last_signal: Aged<(&'static str, i64, char), ()>,
    flow: VecDeque<(f64, i64, i64, char)>,
    traded: BTreeMap<i64, Traded>,
}

#[allow(clippy::too_many_arguments)]
impl Flow {
    fn event(&mut self, kind: &'static str, p: i64, size: i64, side: char, now: f64) {
        self.events.truncate(EVENTS - 1);
        // Half to even, like Python's round.
        let ms = (now * 1000.0).round_ties_even() as i64;
        self.events.push_front((ms, kind, p, size, side));
    }

    fn signal(&mut self, kind: &'static str, p: i64, size: i64, side: char, now: f64) {
        let key = (kind, p, side);
        let last = self.last_signal.map.get(&key).map_or(-100.0, |v| v.0);
        if now - last > 5.0 {
            self.event(kind, p, size, side, now);
            self.signals.truncate(SIGNALS - 1);
            self.signals.push_front(self.events[0]);
            self.last_signal.put(key, now, ());
        }
    }

    pub fn expire(&mut self, now: f64) {
        while self
            .matches
            .front()
            .is_some_and(|old| old.dropped || now - old.at > 1.5)
        {
            let Some(old) = self.matches.pop_front() else {
                break;
            };
            let seq = self.head;
            self.head += 1;
            if old.dropped {
                continue;
            }
            let (p, side) = (old.key.price, old.key.side);
            if let Entry::Occupied(mut count) = self.queued.entry(p) {
                *count.get_mut() -= 1;
                if *count.get() == 0 {
                    count.remove();
                }
            }
            if old.qty == 0 {
                continue;
            }
            if self.open.get(&old.key) == Some(&seq) {
                self.open.remove(&old.key);
            }
            if old.cut {
                self.event("未配對減量", p, old.qty, side, now);
                let brief = old
                    .born
                    .is_some_and(|born| (0.0..=2.0).contains(&(old.at - born)));
                if brief && old.initial >= 20 && old.qty as f64 >= old.initial as f64 * 0.9 {
                    self.signal("快速撤量候選", p, old.qty, side, now);
                }
            }
        }
        self.hits.expire(now, 5.0);
        self.last_signal.expire(now, 10.0);
    }

    /// Forget everything in flight after a depth reset. Counters, events and signal cooldowns stay.
    pub fn reset(&mut self) {
        self.head += self.matches.len() as u64;
        self.matches.clear();
        self.open.clear();
        self.queued.clear();
        self.hits.clear();
        self.flow.clear();
        self.traded.clear();
    }

    /// Forget one price after its order book failed. Do not call this for a normal unsubscription.
    pub fn invalidate(&mut self, p: i64) {
        if self.queued.remove(&p).is_some() {
            for old in self.matches.iter_mut().filter(|old| old.key.price == p) {
                old.dropped = true;
            }
            self.open.retain(|key, _| key.price != p);
        }
        self.hits.map.retain(|key, _| key.0 != p);
    }

    /// Match against the opposite kind, newest first. Whatever is left waits for a later message.
    fn pair(&mut self, mut new: Match) {
        let (now, p, side) = (new.at, new.key.price, new.key.side);
        self.expire(now);
        let mut newest = self.open.get(&new.key).copied();
        let mut paired = false;
        while new.qty > 0 {
            let Some(seq) = newest else { break };
            let old = &mut self.matches[(seq - self.head) as usize];
            if old.cut == new.cut {
                break;
            }
            let matched = new.qty.min(old.qty);
            new.qty -= matched;
            old.qty -= matched;
            if old.qty == 0 {
                newest = old.older.filter(|&seq| seq >= self.head);
            }
            paired = true;
            self.pairs += 1;
            self.event("成交配對", p, matched, side, now);
        }
        if paired {
            let key = (p, new.key.oid.clone());
            let refills = self.hits.map.get(&key).map_or(0, |hit| hit.1.refills);
            let hit = Hit {
                traded: true,
                refills,
            };
            self.hits.put(key, now, hit);
        }
        let key = new.key.clone();
        if new.qty > 0 {
            new.older = newest;
            newest = Some(self.head + self.matches.len() as u64);
            *self.queued.entry(p).or_default() += 1;
            self.matches.push_back(new);
        }
        match newest {
            Some(seq) => self.open.insert(key, seq),
            None => self.open.remove(&key),
        };
    }

    /// Trade with a known aggressor, `'B'` or `'A'`. `subscribed`: this price has an order book.
    /// `resting_at_price`: displayed depth there is on the passive side.
    pub fn trade(
        &mut self,
        p: i64,
        oid: &str,
        qty: i64,
        aggressor: char,
        now: f64,
        subscribed: bool,
        resting_at_price: bool,
    ) {
        if qty <= 0 {
            return;
        }
        let resting = if aggressor == 'B' { 'A' } else { 'B' };
        // A reduction may have arrived just before its price was unsubscribed.
        if (subscribed || self.queued.contains_key(&p)) && known(oid) {
            self.pair(Match {
                at: now,
                cut: false,
                key: Key {
                    price: p,
                    oid: Oid::new(oid),
                    side: resting,
                },
                qty,
                born: None,
                initial: 0,
                older: None,
                dropped: false,
            });
        }

        self.flow.push_back((now, p, qty, aggressor));
        let level = self.traded.entry(p).or_default();
        level.count += 1;
        *level.volume(aggressor) += i128::from(qty);
        while self.flow.front().is_some_and(|old| now - old.0 > 5.0) {
            let Some((_, price, size, side)) = self.flow.pop_front() else {
                break;
            };
            if let Some(level) = self.traded.get_mut(&price) {
                level.count -= 1;
                *level.volume(side) -= i128::from(size);
                if level.count == 0 {
                    self.traded.remove(&price);
                }
            }
        }

        if !resting_at_price || self.flow.len() < 3 {
            return;
        }
        let volume = self.traded.get_mut(&p).map_or(0, |v| *v.volume(aggressor));
        let narrow = match (self.traded.first_key_value(), self.traded.last_key_value()) {
            (Some((low, _)), Some((high, _))) => high.abs_diff(*low) <= 1,
            _ => false,
        };
        if volume >= 20 && narrow {
            let volume = i64::try_from(volume).unwrap_or(i64::MAX);
            self.signal("吸收候選", p, volume, resting, now);
        }
    }

    /// An order shrank or left. `born` is None for orders that came with a snapshot.
    pub fn cut(
        &mut self,
        p: i64,
        oid: &str,
        qty: i64,
        side: char,
        now: f64,
        born: Option<f64>,
        initial: i64,
    ) {
        if qty <= 0 || !known(oid) {
            return;
        }
        self.pair(Match {
            at: now,
            cut: true,
            key: Key {
                price: p,
                oid: Oid::new(oid),
                side,
            },
            qty,
            born,
            initial,
            older: None,
            dropped: false,
        });
    }

    /// An order appeared or grew. Growth soon after a paired trade counts as a refill.
    pub fn increase(&mut self, p: i64, oid: &str, qty: i64, side: char, now: f64, is_add: bool) {
        if qty <= 0 {
            return;
        }
        self.event(if is_add { "新增" } else { "加量" }, p, qty, side, now);
        let key = (p, Oid::new(oid));
        let Some((at, hit)) = self.hits.map.get(&key) else {
            return;
        };
        if hit.traded && now - at <= 2.0 {
            let refills = hit.refills.saturating_add(1);
            let hit = Hit {
                traded: false,
                refills,
            };
            self.hits.put(key, now, hit);
            if refills >= 2 {
                self.signal("冰山候選", p, qty, side, now);
            }
        }
    }
}

/// Empty and zero IDs cannot be paired.
fn known(oid: &str) -> bool {
    !oid.is_empty() && oid != "0"
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kinds(events: &VecDeque<Event>) -> Vec<(&'static str, i64)> {
        events.iter().rev().map(|e| (e.1, e.3)).collect()
    }

    #[test]
    fn cut_and_trade_pair_in_either_order() {
        for cut_first in [true, false] {
            let mut f = Flow::default();
            for cut in [cut_first, !cut_first] {
                if cut {
                    f.cut(400, "7", 6, 'B', 2.0, None, 10);
                } else {
                    f.trade(400, "7", 4, 'A', 2.0, true, true);
                }
            }
            f.expire(3.5);
            assert_eq!(f.events, [(2000, "成交配對", 400, 4, 'B')]);
            f.expire(3.6);
            assert_eq!(f.pairs, 1);
            assert_eq!(kinds(&f.events)[1..], [("未配對減量", 2)]);
        }
    }

    #[test]
    fn newest_match_first_and_expiry_in_arrival_order() {
        let mut f = Flow::default();
        f.cut(400, "a", 3, 'B', 1.0, None, 10);
        f.cut(401, "b", 9, 'B', 1.1, None, 10);
        f.cut(400, "a", 5, 'B', 1.2, None, 10);
        f.trade(400, "a", 6, 'A', 1.3, true, false);
        f.expire(9.0);
        assert_eq!(f.pairs, 2);
        assert_eq!(
            kinds(&f.events),
            [
                ("成交配對", 5),
                ("成交配對", 1),
                ("未配對減量", 2),
                ("未配對減量", 9)
            ]
        );
    }

    #[test]
    fn price_order_and_side_must_agree() {
        let mut f = Flow::default();
        f.cut(400, "7", 5, 'B', 1.0, None, 10);
        f.trade(401, "7", 5, 'A', 1.0, true, false);
        f.trade(400, "8", 5, 'A', 1.0, true, false);
        f.trade(400, "07", 5, 'A', 1.0, true, false);
        f.trade(400, "7", 5, 'B', 1.0, true, false);
        f.trade(400, "", 5, 'A', 1.0, true, false);
        f.trade(400, "0", 5, 'A', 1.0, true, false);
        assert_eq!(f.pairs, 0);
        f.cut(400, "0", 5, 'B', 9.0, None, 10);
        // An ID that cannot be paired does not advance timeouts either.
        assert!(f.events.is_empty());
    }

    #[test]
    fn unsubscribed_price_pairs_only_while_something_is_queued() {
        let mut f = Flow::default();
        f.trade(400, "7", 5, 'A', 1.0, false, false);
        f.cut(400, "7", 5, 'B', 1.0, None, 10);
        assert_eq!(f.pairs, 0);
        f.trade(400, "7", 5, 'A', 1.1, false, false);
        assert_eq!(f.pairs, 1);
        // The fully matched reduction still admits a trade until it expires.
        f.trade(400, "8", 4, 'A', 1.2, false, false);
        f.cut(400, "8", 4, 'B', 1.3, None, 10);
        assert_eq!(f.pairs, 2);
        f.expire(9.0);
        assert!(f.queued.is_empty() && f.open.is_empty() && f.matches.is_empty());
        f.trade(400, "9", 4, 'A', 9.0, false, false);
        assert!(f.matches.is_empty());
    }

    #[test]
    fn invalidate_drops_one_price_and_reset_drops_all() {
        let mut f = Flow::default();
        for p in [400, 401] {
            f.trade(p, "7", 2, 'A', 1.0, true, false);
            f.cut(p, "7", 5, 'B', 1.0, None, 10);
        }
        f.invalidate(400);
        f.trade(400, "7", 3, 'A', 1.1, true, false);
        assert_eq!(f.pairs, 2);
        f.trade(401, "7", 1, 'A', 1.1, true, false);
        assert_eq!(f.pairs, 3);
        assert!(f.hits.map.keys().all(|k| k.0 == 401));

        f.reset();
        f.trade(401, "7", 2, 'A', 1.2, false, false);
        f.expire(9.0);
        assert_eq!((f.pairs, f.events.len(), f.flow.len()), (3, 3, 1));
    }

    #[test]
    fn quick_pull_needs_size_age_and_most_of_the_order() {
        let signal = |born, initial, qty| {
            let mut f = Flow::default();
            f.cut(400, "7", qty, 'A', 10.0, born, initial);
            f.expire(11.5);
            assert!(f.events.is_empty());
            f.expire(11.75);
            assert_eq!(
                f.events.back().map(|e| (e.0, e.1)),
                Some((11750, "未配對減量"))
            );
            f.signals.front().map(|e| e.1)
        };
        assert_eq!(signal(Some(8.0), 20, 18), Some("快速撤量候選"));
        assert_eq!(signal(Some(8.0), 20, 17), None);
        assert_eq!(signal(Some(8.0), 19, 19), None);
        assert_eq!(signal(Some(7.9), 20, 20), None);
        assert_eq!(signal(Some(10.1), 20, 20), None);
        assert_eq!(signal(None, 20, 20), None);
    }

    #[test]
    fn iceberg_needs_two_prompt_refills_after_fills() {
        let mut f = Flow::default();
        let mut refill = |at, wait| {
            f.trade(400, "7", 5, 'A', at, true, false);
            f.cut(400, "7", 5, 'B', at, None, 10);
            f.increase(400, "7", 5, 'B', at + wait, false);
            f.increase(400, "7", 1, 'B', at + wait, false);
            f.signals.len()
        };
        assert_eq!(refill(1.0, 0.1), 0);
        assert_eq!(refill(2.0, 2.1), 0);
        assert_eq!(refill(5.0, 2.0), 1);
        // The same signal then waits for more than five seconds.
        assert_eq!(refill(8.0, 0.1), 1);
        assert_eq!(refill(12.0, 0.1), 2);
        assert_eq!(f.signals[0], (12100, "冰山候選", 400, 5, 'B'));
        assert_eq!(f.signals[0], f.events[1]);
    }

    #[test]
    fn absorption_uses_a_five_second_narrow_window() {
        let mut f = Flow::default();
        f.trade(500, "", 9, 'B', 1.0, true, true);
        f.trade(400, "", 10, 'B', 2.0, true, true);
        f.trade(401, "", 50, 'B', 3.0, true, false);
        f.trade(400, "", 50, 'A', 4.0, true, false);
        f.trade(400, "", 10, 'B', 6.0, true, true);
        assert!(f.signals.is_empty()); // Price 500 is still inside the window.
        f.trade(400, "", 1, 'B', 6.5, true, false);
        assert!(f.signals.is_empty()); // No displayed depth on the passive side.
        f.trade(400, "", 1, 'B', 7.0, true, true);
        assert_eq!(f.signals, [(7000, "吸收候選", 400, 22, 'A')]);
        assert_eq!(f.events, f.signals);
    }

    #[test]
    fn limits_rounding_and_extreme_sizes() {
        let mut f = Flow::default();
        for n in 0..200 {
            f.increase(n, "7", 1, 'B', 0.0005 + n as f64 / 1000.0, true);
        }
        assert_eq!(
            (f.events.len(), f.events[0].2, f.events[79].2),
            (80, 199, 120)
        );
        for n in 0..70 {
            f.signal("吸收候選", n, 20, 'A', 1.0);
        }
        assert_eq!(
            (f.events.len(), f.signals.len(), f.signals[0].2),
            (80, 64, 69)
        );

        let mut f = Flow::default();
        f.increase(1, "7", 1, 'B', 0.0005, true);
        f.increase(1, "7", 1, 'B', 0.0015, false);
        assert_eq!((f.events[1].0, f.events[0].0), (0, 2));
        for p in [i64::MIN, i64::MAX, i64::MAX] {
            f.trade(p, "18446744073709551616", i64::MAX, 'B', 1.0, true, true);
            f.cut(
                p,
                "18446744073709551616",
                i64::MAX,
                'A',
                1.0,
                Some(0.0),
                i64::MAX,
            );
        }
        assert_eq!((f.pairs, f.signals.len()), (3, 0));
        f.trade(i64::MAX, "", 1, 'B', 7.0, true, true);
        f.trade(i64::MAX, "", i64::MAX, 'B', 7.0, true, true);
        f.trade(i64::MAX, "", i64::MAX, 'B', 7.0, true, true);
        assert_eq!(f.signals[0].3, i64::MAX);
    }

    type PlainMatch = (f64, bool, i64, String, i64, char, Option<f64>, i64);

    /// Straight transcription of the Python lists, to check the indexed version against.
    #[derive(Default)]
    struct Plain {
        out: Flow,
        matches: Vec<PlainMatch>,
        hits: HashMap<(String, i64), (f64, i64, u32)>,
        flow: VecDeque<(f64, i64, i64, char)>,
        last: HashMap<(&'static str, i64, char), f64>,
    }

    #[allow(clippy::too_many_arguments)]
    impl Plain {
        fn signal(&mut self, kind: &'static str, p: i64, size: i64, side: char, now: f64) {
            let last = self.last.entry((kind, p, side)).or_insert(-100.0);
            if now - *last > 5.0 {
                *last = now;
                self.out.event(kind, p, size, side, now);
                self.out.signals.push_front(self.out.events[0]);
                self.out.signals.truncate(64);
            }
        }

        fn expire(&mut self, now: f64) {
            while !self.matches.is_empty() && now - self.matches[0].0 > 1.5 {
                let (at, cut, p, _, qty, side, born, initial) = self.matches.remove(0);
                if cut && qty > 0 {
                    self.out.event("未配對減量", p, qty, side, now);
                    let age = born.map_or(-1.0, |born| at - born);
                    if (0.0..=2.0).contains(&age)
                        && initial >= 20
                        && qty as f64 >= initial as f64 * 0.9
                    {
                        self.signal("快速撤量候選", p, qty, side, now);
                    }
                }
            }
            self.hits.retain(|_, v| now - v.0 <= 5.0);
            self.last.retain(|_, t| now - *t <= 10.0);
        }

        fn pair(
            &mut self,
            cut: bool,
            p: i64,
            oid: &str,
            mut qty: i64,
            side: char,
            now: f64,
            born: Option<f64>,
            initial: i64,
        ) {
            if oid.is_empty() || oid == "0" {
                return;
            }
            self.expire(now);
            for old in self.matches.iter_mut().rev() {
                if old.1 == cut || old.2 != p || old.3 != oid || old.4 == 0 || old.5 != side {
                    continue;
                }
                let matched = qty.min(old.4);
                qty -= matched;
                old.4 -= matched;
                self.out.pairs += 1;
                self.out.event("成交配對", p, matched, side, now);
                let hit = self.hits.entry((oid.into(), p)).or_default();
                *hit = (now, hit.1 + matched, hit.2);
                if qty == 0 {
                    break;
                }
            }
            if qty > 0 {
                self.matches
                    .push((now, cut, p, oid.into(), qty, side, born, initial));
            }
        }

        fn trade(
            &mut self,
            p: i64,
            oid: &str,
            qty: i64,
            side: char,
            now: f64,
            subscribed: bool,
            resting_at_price: bool,
        ) {
            let resting = if side == 'B' { 'A' } else { 'B' };
            if subscribed || self.matches.iter().any(|v| v.2 == p) {
                self.pair(false, p, oid, qty, resting, now, None, 0);
            }
            self.flow.push_back((now, p, qty, side));
            while now - self.flow[0].0 > 5.0 {
                self.flow.pop_front();
            }
            let same = self.flow.iter().filter(|v| v.1 == p && v.3 == side);
            let volume = same.map(|v| v.2).sum();
            let prices = || self.flow.iter().map(|v| v.1);
            let width = prices().max().unwrap() - prices().min().unwrap();
            if volume >= 20 && self.flow.len() >= 3 && width <= 1 && resting_at_price {
                self.signal("吸收候選", p, volume, resting, now);
            }
        }

        fn increase(&mut self, p: i64, oid: &str, qty: i64, side: char, now: f64, is_add: bool) {
            self.out
                .event(if is_add { "新增" } else { "加量" }, p, qty, side, now);
            if let Some(hit) = self.hits.get_mut(&(oid.into(), p)) {
                if hit.1 > 0 && now - hit.0 <= 2.0 {
                    *hit = (now, 0, hit.2 + 1);
                    if hit.2 >= 2 {
                        self.signal("冰山候選", p, qty, side, now);
                    }
                }
            }
        }
    }

    #[test]
    fn agrees_with_plain_lists_on_random_input() {
        const IDS: [&str; 7] = ["7", "07", "8", "test-id", "", "0", "9999999999999999999"];
        const STEPS: [f64; 10] = [0.0, 0.0, 0.01, 0.05, 0.1, 0.25, 0.5, 1.5, 2.0, 5.0];
        let mut state = 1u64;
        let mut pick = |n: usize| {
            state = state
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            (state >> 33) as usize % n
        };
        let mut seen = HashMap::new();
        for round in 0..300 {
            let (mut a, mut b) = (Flow::default(), Plain::default());
            let mut now = [1.0, 1_798_000_000.0][round % 2];
            for _ in 0..400 {
                now += STEPS[pick(if round % 3 == 0 { 10 } else { 7 })];
                if pick(40) == 0 {
                    now -= STEPS[pick(10)]; // Clock correction.
                }
                let p = 400 + pick(3) as i64 * [1, 1, 2][round % 3];
                let (oid, side) = (IDS[pick(7)], ['B', 'A'][pick(2)]);
                let qty = 1 + pick(30) as i64;
                match pick(20) {
                    0..=6 => {
                        let (subscribed, resting) = (pick(3) > 0, pick(3) > 0);
                        a.trade(p, oid, qty, side, now, subscribed, resting);
                        b.trade(p, oid, qty, side, now, subscribed, resting);
                    }
                    7..=12 => {
                        let born = [None, Some(now), Some(now - 1.5), Some(now - 3.0)][pick(4)];
                        let initial = qty + pick(4) as i64;
                        a.cut(p, oid, qty, side, now, born, initial);
                        b.pair(true, p, oid, qty, side, now, born, initial);
                    }
                    13..=17 => {
                        let is_add = pick(2) == 0;
                        a.increase(p, oid, qty, side, now, is_add);
                        b.increase(p, oid, qty, side, now, is_add);
                    }
                    18 => {
                        a.expire(now);
                        b.expire(now);
                    }
                    _ if pick(4) == 0 => {
                        a.reset();
                        b.matches.clear();
                        b.hits.clear();
                        b.flow.clear();
                    }
                    _ => {
                        a.invalidate(p);
                        b.matches.retain(|v| v.2 != p);
                        b.hits.retain(|k, _| k.1 != p);
                    }
                }
                assert_eq!(a.pairs, b.out.pairs);
                assert_eq!(a.events, b.out.events);
                assert_eq!(a.signals, b.out.signals);
                *seen.entry(a.events.front().map(|e| e.1)).or_insert(0) += 1;
            }
            a.expire(now + 99.0);
            a.expire(now + 199.0); // Also the cooldown of a signal the first call raised.
            assert!(a.matches.is_empty() && a.open.is_empty() && a.queued.is_empty());
            assert!(a.hits.map.is_empty() && a.hits.log.is_empty() && a.last_signal.map.is_empty());
        }
        for kind in [
            "新增",
            "加量",
            "成交配對",
            "未配對減量",
            "快速撤量候選",
            "冰山候選",
            "吸收候選",
        ] {
            assert!(seen.contains_key(&Some(kind)), "{kind} never happened");
        }
    }
}
