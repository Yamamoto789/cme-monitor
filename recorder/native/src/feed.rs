//! Binance public spot feed for BTCUSDT/ETHUSDT. No keys, no persistence.
use std::cmp::Ordering;
use std::collections::BTreeMap;
use std::future::{pending, Future};
use std::pin::Pin;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::{Number, Value};
use tokio::sync::watch;
use tokio::time::{sleep, sleep_until, Instant};

pub const SYMBOLS: [&str; 2] = ["BTCUSDT", "ETHUSDT"];
const SYNC_TIMEOUT: Duration = Duration::from_secs(12);
const DEPTH_TIMEOUT: Duration = Duration::from_secs(5);
const FRAME_EVERY: Duration = Duration::from_secs(1);
const REFRESH_MIN: Duration = Duration::from_secs(30);
const EDGE_FRACTION: f64 = 0.1;
const MAX_PENDING: usize = 2000;
const MAX_LEVELS: usize = 100_000;
const MAX_CLOCK_SKEW_MS: u64 = 15_000;
const REST_TRIES: u32 = 3;

/// A recoverable session failure with a short, user-safe message.
#[derive(Debug, PartialEq)]
pub struct FeedError {
    pub message: String,
    pub retry_after: u64,
}

impl FeedError {
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            retry_after: 0,
        }
    }

    /// Library error text may include proxy URLs, so it is never forwarded.
    pub fn lost() -> Self {
        Self::new("連線中斷")
    }
}

type Result<T> = std::result::Result<T, FeedError>;
pub type Fetch = Pin<Box<dyn Future<Output = Result<Value>> + Send>>;

pub trait Socket: Send {
    /// Next event payload. Dropping the future must not lose a message.
    fn recv(&mut self) -> impl Future<Output = Result<Value>> + Send;
    fn close(self) -> impl Future<Output = ()> + Send;
}

pub trait Transport: Clone + Send + Sync + 'static {
    type Socket: Socket;
    fn connect(&self, symbol: &'static str) -> impl Future<Output = Result<Self::Socket>> + Send;
    fn fetch(&self, path: String) -> Fetch;
}

#[derive(Clone)]
pub struct Stop(watch::Receiver<bool>);

impl Stop {
    pub fn channel() -> (watch::Sender<bool>, Self) {
        let (sender, receiver) = watch::channel(false);
        (sender, Self(receiver))
    }

    pub fn is_set(&self) -> bool {
        *self.0.borrow()
    }

