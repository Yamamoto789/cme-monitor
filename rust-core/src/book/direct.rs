//! An order-only image has no independent MBP. Derive the depth and quotes
//! from active IDs, reusing the same queue ordering and flow matcher.
use super::*;

#[derive(Default)]
pub struct Direct {
    prices: HashMap<u64, Price>,
    mixed: HashSet<Price>,
    // The initial rows are complete before the two sides necessarily agree.
    // Allow subsequent absolute changes without claiming a publishable image.
    deltas: bool,
}
impl Direct {
    pub fn begin_deltas(&mut self) {
        self.deltas = true;
    }
    pub fn resting(&self, book: &Book, id: u64) -> Option<(Price, char, i64, Option<u64>)> {
        let p = *self.prices.get(&id)?;
        let o = book.levels.get(&p)?.orders.get(&id.to_string())?;
        Some((p, o.side, o.qty, o.priority))
    }

    pub fn len(&self) -> usize {
        self.prices.len()
    }
    pub fn is_empty(&self) -> bool {
        self.prices.is_empty()
    }

    // In CME1 the first batch includes any callbacks that overlapped image
    // collection. Keep absolute sizes and prints, never classify the overlap.
    pub fn baseline(&self, book: &mut Book) {
        book.flow = Flow::default();
        book.peaks.clear();
        for level in book.levels.values_mut() {
            for o in level.orders.values_mut() {
                o.born = None;
                o.initial = o.qty;
            }
        }
    }

