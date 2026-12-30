//! Deterministic offline feed. Even the browser fixture goes through binary RProtocol frames.
use crate::{feed::*, now, pb::*, Result, INVALID};
use prost::Message;
use std::time::Instant;

pub fn populate(feed: &mut Feed) -> Result<()> {
    let now = now();
    feed.open("H7", 40);
    for (symbol, p) in [("ESH7", 22000), ("NQH7", 80000)] {
        let mut depth = OrderBook {
            template_id: 156,
            exchange: Some("CME".into()),
            symbol: Some(symbol.into()),
            update_type: Some(3),
            ..Default::default()
        };
        for i in -14..14 {
            let price = (p + i) as f64 / 4.;
            if i <= 0 {
                depth.bid_price.push(price);
                depth.bid_size.push(20 + i);
            } else {
                depth.ask_price.push(price);
                depth.ask_size.push(20 + i);
            }
        }
        feed.accept(
            &encode(ResponseMarketDataUpdate {
                template_id: 101,
                user_msg: vec![symbol.into()],
                rp_code: vec!["0".into()],
            }),
            now,
        )?;
        feed.accept(&encode(depth), now)?;
        for _ in 0..10 {
            for raw in feed.reconcile(now) {
                let (kind, data) = unpack(&raw)?;
                if kind != 115 {
                    continue;
                }
                let request = RequestDepthByOrderSnapshot::decode(data).map_err(|_| INVALID)?;
                let q = (request.depth_price() * 4.) as i32;
                feed.accept(
                    &encode(ResponseDepthByOrderUpdates {
                        template_id: 118,
                        user_msg: request.user_msg.clone(),
                        rp_code: vec!["0".into()],
                    }),
                    now,
                )?;
                feed.accept(
                    &encode(ResponseDepthByOrderSnapshot {
                        template_id: 116,
                        user_msg: request.user_msg,
                        rp_code: vec!["0".into()],
                        symbol: request.symbol,
                        exchange: request.exchange,
                        depth_price: request.depth_price,
                        depth_side: Some(if q <= p { 1 } else { 2 }),
                        depth_size: vec![20 + q - p],
                        depth_order_priority: vec![1],
                        exchange_order_id: vec![format!("fixture-{q}")],
                        ..Default::default()
                    }),
                    now,
                )?;
            }
        }
        for i in 0..3 {
            feed.accept(
                &encode(LastTrade {
                    template_id: 150,
                    symbol: Some(symbol.into()),
                    exchange: Some("CME".into()),
                    presence_bits: Some(1),
                    trade_price: Some((p + i) as f64 / 4.),
                    trade_size: Some(3),
                    aggressor: Some(1),
                    ssboe: Some(now as i32 - 10 + i * 5),
                    ..Default::default()
                }),
                now,
            )?;
        }
    }
    Ok(())
}

// The same two alternating wire packets and timestamps as benchmark_rithmic.py.
pub fn bench(count: usize) -> Result<()> {
    let mut f = Feed::default();
    f.open("H7", 0);
    let symbol = Some("ESH7".to_string());
    let exchange = Some("CME".to_string());
    let depth = |kind, q| {
        encode(OrderBook {
            template_id: 156,
            symbol: symbol.clone(),
            exchange: exchange.clone(),
            update_type: Some(kind),
            bid_price: vec![100.],
            bid_size_64: vec![q],
            ..Default::default()
        })
    };
    f.accept(&depth(3, 1), 1.)?;
    f.reconcile(1.);
    let tag = vec!["ESH7-1".into()];
    f.accept(
        &encode(ResponseDepthByOrderUpdates {
            template_id: 118,
            user_msg: tag.clone(),
            rp_code: vec!["0".into()],
        }),
        1.,
    )?;
    f.accept(
        &encode(ResponseDepthByOrderSnapshot {
            template_id: 116,
            user_msg: tag,
            rp_code: vec!["0".into()],
            symbol: symbol.clone(),
            exchange: exchange.clone(),
            depth_price: Some(100.),
            depth_side: Some(1),
            depth_size: vec![1],
            depth_order_priority: vec![1],
            exchange_order_id: vec!["fixture".into()],
            ..Default::default()
        }),
        1.,
    )?;
    let pairs = [2, 1].map(|q| {
        [
            encode(DepthByOrder {
                template_id: 160,
                symbol: symbol.clone(),
                exchange: exchange.clone(),
                update_type: vec![2],
                transaction_type: vec![1],
                depth_price: vec![100.],
                depth_size_64: vec![q],
                exchange_order_id: vec!["fixture".into()],
                ..Default::default()
            }),
            depth(7, q),
        ]
    });
    let start = Instant::now();
    for i in 0..count {
        let t = 2. + i as f64 / 10_000.;
        for frame in &pairs[i % 2] {
            if !f.accept(frame, t)?.is_empty() {
                return Err(INVALID);
            }
        }
        if i % 3000 == 0 && !f.reconcile(t).is_empty() {
            return Err(INVALID);
        }
    }
    let elapsed = start.elapsed().as_secs_f64();
    let v = f.0["ESH7"].view(0);
    let q = 1 + count % 2;
    if v["gaps"] != 0
        || v["rows"] != serde_json::json!([[400, "B", q, 1, [q]]])
        || f.0["NQH7"].view(0)["rows"] != serde_json::json!([])
    {
        return Err(INVALID);
    }
    println!(
        "native: {count} pairs in {elapsed:.4}s, {:.0} pairs/s, final queue OK",
        count as f64 / elapsed
    );
    Ok(())
}

