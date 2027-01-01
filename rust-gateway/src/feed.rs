//! RProtocol ticker plant adapter. No trading messages or browser-visible order identifiers.
use crate::{pb::*, Result, INVALID};
use cme_book::book::{Book, Update};
use prost::Message;
use serde_json::{json, Value};
use std::collections::BTreeMap;

pub type Packets = Vec<Vec<u8>>;
pub fn encode(m: impl Message) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(m.encoded_len() + 4);
    bytes.extend_from_slice(&(m.encoded_len() as u32).to_be_bytes());
    bytes.extend(m.encode_to_vec());
    bytes
}
pub fn unpack(raw: &[u8]) -> Result<(i32, &[u8])> {
    if raw.len() <= 4
        || raw.len() > 4 * 1024 * 1024
        || raw[..4] != (raw.len() as u32 - 4).to_be_bytes()
    {
        return Err(INVALID);
    }
    let payload = &raw[4..];
    let kind = Base::decode(payload).map_err(|_| INVALID)?.template_id;
    if kind == 0 {
        return Err(INVALID);
    }
    if matches!(kind, 13 | 75 | 77) {
        return Err("伺服器已拒絕或結束連線");
    }
    Ok((kind, payload))
}
pub fn price(x: f64) -> i64 {
    if x > 0. && x < 1e7 && (x * 4.).fract() == 0. {
        (x * 4.) as i64
    } else {
        0
    }
}
fn side(code: i32) -> Option<char> {
    match code {
        1 => Some('B'),
        2 => Some('A'),
        _ => None,
    }
}
pub fn qty(wide: Option<u64>, old: Option<i32>) -> Result<i64> {
    match wide {
        Some(n) => i64::try_from(n).map_err(|_| INVALID),
        None => Ok(i64::from(old.unwrap_or_default())),
    }
}
pub fn sizes(wide: Vec<u64>, old: Vec<i32>) -> Result<Vec<i64>> {
    if wide.is_empty() {
        return Ok(old.into_iter().map(i64::from).collect());
    }
    wide.into_iter()
        .map(|q| i64::try_from(q).map_err(|_| INVALID))
        .collect()
}
pub fn subscribe(symbol: &str, tag: &str) -> Vec<u8> {
    encode(RequestMarketDataUpdate {
        template_id: 100,
        user_msg: vec![tag.into()],
        symbol: Some(symbol.into()),
        exchange: Some("CME".into()),
        request: Some(1),
        update_bits: Some(7),
    })
}
pub fn level(out: &mut Packets, symbol: &str, p: i64, tag: Option<String>) {
    let add = tag.is_some();
    let user_msg = vec![tag.unwrap_or_else(|| "off".into())];
    let depth_price = Some(p as f64 / 4.);
    out.push(encode(RequestDepthByOrderUpdates {
        template_id: 117,
        request: Some(if add { 1 } else { 2 }),
        user_msg: user_msg.clone(),
        depth_price,
        symbol: Some(symbol.into()),
        exchange: Some("CME".into()),
    }));
    if add {
        out.push(encode(RequestDepthByOrderSnapshot {
            template_id: 115,
            user_msg,
            depth_price,
            symbol: Some(symbol.into()),
            exchange: Some("CME".into()),
        }));
    }
}
pub(crate) const SETTLING: &str = "買賣簿同步中";
pub struct Market {
    pub(crate) book: Book,
    // Indexed in lockstep with ATAS trades. Old indicators have no sidecar.
    pub(crate) clocks: std::collections::VecDeque<[i64; 2]>,
    pub(crate) mbo: Option<Box<crate::mbo::Tracker>>,
    symbol: String,
    pub(crate) status: &'static str,
    pub(crate) seen: f64,
    // Capture time of the same-chart depth used for the public ladder (CME3).
    pub(crate) chart_ms: Option<i64>,
    // MBO source time and the independent DOM callback. Capture time alone can be fresh
    // while the platform is draining an old queue.
    pub(crate) chart_sources: Option<[i64; 2]>,
}
impl Market {
    pub(crate) fn new(symbol: String, limit: usize) -> Self {
        Self {
            book: Book::new(symbol.clone(), limit),
            clocks: Default::default(),
            mbo: None,
            symbol,
            status: "訂閱中",
            seen: 0.,
            chart_ms: None,
            chart_sources: None,
        }
    }
    pub fn pending(&self) -> usize {
        self.book.pending_updates()
    }

