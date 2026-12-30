//! Read-only Test diagnostic. Subscribe once to each visible side, never log order IDs.
use crate::{contract, feed::*, network::*, now, pb::*, Args, Result, INVALID};
use prost::Message;
use serde_json::json;
use std::collections::{BTreeMap, HashSet};
use tokio::time::{self, Duration};
#[derive(Default)]
struct Sample {
    symbol: String,
    counts: BTreeMap<&'static str, usize>,
    levels: BTreeMap<&'static str, (i64, &'static str)>,
    trades: HashSet<(i64, String)>,
    orders: HashSet<(i64, String)>,
    last: Option<f64>,
    image: Option<f64>,
}
impl Sample {
    fn add(&mut self, k: &'static str, n: usize) {
        *self.counts.entry(k).or_default() += n
    }
    fn request(&mut self, out: &mut Packets, p: i64, side: &'static str, source: &'static str) {
        if p > 0 && !self.levels.contains_key(side) && !self.watching(p) {
            self.levels.insert(side, (p, source));
            level(
                out,
                &self.symbol,
                p,
                Some(format!("{}-{side}", &self.symbol[..2])),
            );
        }
    }
    fn watching(&self, p: i64) -> bool {
        self.levels.values().any(|v| v.0 == p)
    }
    fn observe(&mut self, id: String, p: i64, kind: &'static str) {
        if !id.is_empty() && id != "0" && self.watching(p) {
            self.orders.insert((p, id));
            self.add(kind, 1);
        }
    }
    fn finish(&self, root: &str) -> bool {
        let received = ["trades", "quote_updates"]
            .iter()
            .all(|k| self.counts.contains_key(k));
        println!(
            "{}",
            json!({"step":"sample","root":root,"symbol":self.symbol,"counts":self.counts,
        "trade_and_quote_updates":received,"trade_timestamp_age_s":self.last.map(|v|now()-v),
        "snapshot_timestamp_age_s":self.image.map(|v|now()-v),"mbo_requested":!self.levels.is_empty(),
        "mbo_level_source":self.levels.iter().map(|(k,v)|(k,v.1)).collect::<BTreeMap<_,_>>(),
        "same_price_shared_ids":self.trades.intersection(&self.orders).count(),"mbo_id_observed":!self.orders.is_empty()})
        );
        received
    }
}
fn root(sym: &str) -> Option<&str> {
    let r = sym.get(..2)?;
    (matches!(r, "ES" | "NQ") && contract(&sym[2..], 4)).then_some(r)
}
fn report(id: i32, tag: &[String], codes: &[String]) {
    let tag = tag
        .first()
        .map(String::as_str)
        .filter(|s| matches!(*s, "ES" | "NQ" | "ES-bid" | "ES-ask" | "NQ-bid" | "NQ-ask"))
        .unwrap_or("unknown");
    let code = codes.first().and_then(|s| s.parse::<i32>().ok());
    println!("{}", json!({"template":id,"tag":tag,"code":code}));
}
#[derive(Default)]
struct Probe(BTreeMap<String, Sample>);
impl Probe {
    fn start(&mut self, month: &str) -> Packets {
        let mut out = vec![];
        for r in ["ES", "NQ"] {
            let s = self.0.entry(r.into()).or_default();
            if month.is_empty() {
                out.push(encode(RequestFrontMonthContract {
                    template_id: 113,
                    user_msg: vec![r.into()],
                    symbol: Some(r.into()),
                    exchange: Some("CME".into()),
                    need_updates: Some(false),
                }));
            } else {
                s.symbol = format!("{r}{month}");
                out.push(encode(RequestSearchSymbols {
                    template_id: 109,
                    search_text: Some(r.into()),
                    exchange: Some("CME".into()),
                    instrument_type: Some(1),
                    pattern: Some(2),
                    user_msg: vec![r.into()],
                    ..Default::default()
                }));
                out.push(subscribe(&s.symbol, r));
            }
        }
        out
    }
    fn accept(&mut self, frame: &[u8]) -> Result<Packets> {
        let (kind, d) = unpack(frame)?;
        let mut out = vec![];
        macro_rules! read {
            ($t:ident) => {
                $t::decode(d).map_err(|_| INVALID)?
            };
        }
        macro_rules! sample {
            ($m:ident) => {{
                let Some(s) = self.0.values_mut().find(|s| {
                    !s.symbol.is_empty() && s.symbol == $m.symbol() && $m.exchange() == "CME"
                }) else {
                    return Ok(out);
                };
                s
            }};
        }
        match kind {
            114 => {
                let m = read!(ResponseFrontMonthContract);
                report(kind, &m.user_msg, &m.rp_code);
                if let Some(r) = root(m.trading_symbol()) {
                    let s = self.0.get_mut(r).ok_or(INVALID)?;
                    if s.symbol.is_empty()
                        && m.rp_code.first().is_none_or(|v| v == "0")
                        && m.user_msg.first().is_none_or(|v| v == r)
                        && m.trading_exchange
                            .as_deref()
                            .filter(|x| !x.is_empty())
                            .unwrap_or(m.exchange())
                            == "CME"
                    {
                        s.symbol = m.trading_symbol().into();
                        out.push(subscribe(&s.symbol, r));
                    }
                }
            }
            110 => {
                let m = read!(ResponseSearchSymbols);
                if !m.rp_code.is_empty() {
                    report(kind, &m.user_msg, &m.rp_code);
                }
                if let Some(r) = root(m.symbol()).filter(|_| m.exchange() == "CME") {
                    let s = self.0.get_mut(r).ok_or(INVALID)?;
                    s.add("contract_matches", 1);
                    if s.symbol == m.symbol() {
                        s.add("requested_symbol_listed", 1)
                    }
                }
            }
            101 => {
                let m = read!(ResponseMarketDataUpdate);
                report(kind, &m.user_msg, &m.rp_code);
            }
            118 => {
                let m = read!(ResponseDepthByOrderUpdates);
                report(kind, &m.user_msg, &m.rp_code);
            }
            116 => {
                let m = read!(ResponseDepthByOrderSnapshot);
                for code in [&m.rp_code, &m.rq_handler_rp_code] {
                    if !code.is_empty() {
                        report(kind, &m.user_msg, code);
                        if code[0] != "0" {
                            return Ok(out);
                        }
                    }
                }
                let s = sample!(m);
                let p = price(m.depth_price());
                for id in m.exchange_order_id {
                    s.observe(id, p, "mbo_snapshot_ids")
                }
            }
            150 => {
                let m = read!(LastTrade);
                let s = sample!(m);
                let p = price(m.trade_price());
                if m.presence_bits() & 1 != 0 && p > 0 && qty(m.trade_size_64, m.trade_size)? > 0 {
                    let stamp = (m.ssboe() > 0 && (0..1_000_000).contains(&m.usecs()))
                        .then(|| f64::from(m.ssboe()) + f64::from(m.usecs()) / 1e6);
                    if m.is_snapshot() {
                        s.image = stamp;
                        s.add("trade_images", 1);
                    } else {
                        s.last = stamp;
                        s.add("trades", 1);
                        if matches!(m.aggressor, Some(1 | 2)) {
                            s.add("classified", 1)
                        }
                        if !matches!(m.exchange_order_id(), "" | "0") {
                            s.add("trades_with_order_id", 1);
                            if s.watching(p) {
                                s.trades.insert((p, m.exchange_order_id().into()));
                            }
                        }
                        if !matches!(m.aggressor_exchange_order_id(), "" | "0") {
                            s.add("trades_with_aggressor_id", 1)
                        }
                    }
                }
            }
            151 => {
                let m = read!(BestBidOffer);
                let s = sample!(m);
                let mut seen = false;
                for (bit, side, p, q) in [
                    (
                        1,
                        "bid",
                        price(m.bid_price()),
                        qty(m.bid_size_64, m.bid_size)?,
                    ),
                    (
                        2,
                        "ask",
                        price(m.ask_price()),
                        qty(m.ask_size_64, m.ask_size)?,
                    ),
                ] {
                    if m.presence_bits() & bit != 0 && p > 0 {
                        seen = true;
                        if q > 0 {
                            s.request(&mut out, p, side, "best_quote")
                        }
                    }
                }
                if seen {
                    s.add(
                        if m.is_snapshot() {
                            "quote_images"
                        } else {
                            "quote_updates"
                        },
                        1,
                    )
                }
            }
            156 => {
                let m = read!(OrderBook);
                let s = sample!(m);
                if !m.bid_price.is_empty() || !m.ask_price.is_empty() {
                    s.add("book_frames", 1);
                }
                if matches!(m.update_type, Some(3..=7)) {
                    for (side, ps, qs) in [
                        ("bid", m.bid_price, sizes(m.bid_size_64, m.bid_size)?),
                        ("ask", m.ask_price, sizes(m.ask_size_64, m.ask_size)?),
                    ] {
                        if ps.len() != qs.len() {
                            continue;
                        }
                        let mut prices = ps
                            .into_iter()
                            .zip(qs)
                            .filter(|v| v.1 > 0)
                            .map(|v| price(v.0))
                            .filter(|p| *p > 0);
                        let best = if side == "bid" {
                            prices.by_ref().max()
                        } else {
                            prices.min()
                        };
                        if let Some(p) = best {
                            s.request(&mut out, p, side, "book_frame")
                        }
                    }
                }
            }
            160 => {
                let m = read!(DepthByOrder);
                let s = sample!(m);
                if s.levels.is_empty() {
                    return Ok(out);
                }
                if m.sequence_number() > 0 {
                    s.add("mbo_sequenced_frames", 1)
                }
                s.add("mbo_priorities", m.depth_order_priority.len());
                if m.depth_price.len() != m.exchange_order_id.len() {
                    s.add("mbo_unaligned_frames", 1)
                } else {
                    for (p, id) in m.depth_price.into_iter().zip(m.exchange_order_id) {
                        s.observe(id, price(p), "mbo_update_ids")
                    }
                }
                for act in m.update_type {
                    s.add(
                        match act {
                            1 => "mbo_new",
                            2 => "mbo_change",
                            3 => "mbo_delete",
                            _ => continue,
                        },
                        1,
                    )
                }
            }
            _ => {}
        }
        Ok(out)
    }
}
pub async fn sample(args: &Args, ws: &mut Wire, period: Duration) -> Result<bool> {
    let mut p = Probe::default();
    dispatch(ws, p.start(&args.contract)).await?;
    let mut beat = time::interval_at(time::Instant::now() + period, period);
    let end = time::Instant::now() + Duration::from_secs(args.seconds);
    loop {
        tokio::select! {
            _=time::sleep_until(end)=>break,
            _=beat.tick()=>send(ws,heartbeat()).await?,
            frame=recv(ws)=>dispatch(ws,p.accept(&frame?)?).await?,
            _=tokio::signal::ctrl_c()=>break,
        }
    }
    let mut ok = true;
    for (r, s) in p.0 {
        ok &= s.finish(&r)
    }
    Ok(ok)
}