// Short-lived change on an existing verified level. No network access.
pub fn pulse(f: &mut Feed) -> Result<()> {
    let start = now();
    for (dt, q) in [(0.05, 500), (0.18, 20)] {
        let symbol = Some("ESH7".to_string());
        let exchange = Some("CME".to_string());
        f.accept(
            &encode(DepthByOrder {
                template_id: 160,
                symbol: symbol.clone(),
                exchange: exchange.clone(),
                update_type: vec![2],
                transaction_type: vec![1],
                depth_price: vec![5500.],
                depth_size_64: vec![q],
                exchange_order_id: vec!["fixture-22000".into()],
                ..Default::default()
            }),
            start + dt,
        )?;
        f.accept(
            &encode(OrderBook {
                template_id: 156,
                symbol,
                exchange,
                update_type: Some(7),
                bid_price: vec![5500.],
                bid_size_64: vec![q],
                ..Default::default()
            }),
            start + dt,
        )?;
    }
    Ok(())
}

// The web demo can only export this generated fixture. Never take a tape path
// or serialize a complete market response (timestamps, identifiers or raw data).
pub fn demo_frames() -> Result<()> {
    use crate::tape::{self, Reader, Recorder};
    use serde_json::json;
    let dir = tempfile::tempdir().map_err(|_| "無法產生範例")?;
    let path = dir.path().join("demo.cmelog");
    let mut f = Feed(Default::default(), Some(Recorder::new(&path, "H7", 40)?));
    populate(&mut f)?;
    pulse(&mut f)?;
    f.1.take().unwrap().finish()?;
    let mut reader = Reader::open(&path)?;
    let mut feed = Feed::default();
    let mut steps = Vec::new();
    let mut previous = [json!(null), json!(null)];
    let mut origin = None;
    while let Some(record) = reader.next()? {
        let kind = match record.kind {
            tape::OPEN => "開啟訂單簿",
            tape::TIMER => "檢查訂閱",
            tape::DATA => match unpack(&record.raw)?.0 {
                101 => "行情訂閱",
                116 => "逐單快照",
                118 => "逐單訂閱",
                150 => "成交",
                156 => "價位深度",
                160 => "逐單更新",
                _ => return Err(INVALID),
            },
            _ => return Err(INVALID),
        };
        record.apply(&mut feed, &reader.month, reader.limit)?;
        let ms = ((record.at - *origin.get_or_insert(record.at)) * 1000.).round() as i64;
        let mut step = json!({"ms":ms, "kind":kind});
        for (index, name) in ["ESH7", "NQH7"].iter().enumerate() {
            let v = feed.0[*name].view(0);
            let state = json!({"rows":v["rows"],"trades":v["cursor"]});
            if state != previous[index] {
                step[*name] = state.clone();
                previous[index] = state;
            }
        }
        steps.push(step);
    }
    println!("{}", json!(steps));
    Ok(())
}