    pub fn deferred_view(&self, cursor: u64) -> impl FnOnce() -> Value + 'static {
        let (symbol, status, seen) = (self.symbol.clone(), self.status, self.seen);
        let chart_ms = self.chart_ms;
        let chart_sources = self.chart_sources;
        let totals = self.book.totals();
        let evicted = self.book.evicted();
        let mut v = self.book.view(cursor);
        let clocks = self
            .clocks
            .iter()
            .rev()
            .take(v.ticks.len())
            .rev()
            .copied()
            .collect::<Vec<_>>();
        let mbo = self.mbo.as_ref().map(|x| x.view(status == SETTLING));
        if status == SETTLING {
            v.rows.clear();
            v.bbo.clear();
            v.image = false;
            v.signals.clear();
            v.events.clear();
        }
        move || {
            let mut d = json!({"evicted":evicted,"totals":totals,"symbol":symbol,"status":status,"seen":seen,"rows":v.rows,"ticks":v.ticks,
        "cursor":v.cursor,"gaps":v.gaps,"image":v.image,"bbo":v.bbo,"pairs":v.pairs,"events":v.events,"signals":v.signals});
            if let Some(ms) = chart_ms {
                d["chartMs"] = json!(ms);
                if let Some([order, depth]) = chart_sources {
                    d["orderMs"] = json!(order);
                    d["depthMs"] = json!(depth);
                }
            }
            if let Some(mbo) = mbo {
                d["mbo"] = mbo;
                if !clocks.is_empty()
                    && clocks.len() == v.ticks.len()
                    && clocks.iter().any(|c| c[1] != 0)
                {
                    d["clocks"] = json!(clocks);
                }
            }
            d
        }
    }
    pub fn view(&self, cursor: u64) -> Value {
        self.deferred_view(cursor)()
    }
    fn drain(&mut self, out: &mut Packets) {
        for (p, t) in self.book.requests() {
            level(out, &self.symbol, p, t)
        }
    }
    fn snapshot(&mut self, m: ResponseDepthByOrderSnapshot, now: f64) -> Result<()> {
        let Some(tag) = m.user_msg.first() else {
            return Ok(());
        };
        let n = m.exchange_order_id.len();
        let qs = sizes(m.depth_size_64, m.depth_size)?;
        let pri = m.depth_order_priority;
        let s = side(m.depth_side.unwrap_or_default());
        if [&m.rp_code, &m.rq_handler_rp_code]
            .iter()
            .any(|v| v.first().is_some_and(|c| c != "0"))
            || n > 0
                && (s.is_none()
                    || qs.len() != n
                    || (!pri.is_empty() && pri.len() != n)
                    || m.symbol.as_deref() != Some(self.symbol.as_str())
                    || m.exchange.as_deref() != Some("CME"))
        {
            self.book.ack(tag, false, now);
            return Ok(());
        }
        let p = price(m.depth_price.unwrap_or_default());
        let rows = m
            .exchange_order_id
            .into_iter()
            .zip(qs)
            .enumerate()
            .map(|(i, (id, q))| (p, s.unwrap_or('N'), id, q, pri.get(i).copied()))
            .collect();
        self.book.snapshot(
            tag,
            m.sequence_number.unwrap_or_default(),
            !m.rp_code.is_empty(),
            rows,
            now,
        );
        Ok(())
    }
    fn depth(&mut self, m: OrderBook, now: f64) -> Result<()> {
        let mut updates = Vec::with_capacity(m.bid_price.len() + m.ask_price.len());
        let kind = m.update_type.ok_or(INVALID)?;
        for (s, prices, qs) in [
            ('B', m.bid_price, sizes(m.bid_size_64, m.bid_size)?),
            ('A', m.ask_price, sizes(m.ask_size_64, m.ask_size)?),
        ] {
            if prices.len() != qs.len() {
                self.book.mbp(kind, None, now);
                return Ok(());
            }
            updates.extend(prices.into_iter().zip(qs).map(|(px, q)| (price(px), s, q)));
        }
        self.book.mbp(kind, Some(updates), now);
        Ok(())
    }
    fn update(&mut self, m: DepthByOrder, now: f64) -> Result<()> {
        let n = m.exchange_order_id.len();
        if n == 0 || n != m.update_type.len() || n != m.depth_price.len() {
            self.book.invalidate_all(now);
            return Ok(());
        }
        let qs = sizes(m.depth_size_64, m.depth_size)?;
        for (i, id) in m.exchange_order_id.into_iter().enumerate() {
            let prev = m
                .prev_depth_price
                .get(i)
                .filter(|_| m.prev_depth_price_flag.get(i) == Some(&true))
                .map(|&p| price(p));
            let u = Update {
                seq: m.sequence_number.unwrap_or_default(),
                action: m.update_type[i],
                id,
                side: if m.transaction_type.len() == n {
                    side(m.transaction_type[i])
                } else {
                    None
                },
                size: (qs.len() == n).then(|| qs[i]),
                priority: (m.depth_order_priority.len() == n).then(|| m.depth_order_priority[i]),
            };
            self.book.update(price(m.depth_price[i]), prev, u, now);
        }
        Ok(())
    }
    fn quote(&mut self, m: BestBidOffer) -> Result<()> {
        for (bit, s, p, q) in [
            (1, 'B', m.bid_price(), qty(m.bid_size_64, m.bid_size)?),
            (2, 'A', m.ask_price(), qty(m.ask_size_64, m.ask_size)?),
        ] {
            if m.presence_bits() & bit != 0 {
                self.book.quote(s, if q > 0 { price(p) } else { 0 });
            } else if m.clear_bits() & bit != 0 {
                self.book.quote(s, 0);
            }
        }
        Ok(())
    }
    fn trade(&mut self, m: LastTrade, now: f64) -> Result<()> {
        if !m.is_snapshot()
            && m.presence_bits() & 1 != 0
            && m.ssboe() > 0
            && (0..1_000_000).contains(&m.usecs())
        {
            self.book.trade(
                i64::from(m.ssboe()) * 1000 + i64::from(m.usecs() / 1000),
                price(m.trade_price()),
                qty(m.trade_size_64, m.trade_size)?,
                m.aggressor.and_then(side).unwrap_or('N'),
                m.exchange_order_id(),
                now,
            );
        }
        Ok(())
    }
}