    /// A dropped sender counts as a stop.
    pub async fn wait(&mut self) {
        let _ = self.0.wait_for(|stop| *stop).await;
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    Status {
        state: &'static str,
        message: String,
    },
    Trade(Trade),
    Frame(Frame),
}

/// `signed` is in units of 1e-8. Aggressive sells are negative.
#[derive(Debug, Clone, PartialEq)]
pub struct Trade {
    pub ms: i64,
    pub id: i64,
    pub exact: f64,
    pub signed: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Frame {
    pub ms: i64,
    pub bid: f64,
    pub ask: f64,
    pub low: Number,
    pub high: Number,
    pub levels: Vec<(String, i64)>,
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

fn int(row: &Value, key: &str) -> Option<i64> {
    row.get(key)?.as_i64().filter(|n| *n >= 0)
}

fn float(value: Option<&Value>) -> Result<f64> {
    match value {
        Some(Value::String(text)) => text.trim().parse().ok(),
        Some(value) => value.as_f64(),
        None => None,
    }
    .ok_or_else(FeedError::lost)
}

/// Half-to-even, so quantities match the archives written before the Rust port.
fn quantity(amount: f64) -> Option<i64> {
    let qty = (amount * 1e8).round_ties_even();
    (qty.is_finite() && qty.abs() < i64::MAX as f64).then_some(qty as i64)
}

fn trade_row(row: &Value, [ms, id, price, size, maker]: [&str; 5]) -> Result<Trade> {
    let invalid = || FeedError::new("逐筆欄位無效");
    let exact = float(row.get(price))?;
    let qty = quantity(float(row.get(size))?)
        .filter(|qty| *qty > 0)
        .ok_or_else(invalid)?;
    if !exact.is_finite() || exact <= 0.0 {
        return Err(invalid());
    }
    let maker = row
        .get(maker)
        .and_then(Value::as_bool)
        .ok_or_else(invalid)?;
    Ok(Trade {
        ms: int(row, ms).ok_or_else(invalid)?,
        id: int(row, id).ok_or_else(invalid)?,
        exact,
        signed: if maker { -qty } else { qty },
    })
}

#[derive(Debug, Clone, Copy)]
struct Price(f64);

impl Ord for Price {
    fn cmp(&self, other: &Self) -> Ordering {
        self.0.total_cmp(&other.0)
    }
}

impl PartialOrd for Price {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl PartialEq for Price {
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other).is_eq()
    }
}

impl Eq for Price {}

type Side = BTreeMap<Price, i64>;

struct Book {
    seq: i64,
    low: f64,
    high: f64,
    bids: Side,
    asks: Side,
    bid: f64,
    ask: f64,
    bid_room: f64,
    ask_room: f64,
}

impl Book {
    fn new(snapshot: &Value) -> Result<Self> {
        let invalid = || FeedError::new("快照無效");
        let rows = |key| {
            snapshot
                .get(key)
                .and_then(Value::as_array)
                .filter(|rows| !rows.is_empty())
                .ok_or_else(invalid)
        };
        let seq = int(snapshot, "lastUpdateId").ok_or_else(invalid)?;
        let (bids, asks) = (rows("bids")?, rows("asks")?);
        let mut book = Self {
            seq,
            low: float(bids[bids.len() - 1].get(0))?,
            high: float(asks[asks.len() - 1].get(0))?,
            bids: Side::new(),
            asks: Side::new(),
            bid: 0.0,
            ask: 0.0,
            bid_room: 0.0,
            ask_room: 0.0,
        };
        book.update(bids, asks)?;
        book.bid_room = book.bid - book.low;
        book.ask_room = book.high - book.ask;
        Ok(book)
    }

    /// Apply one depth event. Returns false if the snapshot already covers it.
    fn diff(&mut self, event: &Value) -> Result<bool> {
        let (first, last) = match (int(event, "U"), int(event, "u")) {
            (Some(first), Some(last)) if first <= last => (first, last),
            _ => return Err(FeedError::new("深度序號無效")),
        };
        if last <= self.seq {
            return Ok(false);
        }
        if first > self.seq + 1 {
            return Err(FeedError::new("深度序號中斷"));
        }
        let rows = |key| {
            event
                .get(key)
                .and_then(Value::as_array)
                .ok_or_else(FeedError::lost)
        };
        self.update(rows("b")?, rows("a")?)?;
        self.seq = last;
        Ok(true)
    }

    fn update(&mut self, bids: &[Value], asks: &[Value]) -> Result<()> {
        for (side, rows) in [(&mut self.bids, bids), (&mut self.asks, asks)] {
            for row in rows {
                let (price, amount) = (float(row.get(0))?, float(row.get(1))?);
                if !price.is_finite() || !amount.is_finite() || amount < 0.0 {
                    return Err(FeedError::new("無效的掛量"));
                }
                if !(self.low..=self.high).contains(&price) {
                    continue;
                }
                match quantity(amount).ok_or_else(|| FeedError::new("無效的掛量"))? {
                    0 => side.remove(&Price(price)),
                    qty => side.insert(Price(price), qty),
                };
            }
        }
        let (Some((bid, _)), Some((ask, _))) =
            (self.bids.last_key_value(), self.asks.first_key_value())
        else {
            return Err(FeedError::new("超出快照範圍"));
        };
        (self.bid, self.ask) = (bid.0, ask.0);
        if self.bid >= self.ask {
            return Err(FeedError::new("報價交叉"));
        }
        if self.bids.len() + self.asks.len() > MAX_LEVELS {
            return Err(FeedError::new("深度檔位過多"));
        }
        Ok(())
    }

    fn near_edge(&self) -> bool {
        self.bid - self.low < self.bid_room * EDGE_FRACTION
            || self.high - self.ask < self.ask_room * EDGE_FRACTION
    }

