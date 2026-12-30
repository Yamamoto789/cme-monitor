use crate::{now, Result};
use serde::Deserialize;
use std::collections::BTreeMap;
type Levels = Vec<[String; 2]>;
#[derive(Deserialize)]
pub struct Snapshot {
    #[serde(rename = "lastUpdateId")]
    seq: u64,
    bids: Levels,
    asks: Levels,
}
#[derive(Deserialize)]
pub struct Diff {
    #[serde(rename = "U")]
    first: u64,
    u: u64,
    pu: u64,
    #[serde(rename = "E")]
    pub ms: i64,
    e: String,
    s: String,
    st: Option<u8>,
    b: Levels,
    a: Levels,
}
pub const ROW: usize = 1032;
pub struct Book {
    bids: BTreeMap<i64, f64>,
    asks: BTreeMap<i64, f64>,
    low: i64,
    high: i64,
    seq: u64,
    bridged: bool,
}
fn price(input: &str) -> Result<i64> {
    let p = input.parse::<f64>()? * 100.;
    if !p.is_finite() || p < 1. || p > 1e11 || (p - p.round()).abs() > 0.0001 {
        return Err("invalid price".into());
    }
    Ok(p.round() as i64)
}
fn apply(side: &mut BTreeMap<i64, f64>, rows: Levels, low: i64, high: i64) -> Result<()> {
    for [p, q] in rows {
        let p = price(&p)?;
        let q = q.parse::<f64>()?;
        if !q.is_finite() || !(0.0..=1e12).contains(&q) {
            return Err("invalid quantity".into());
        }
        if p < low || p > high {
            continue;
        }
        if q == 0. {
            side.remove(&p);
        } else {
            side.insert(p, q);
        }
    }
    Ok(())
}
impl Book {
    pub fn new(s: Snapshot) -> Result<Self> {
        let mut bids = BTreeMap::new();
        let mut asks = BTreeMap::new();
        apply(&mut bids, s.bids, 0, i64::MAX)?;
        apply(&mut asks, s.asks, 0, i64::MAX)?;
        let low = *bids.first_key_value().ok_or("empty bids")?.0;
        let high = *asks.last_key_value().ok_or("empty asks")?.0;
        let book = Self {
            bids,
            asks,
            low,
            high,
            seq: s.seq,
            bridged: false,
        };
        book.bbo()?;
        Ok(book)
    }
    fn bbo(&self) -> Result<(i64, i64)> {
        let b = *self.bids.last_key_value().ok_or("empty bids")?.0;
        let a = *self.asks.first_key_value().ok_or("empty asks")?.0;
        if b >= a {
            return Err("crossed book".into());
        }
        Ok((b, a))
    }
    pub fn update(&mut self, d: Diff) -> Result<bool> {
        if d.s != "BTCUSDT"
            || d.e != "depthUpdate"
            || d.st.is_some_and(|v| v != 1)
            || now().abs_diff(d.ms) > 15000
            || d.first > d.u
        {
            return Err("unexpected depth event".into());
        }
        if d.u < self.seq || self.bridged && d.u == self.seq {
            return Ok(false);
        }
        // At startup the snapshot may fall inside a batch, or coincide
        // with the previous event. Afterwards pu must match exactly.
        if d.pu != self.seq && (self.bridged || d.first > self.seq) {
            return Err("depth sequence gap".into());
        }
        apply(&mut self.bids, d.b, self.low, self.high)?;
        apply(&mut self.asks, d.a, self.low, self.high)?;
        self.bbo()?;
        self.seq = d.u;
        self.bridged = true;
        Ok(true)
    }
    pub fn row(&self, ms: i64) -> Result<Vec<u8>> {
        if !self.bridged {
            return Err("snapshot awaiting depth synchronization".into());
        }
        let (b, a) = self.bbo()?;
        let lo = ((a + b) / 200) as i32 - 125;
        let mut out = Vec::with_capacity(ROW);
        for v in [ms as f64, b as f64 / 100., a as f64 / 100.] {
            out.extend(v.to_le_bytes())
        }
        out.extend(lo.to_le_bytes());
        let mut levels = [0.; 251];
        for side in [&self.bids, &self.asks] {
            for (p, q) in side.range((i64::from(lo) * 100)..((i64::from(lo) + 251) * 100)) {
                levels[(p / 100 - i64::from(lo)) as usize] += q;
            }
        }
        for (i, q) in levels.into_iter().enumerate() {
            let start = (i64::from(lo) + i as i64) * 100;
            let v = if start < self.low || start + 99 > self.high {
                f32::NAN
            } else {
                q as f32
            };
            out.extend(v.to_le_bytes())
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn book() -> Book {
        Book::new(serde_json::from_value(json!({"lastUpdateId":100,"bids":[["300.50","1"],["300.10","2"],["200.10","4"]],"asks":[["301.10","3"],["450.00","5"]]})).unwrap()).unwrap()
    }
    fn diff(first: u64, last: u64, prev: u64) -> Diff {
        serde_json::from_value(json!({"U":first,"u":last,"pu":prev,"E":now(),"e":"depthUpdate","s":"BTCUSDT","b":[],"a":[]})).unwrap()
    }
    #[test]
    fn bridge_overlap_and_require_predecessor() {
        let mut b = book();
        assert!(!b.update(diff(80, 99, 79)).unwrap());
        assert!(b.update(diff(98, 102, 97)).unwrap());
        assert!(!b.update(diff(98, 102, 97)).unwrap());
        assert!(b.update(diff(109, 112, 102)).unwrap());
        assert!(b.update(diff(113, 115, 111)).is_err());
        assert!(book().update(diff(109, 112, 100)).unwrap());
        assert!(book().update(diff(109, 112, 102)).is_err());
    }
    #[test]
    fn gap_requires_fresh_snapshot_and_bridge() {
        let mut b = book();
        assert!(b.row(1).is_err());
        assert!(!b.update(diff(80, 99, 79)).unwrap());
        assert!(b.row(2).is_err());
        assert!(b.update(diff(99, 100, 98)).unwrap());
        assert!(b.row(3).is_ok());
        assert!(b.update(diff(100, 104, 103)).is_err());

        // session() discards the failed book and starts from REST again.
        let mut restored = book();
        assert!(restored.row(4).is_err());
        assert!(restored.update(diff(100, 104, 99)).unwrap());
        assert!(restored.row(5).is_ok());
    }
    #[test]
    fn reject_wrong_market_stale_invalid_and_crossed_updates() {
        let event = || diff(99, 101, 98);
        let mut wrong_symbol = event();
        wrong_symbol.s = "ETHUSDT".into();
        let mut wrong_type = event();
        wrong_type.st = Some(2);
        let mut stale = event();
        stale.ms -= 16_000;
        let mut invalid = event();
        invalid.a = vec![["301.10".into(), "NaN".into()]];
        let mut crossed = event();
        crossed.b = vec![["301.10".into(), "1".into()]];
        for bad in [
            wrong_symbol,
            wrong_type,
            stale,
            invalid,
            crossed,
            diff(102, 101, 100),
        ] {
            assert!(book().update(bad).is_err());
        }
    }
    #[test]
    fn binary_bands_and_replacements() {
        let mut b = book();
        let mut d = diff(98, 100, 96);
        d.b = vec![["300.50".into(), "0".into()], ["300.20".into(), "7".into()]];
        b.update(d).unwrap();
        let r = b.row(1234).unwrap();
        assert_eq!(r.len(), ROW);
        let f64at = |i| f64::from_le_bytes(r[i..i + 8].try_into().unwrap());
        assert_eq!((f64at(0), f64at(8), f64at(16)), (1234., 300.2, 301.1));
        let lo = i32::from_le_bytes(r[24..28].try_into().unwrap());
        assert_eq!(lo, 175);
        let at = |price: i32| {
            let i = 28 + 4 * (price - lo) as usize;
            f32::from_le_bytes(r[i..i + 4].try_into().unwrap())
        };
        assert!(at(200).is_nan());
        assert_eq!(at(201), 0.);
        assert_eq!(at(300), 9.);
        assert_eq!(at(301), 3.);
    }
}