#[derive(Default)]
pub struct Feed(
    pub BTreeMap<String, Market>,
    pub Option<crate::tape::Recorder>,
);
impl Feed {
    pub fn open(&mut self, month: &str, limit: usize) -> Packets {
        if let Some(rec) = &self.1 {
            rec.push(crate::tape::OPEN, crate::now(), &[]);
        }
        self.0.clear();
        ["ES", "NQ"]
            .into_iter()
            .map(|root| {
                let symbol = format!("{root}{month}");
                self.0
                    .insert(symbol.clone(), Market::new(symbol.clone(), limit));
                subscribe(&symbol, &symbol)
            })
            .collect()
    }
    pub fn reconcile(&mut self, now: f64) -> Packets {
        let mut out = vec![];
        if let Some(rec) = &self.1 {
            rec.push(crate::tape::TIMER, now, &[]);
        }
        for m in self.0.values_mut() {
            m.book.reconcile(now);
            m.drain(&mut out);
        }
        out
    }
    pub fn accept(&mut self, raw: &[u8], now: f64) -> Result<Packets> {
        let (kind, data) = unpack(raw)?;
        let mut out = vec![];
        macro_rules! route { ($ty:ident,$method:ident $(,$extra:expr)*)=>{{
            let m=$ty::decode(data).map_err(|_|INVALID)?;
            if m.exchange()=="CME" {
                if let Some(market)=self.0.get_mut(m.symbol()) {
                    market.seen=now;
                    market.$method(m $(,$extra)*)?;
                    market.drain(&mut out);
                }
            }
        }};}
        match kind {
            101 => {
                let m = ResponseMarketDataUpdate::decode(data).map_err(|_| INVALID)?;
                if let Some(market) = m.user_msg.first().and_then(|key| self.0.get_mut(key)) {
                    market.status = if m.rp_code.first().is_some_and(|c| c == "0") {
                        "訂閱成功"
                    } else {
                        "訂閱未通過"
                    };
                }
            }
            116 => {
                let m = ResponseDepthByOrderSnapshot::decode(data).map_err(|_| INVALID)?;
                if let Some(market) = m
                    .user_msg
                    .first()
                    .and_then(|tag| tag.split_once('-'))
                    .and_then(|(symbol, _)| self.0.get_mut(symbol))
                {
                    market.snapshot(m, now)?;
                    market.drain(&mut out);
                }
            }
            118 => {
                let m = ResponseDepthByOrderUpdates::decode(data).map_err(|_| INVALID)?;
                if let (Some(tag), Some(code)) = (m.user_msg.first(), m.rp_code.first()) {
                    if let Some(market) = tag
                        .split_once('-')
                        .and_then(|(symbol, _)| self.0.get_mut(symbol))
                    {
                        market.book.ack(tag, code == "0", now);
                        market.drain(&mut out);
                    }
                }
            }
            150 => route!(LastTrade, trade, now),
            151 => route!(BestBidOffer, quote),
            156 => route!(OrderBook, depth, now),
            160 => route!(DepthByOrder, update, now),
            _ => {}
        }
        if let Some(rec) = &self.1 {
            if crate::tape::market(kind) {
                rec.push(crate::tape::DATA, now, raw)
            }
        }
        Ok(out)
    }
}
