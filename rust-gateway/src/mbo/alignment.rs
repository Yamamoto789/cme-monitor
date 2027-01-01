//! Match independent sweep histories inside the gateway. Only the histories'
//! own serials may cross the socket. No aggressor or passive identifiers.
use super::*;

pub(super) struct StopMark {
    pub(super) ms: i64,
    pub(super) chain: Option<u64>,
}

// Preserve both sides' original grouping. Reused IDs are ambiguous even
// if one occurrence is nearer in time than another.
fn tape_peer<'a>(raw: &'a Events, native: &Events, b: &Event) -> Option<&'a Event> {
    if b.kind != "sweep" || b.key <= 0 {
        return None;
    }
    let peer = |x: &&Event| x.kind == "sweep" && x.key == b.key && x.side == b.side;
    let mut tape = raw
        .history
        .iter()
        .filter(peer)
        .filter(|x| x.end.abs_diff(b.end) <= PAIR as u64);
    let a = tape.next()?;
    if tape.next().is_some() {
        return None;
    }
    let mut labels = native
        .history
        .iter()
        .filter(peer)
        .filter(|x| x.end.abs_diff(a.end) <= PAIR as u64);
    let label = labels.next()?;
    (label.ms == b.ms && label.end == b.end && labels.next().is_none()).then_some(a)
}

impl Tracker {
    // Only move chart marks with independently matching direction, endpoints,
    // quantity and fill count. Re-evaluate provisional links on either callback.
    pub(super) fn align_chart(&mut self, key: i64, side: char) {
        for e in self
            .events
            .history
            .iter_mut()
            .filter(|e| e.native && e.kind == "sweep" && e.key == key && e.side == side)
        {
            e.chart_clock = tape_peer(&self.raw, &self.native, e)
                .filter(|a| (a.lo, a.hi, a.qty, a.fills) == (e.lo, e.hi, e.qty, e.fills))
                .map(|a| (a.ms, a.end));
        }
    }

    pub(super) fn sweep_links(&self) -> Vec<(u64, u64)> {
        self.native
            .history
            .iter()
            .filter_map(|b| tape_peer(&self.raw, &self.native, b).map(|a| (a.id, b.id)))
            .collect()
    }

    // Chart only. Keep a small stop-labelled sweep visible even if the stop
    // cluster never qualifies. A completed chain absorbs its own sweeps.
    pub(super) fn chart_sweep(&mut self, mut e: Event) {
        if let Some(mark) = self
            .stop_marks
            .get(&(e.key, e.side))
            .filter(|mark| mark.ms.abs_diff(e.end) <= PAIR as u64)
        {
            if let Some(id) = mark.chain {
                if let Some(chain) = self.events.history.iter_mut().find(|v| v.id == id) {
                    chain.crossed = true;
                }
                return;
            }
            e.stop_tagged = true;
        }
        let (key, side) = (e.key, e.side);
        self.events.publish(e);
        self.align_chart(key, side);
    }

    pub(super) fn mark_stop(&mut self, t: Print) {
        let key = (t.active, t.side);
        if self.stop_marks.len() < MAX_KEYS || self.stop_marks.contains_key(&key) {
            let mark = self.stop_marks.entry(key).or_insert(StopMark {
                ms: t.ms,
                chain: None,
            });
            if mark.ms.abs_diff(t.ms) > PAIR as u64 {
                mark.chain = None;
            }
            mark.ms = t.ms;
        }
        for e in &mut self.events.history {
            if e.kind == "sweep" && (e.key, e.side) == key && e.end.abs_diff(t.ms) <= PAIR as u64 {
                e.stop_tagged = true;
            }
        }
    }

    pub(super) fn chart_stop(&mut self, mut e: Event) {
        // A cluster can include several aggressors, not just its first ID.
        let ids = &self.ats_stop.ids;
        let mut crossed = false;
        self.events.history.retain(|v| {
            if v.kind == "sweep"
                && v.side == e.side
                && ids.contains_key(&v.key)
                && v.end.abs_diff(e.end) <= PAIR as u64
            {
                crossed = true;
                self.withdrawn.push_back(v.id);
                if self.withdrawn.len() > HISTORY {
                    self.withdrawn.pop_front();
                }
                false
            } else {
                true
            }
        });
        e.crossed = crossed
            || self
                .events
                .history
                .iter()
                .any(|v| v.native && v.crossed && v.same(&e));
        let side = e.side;
        self.events.publish(e);
        let id = self.events.history[0].id;
        for key in ids.keys() {
            if let Some(mark) = self.stop_marks.get_mut(&(*key, side)) {
                mark.chain = Some(id);
            }
        }
    }
}