#[test]
fn both_sides_no_repeat_and_isolate_contracts() {
    let mut p = Probe::default();
    let initial = p.start("H7");
    assert_eq!(
        initial
            .iter()
            .map(|b| unpack(b).unwrap().0)
            .collect::<Vec<_>>(),
        [109, 100, 109, 100]
    );
    let bbo = encode(BestBidOffer {
        template_id: 151,
        symbol: Some("ESH7".into()),
        exchange: Some("CME".into()),
        presence_bits: Some(3),
        bid_price: Some(100.),
        ask_price: Some(100.25),
        bid_size_64: Some(1),
        ask_size: Some(2),
        ..Default::default()
    });
    assert_eq!(p.accept(&bbo).unwrap().len(), 4);
    assert!(p.accept(&bbo).unwrap().is_empty());
    assert_eq!(p.0["ES"].counts["quote_updates"], 2);
    assert!(p.0["NQ"].levels.is_empty());
    let mut front = Probe::default();
    assert_eq!(front.start("").len(), 2);
    let reply = encode(ResponseFrontMonthContract {
        template_id: 114,
        user_msg: vec!["NQ".into()],
        trading_exchange: Some("CME".into()),
        trading_symbol: Some("NQH7".into()),
        rp_code: vec!["0".into()],
        ..Default::default()
    });
    assert_eq!(front.accept(&reply).unwrap().len(), 1);
    assert!(front.accept(&reply).unwrap().is_empty());
}