    /// Group into 1 USDT rows around the best bid, limited to the snapshot's range.
    fn frame(&self, ms: i64) -> Frame {
        let mid = self.bid.floor() as i64;
        let (floor, ceiling) = (mid - 40, mid + 41);
        let low = self.low.max(floor as f64);
        let high = self.high.min(ceiling as f64);
        let mut levels: Vec<(String, i64)> = Vec::new();
        let mut group = |side: char, row: i64, qty: i64| {
            if low <= row as f64 && (row + 1) as f64 <= high {
                let key = format!("{side}{row}");
                match levels.last_mut() {
                    Some((last, total)) if *last == key => *total += qty,
                    _ => levels.push((key, qty)),
                }
            }
        };
        for (price, qty) in self.bids.range(Price(low)..).rev() {
            group('B', price.0.floor() as i64, *qty);
        }
        for (price, qty) in self.asks.range(..Price(high)) {
            group('A', price.0.floor() as i64, *qty);
        }
        let bound = |edge: f64, used: f64, whole: i64| {
            Number::from_f64(edge)
                .filter(|_| edge == used)
                .unwrap_or_else(|| whole.into())
        };
        Frame {
            ms,
            bid: self.bid,
            ask: self.ask,
            low: bound(self.low, low, floor),
            high: bound(self.high, high, ceiling),
            levels,
        }
    }
}

/// The newest trade with nothing missing before it, apart from gaps already reported.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Mark {
    pub id: i64,
    pub ms: i64,
}

/// Carried across reconnects.
#[derive(Default)]
struct Memory {
    attempts: u32,
    last: Option<Mark>,
    /// The latest trade gap stays in the status after later reconnects.
    gap: Option<String>,
}

fn utc(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms).map_or_else(
        || ms.to_string(),
        |at| at.format("%m-%d %H:%M:%S").to_string(),
    )
}

struct Session<'a, E> {
    symbol: &'static str,
    emit: &'a E,
    memory: &'a mut Memory,
    trade_id: Option<i64>,
    /// Newest trade of this session. It becomes the mark once the backfill has connected.
    newest: Option<Mark>,
    first_ws_id: Option<i64>,
    rest_last_id: Option<i64>,
    book: Option<Book>,
    pending: Vec<Value>,
    applied: u32,
    backfilled: bool,
    announced: bool,
    depth_seen: Instant,
    synced_at: Instant,
    last_frame: Instant,
}

impl<'a, E: Fn(Event) + Sync> Session<'a, E> {
    fn new(symbol: &'static str, emit: &'a E, memory: &'a mut Memory) -> Self {
        let now = Instant::now();
        Self {
            symbol,
            emit,
            memory,
            trade_id: None,
            newest: None,
            first_ws_id: None,
            rest_last_id: None,
            book: None,
            pending: Vec::new(),
            applied: 0,
            backfilled: false,
            announced: false,
            depth_seen: now,
            synced_at: now,
            last_frame: now,
        }
    }

    /// The socket is subscribed before either REST request, so the two overlap.
    async fn run<T: Transport>(&mut self, transport: &T, socket: &mut T::Socket) -> Result<()> {
        let trades_path = format!("trades?symbol={}&limit=1000", self.symbol);
        let depth_path = format!("depth?symbol={}&limit=1000", self.symbol);
        let started = Instant::now();
        let mut trades = Some(transport.fetch(trades_path.clone()));
        let mut depth: Option<Fetch> = None;
        let (mut trades_tries, mut depth_tries) = (1, 1);
        loop {
            let deadline = match self.book {
                Some(_) => self.depth_seen + DEPTH_TIMEOUT,
                None => started + SYNC_TIMEOUT,
            };
            tokio::select! {
                biased;
                _ = sleep_until(deadline) => return Err(FeedError::new("行情過期")),
                rows = ready(&mut trades) => {
                    trades = None;
                    if !self.backfill(&rows?)? {
                        if trades_tries == REST_TRIES {
                            return Err(FeedError::new("近期回補未銜接"));
                        }
                        trades = Some(retry(transport, &trades_path, trades_tries));
                        trades_tries += 1;
                    }
                }
                snapshot = ready(&mut depth) => {
                    depth = None;
                    if !self.sync(&snapshot?)? {
                        if depth_tries == REST_TRIES {
                            return Err(FeedError::new("快照過舊"));
                        }
                        depth = Some(retry(transport, &depth_path, depth_tries));
                        depth_tries += 1;
                    }
                }
                event = socket.recv() => {
                    self.receive(event?, now_ms())?;
                    if self.book.is_none() && !self.pending.is_empty() && depth.is_none() {
                        depth = Some(transport.fetch(depth_path.clone()));
                    }
                }
            }
        }
    }