    // The caller discards the entire book on failure. Deletes are idempotent
    // because the subscription overlaps the initial snapshot.
    pub fn apply(
        &mut self,
        book: &mut Book,
        id: u64,
        row: Option<(Price, char, i64, Option<u64>)>,
        now: f64,
    ) -> bool {
        if id == 0 {
            return false;
        }
        let key = id.to_string();
        let old = self.prices.get(&id).copied();
        if let Some(p) = old {
            if row.is_none_or(|r| r.0 != p) {
                let level = book.levels.get_mut(&p).unwrap();
                let o = level.orders.remove(&key).unwrap();
                if row.is_none() {
                    book.flow
                        .cut(p, &key, o.qty, o.side, now, o.born, o.initial);
                }
                if level.orders.is_empty() {
                    book.levels.remove(&p);
                    book.depth.remove(&p);
                    self.mixed.remove(&p);
                } else {
                    let depth = book.depth.get_mut(&p).unwrap();
                    depth.1 -= o.qty;
                    if self.mixed.contains(&p) {
                        let side = level.orders.values().next().unwrap().side;
                        if level.orders.values().all(|x| x.side == side) {
                            self.mixed.remove(&p);
                            depth.0 = side;
                        }
                    }
                }
                self.prices.remove(&id);
            }
        }
        let Some((p, side, qty, priority)) = row else {
            return true;
        };
        if !(1..40_000_000).contains(&p)
            || !matches!(side, 'A' | 'B')
            || !(1..=100_000_000).contains(&qty)
            || (self.len() >= 100_000 && old.is_none())
        {
            return false;
        }
        let level = book.levels.entry(p).or_insert_with(|| Level {
            ack: true,
            ready: true,
            ..Default::default()
        });
        let depth = book.depth.entry(p).or_insert((side, 0));
        // A passive order can disappear after the first order on the
        // opposite side arrives. Only publish once that transition settles.
        if depth.0 != side {
            self.mixed.insert(p);
        }
        let prior = level.orders.get(&key).map_or(0, |o| o.qty);
        if (!book.image && !self.deltas) || old.is_some_and(|v| v != p) {
            if prior != 0 {
                return false;
            }
            level.ordinal += 1;
            level.orders.insert(
                key,
                Order {
                    side,
                    qty,
                    priority,
                    born: None,
                    initial: qty,
                    ordinal: level.ordinal,
                },
            );
        } else {
            let u = Update {
                seq: 0,
                action: if prior == 0 { 1 } else { 2 },
                id: key,
                side: Some(side),
                size: Some(qty),
                priority,
            };
            if !level.apply(p, u, now, &mut book.flow) {
                return false;
            }
        }
        depth.1 += qty - prior;
        if book.image && book.chart_depth.is_none() && qty > prior && !self.mixed.contains(&p) {
            book.peaks.push((p, side, depth.1));
        }
        self.prices.insert(id, p);
        true
    }
    // A single atomic, independently observed, two-sided DOM. Preserve raw IDs,
    // even at inconsistent prices. Book::rows checks side AND quantity before
    // exposing any queue. A correction must not look like an execution/cancel.
    pub fn chart_snapshot(&self, book: &mut Book, rows: &[(Price, char, i64)]) -> bool {
        let mut depth = Depth::new();
        let (mut bid, mut ask) = (0, i64::MAX);
        for &(p, side, q) in rows {
            if !(1..40_000_000).contains(&p)
                || !(1..=100_000_000).contains(&q)
                || depth.insert(p, (side, q)).is_some()
            {
                return false;
            }
            match side {
                'B' => bid = bid.max(p),
                'A' => ask = ask.min(p),
                _ => return false,
            }
        }
        if bid == 0 || ask == i64::MAX || bid >= ask {
            return false;
        }
        book.chart_depth = Some(depth);
        true
    }
    pub fn finish(&self, book: &mut Book, now: f64) -> bool {
        let depth = book.chart_depth.as_ref().unwrap_or(&book.depth);
        let bid = depth
            .iter()
            .rev()
            .find(|(_, v)| v.0 == 'B')
            .map(|(&p, _)| p);
        let ask = depth.iter().find(|(_, v)| v.0 == 'A').map(|(&p, _)| p);
        let (Some(b), Some(a)) = (bid, ask) else {
            return false;
        };
        if b >= a || (book.chart_depth.is_none() && !self.mixed.is_empty()) {
            return false;
        }
        book.quote('B', b);
        book.quote('A', a);
        book.flow.expire(now);
        book.image = true;
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn chart_dom_is_atomic_and_does_not_rewrite_conflicting_orders() {
        let mut b = Book::default();
        let mut d = Direct::default();
        for (id, p, s, q) in [
            (1, 400, 'B', 2),
            (2, 401, 'A', 3),
            (3, 439, 'B', 1),
            (4, 401, 'B', 1),
        ] {
            assert!(d.apply(&mut b, id, Some((p, s, q, Some(id))), 1.));
        }
        assert!(!d.finish(&mut b, 1.));
        let dom = [(400, 'B', 2), (401, 'A', 3), (402, 'A', 4)];
        assert!(d.chart_snapshot(&mut b, &dom));
        assert!(d.finish(&mut b, 1.));
        assert_eq!(d.len(), 4);
        assert_eq!(
            b.rows(),
            vec![
                (402, 'A', 4, None, None),
                (401, 'A', 3, None, None),
                (400, 'B', 2, Some(1), Some(vec![2]))
            ]
        );
        assert!(d.resting(&b, 3).is_some());
        for bad in [
            &dom[..1],
            &[(400, 'B', 1), (400, 'A', 1)],
            &[(400, 'A', 1), (401, 'B', 1)],
            &[(400, 'B', 1), (401, 'A', 0)],
        ] {
            assert!(!d.chart_snapshot(&mut b, bad));
            assert_eq!(b.rows().len(), 3);
        }
        assert!(d.apply(&mut b, 4, None, 1.1));
        assert!(d.finish(&mut b, 1.1));
        assert_eq!(b.rows()[1].3, Some(1));
        assert!(d.chart_snapshot(&mut b, &[(400, 'B', 1), (401, 'A', 3)]));
        assert_eq!(b.rows()[1].3, None);
        assert!(b.view(0).events.is_empty());
    }

    #[test]
    fn image_has_no_flow_and_updates_use_passive_id() {
        let mut b = Book::default();
        let mut d = Direct::default();
        for (id, p, s, q, prio) in [
            (1, 400, 'B', 2, 3),
            (2, 401, 'A', 3, 9),
            (3, 401, 'A', 1, 4),
        ] {
            assert!(d.apply(&mut b, id, Some((p, s, q, Some(prio))), 1.));
        }
        assert!(d.finish(&mut b, 1.));
        assert!(b.view(0).events.is_empty());
        assert_eq!(b.rows()[0], (401, 'A', 4, Some(2), Some(vec![1, 3])));
        b.trade(1000, 401, 2, 'B', "2", 1.);
        assert!(d.apply(&mut b, 2, Some((401, 'A', 1, Some(9))), 1.01));
        assert_eq!(b.view(0).pairs, 1);
        assert!(d.apply(&mut b, 2, Some((402, 'A', 1, Some(10))), 1.1));
        assert!(d.apply(&mut b, 3, None, 1.2));
        assert!(d.apply(&mut b, 3, None, 1.2));
        assert!(d.finish(&mut b, 1.3));
        assert_eq!(b.view(0).bbo[&'A'], 402);
        assert_eq!(d.len(), 2);
    }
}
