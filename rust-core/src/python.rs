//! Python boundary. Only normalized market data enters the core.
use crate::book::{Book, Request, Update};
use pyo3::{prelude::*, types::PyDict};

type Change = (
    i64,
    Option<i64>,
    i32,
    String,
    Option<char>,
    Option<i64>,
    Option<u64>,
);
type SnapshotRow = (i64, char, String, i64, Option<u64>);

#[pyclass(name = "Book")]
struct NativeBook(Book);

#[pymethods]
impl NativeBook {
    #[new]
    fn new(symbol: String, limit: usize) -> Self {
        Self(Book::new(symbol, limit))
    }

    fn reconcile(&mut self, now: f64) -> Vec<Request> {
        self.0.reconcile(now);
        self.0.requests()
    }

    fn mbp(&mut self, kind: i32, now: f64, changes: Option<Vec<(i64, char, i64)>>) -> Vec<Request> {
        self.0.mbp(kind, changes, now);
        self.0.requests()
    }

    fn ack(&mut self, tag: &str, success: bool, now: f64) -> Vec<Request> {
        self.0.ack(tag, success, now);
        self.0.requests()
    }

    fn snapshot(
        &mut self,
        tag: &str,
        seq: u64,
        done: bool,
        rows: Vec<SnapshotRow>,
        now: f64,
    ) -> Vec<Request> {
        self.0.snapshot(tag, seq, done, rows, now);
        self.0.requests()
    }

    fn update(&mut self, seq: u64, now: f64, updates: Option<Vec<Change>>) -> Vec<Request> {
        if let Some(batch) = updates {
            for (p, prev, action, id, side, size, priority) in batch {
                self.0.update(
                    p,
                    prev,
                    Update {
                        seq,
                        action,
                        id,
                        side,
                        size,
                        priority,
                    },
                    now,
                );
            }
        } else {
            self.0.invalidate_all(now);
        }
        self.0.requests()
    }

    fn quote(&mut self, side: char, p: i64) {
        self.0.quote(side, p);
    }

    fn trade(&mut self, ms: i64, p: i64, qty: i64, side: char, id: &str, now: f64) {
        self.0.trade(ms, p, qty, side, id, now);
    }

    fn view<'py>(&self, py: Python<'py>, cursor: u64) -> PyResult<Bound<'py, PyDict>> {
        let v = self.0.view(cursor);
        let out = PyDict::new(py);
        out.set_item("rows", v.rows)?;
        out.set_item("ticks", v.ticks)?;
        out.set_item("cursor", v.cursor)?;
        out.set_item("gaps", v.gaps)?;
        out.set_item("image", v.image)?;
        out.set_item("bbo", v.bbo)?;
        out.set_item("pairs", v.pairs)?;
        out.set_item("events", v.events)?;
        out.set_item("signals", v.signals)?;
        Ok(out)
    }
}

#[pymodule]
fn cme_book(m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add_class::<NativeBook>()?;
    Ok(())
}