    /// Returns false if a stale answer left a hole just before the first socket trade.
    fn backfill(&mut self, rows: &Value) -> Result<bool> {
        let trades = rows
            .as_array()
            .ok_or_else(FeedError::lost)?
            .iter()
            .map(|row| trade_row(row, ["time", "id", "price", "qty", "isBuyerMaker"]))
            .collect::<Result<Vec<_>>>()?;
        let mark = |trade: &Trade| Mark {
            id: trade.id,
            ms: trade.ms,
        };
        let (first, last) = (trades.first().map(mark), trades.last().map(mark));
        if let (Some(seen), Some(first)) = (self.memory.last, first) {
            if first.id > seen.id + 1 {
                self.memory.gap = Some(format!(
                    "中斷期間成交有缺口 · 缺 {} 筆 · {} – {} UTC · 該段深度不可恢復",
                    first.id - seen.id - 1,
                    utc(seen.ms),
                    utc(first.ms)
                ));
            }
        }
        // REST rows are contiguous, so a repeated request continues from here.
        if last.is_some_and(|last| self.memory.last.is_none_or(|seen| last.id > seen.id)) {
            self.memory.last = last;
        }
        let last = last.map(|last| last.id);
        for trade in trades {
            self.trade(trade);
        }
        if self
            .first_ws_id
            .is_some_and(|id| last.is_none_or(|last| last < id - 1))
        {
            return Ok(false);
        }
        self.rest_last_id = last;
        self.backfilled = true;
        self.advance();
        self.announce();
        Ok(true)
    }

    /// Returns false if the snapshot predates the buffered depth events.
    fn sync(&mut self, snapshot: &Value) -> Result<bool> {
        let first = self
            .pending
            .first()
            .and_then(|event| int(event, "U"))
            .ok_or_else(FeedError::lost)?;
        if int(snapshot, "lastUpdateId").is_none_or(|seq| seq < first - 1) {
            return Ok(false);
        }
        let mut book = Book::new(snapshot)?;
        for event in std::mem::take(&mut self.pending) {
            book.diff(&event)?;
        }
        let now = Instant::now();
        (self.depth_seen, self.synced_at, self.last_frame) = (now, now, now);
        (self.emit)(Event::Frame(book.frame(now_ms())));
        self.book = Some(book);
        self.announce();
        Ok(true)
    }

    fn receive(&mut self, event: Value, ms: i64) -> Result<()> {
        let text = |key| event.get(key).and_then(Value::as_str);
        let at = event
            .get("E")
            .and_then(Value::as_i64)
            .ok_or_else(FeedError::lost)?;
        if text("s") != Some(self.symbol) || ms.abs_diff(at) > MAX_CLOCK_SKEW_MS {
            return Err(FeedError::new("商品或事件時間異常"));
        }
        match text("e") {
            Some("trade") => self.socket_trade(&event),
            Some("depthUpdate") => self.socket_depth(event, ms),
            _ => Ok(()),
        }
    }

    fn socket_depth(&mut self, event: Value, ms: i64) -> Result<()> {
        self.depth_seen = Instant::now();
        let Some(book) = &mut self.book else {
            self.pending.push(event);
            if self.pending.len() > MAX_PENDING {
                return Err(FeedError::new("深度緩衝過多"));
            }
            return Ok(());
        };
        if book.diff(&event)? {
            self.applied += 1;
            if self.applied >= 100 {
                self.memory.attempts = 0;
            }
        }
        if self.depth_seen - self.last_frame >= FRAME_EVERY {
            self.last_frame = self.depth_seen;
            (self.emit)(Event::Frame(book.frame(ms)));
        }
        if self.depth_seen - self.synced_at >= REFRESH_MIN && book.near_edge() {
            return Err(FeedError::new("更新快照範圍"));
        }
        Ok(())
    }

    fn socket_trade(&mut self, event: &Value) -> Result<()> {
        let trade = trade_row(event, ["T", "t", "p", "q", "m"])?;
        match self.trade_id {
            Some(seen) if trade.id <= seen => return Ok(()),
            Some(seen) if trade.id != seen + 1 => return Err(FeedError::new("成交序號中斷")),
            Some(_) => {}
            None => {
                self.first_ws_id = Some(trade.id);
                if self.rest_last_id.is_some_and(|last| trade.id > last + 1) {
                    return Err(FeedError::new("近期回補未銜接"));
                }
            }
        }
        self.trade_id = Some(trade.id);
        self.trade(trade);
        Ok(())
    }

    fn trade(&mut self, trade: Trade) {
        if self.newest.is_none_or(|seen| trade.id > seen.id) {
            self.newest = Some(Mark {
                id: trade.id,
                ms: trade.ms,
            });
        }
        self.advance();
        (self.emit)(Event::Trade(trade));
    }

    /// Socket trades alone do not prove that the outage before them was filled.
    fn advance(&mut self) {
        if self.backfilled {
            if let Some(newest) = self.newest {
                if self.memory.last.is_none_or(|seen| newest.id > seen.id) {
                    self.memory.last = Some(newest);
                }
            }
        }
    }

    fn announce(&mut self) {
        if self.book.is_none() || !self.backfilled || self.announced {
            return;
        }
        self.announced = true;
        let message = match &self.memory.gap {
            Some(gap) => format!("接收中 · {gap}"),
            None => "接收中".into(),
        };
        (self.emit)(Event::Status {
            state: "live",
            message,
        });
    }
}

async fn ready(fetch: &mut Option<Fetch>) -> Result<Value> {
    match fetch {
        Some(fetch) => fetch.await,
        None => pending().await,
    }
}

fn retry<T: Transport>(transport: &T, path: &str, tries: u32) -> Fetch {
    let (transport, path) = (transport.clone(), path.to_owned());
    Box::pin(async move {
        sleep(Duration::from_millis(500) * tries).await;
        transport.fetch(path).await
    })
}

/// Stream one symbol into `emit` until stop is set. Feed failures are retried.
/// `last` is the newest stored trade, so an outage across a restart is reported too.
pub async fn stream<T, E>(
    symbol: &'static str,
    transport: T,
    emit: E,
    mut stop: Stop,
    last: Option<Mark>,
) where
    T: Transport,
    E: Fn(Event) + Send + Sync,
{
    let mut memory = Memory {
        last,
        ..Memory::default()
    };
    while !stop.is_set() {
        emit(Event::Status {
            state: "connecting",
            message: "同步中".into(),
        });
        let connected = tokio::select! {
            socket = transport.connect(symbol) => socket,
            _ = stop.wait() => return,
        };
        let outcome = match connected {
            Ok(mut socket) => {
                let outcome = tokio::select! {
                    outcome = async {
                        Session::new(symbol, &emit, &mut memory).run(&transport, &mut socket).await
                    } => outcome,
                    _ = stop.wait() => Ok(()),
                };
                socket.close().await;
                outcome
            }
            Err(error) => Err(error),
        };
        if stop.is_set() {
            return;
        }
        let error = outcome.err().unwrap_or_else(FeedError::lost);
        memory.attempts += 1;
        let backoff = (1.5 * f64::from(memory.attempts))
            .min(30.0)
            .max(error.retry_after as f64);
        emit(Event::Status {
            state: "retrying",
            message: format!("{} · 將重新同步", error.message),
        });
        tokio::select! {
            _ = sleep(Duration::from_secs_f64(backoff)) => {}
            _ = stop.wait() => {}
        }
    }
}

#[cfg(test)]
#[path = "feed_tests.rs"]
mod tests;
