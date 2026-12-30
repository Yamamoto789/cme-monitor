//! One acknowledged snapshot per client in flight. Changes while blocked are
//! coalesced by price. Trades resume from the last cursor, not the last repaint.
use super::*;
use crate::tape;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use serde_json::Value;
use std::collections::{BTreeMap, VecDeque};

#[derive(Default)]
pub(super) struct Stats {
    pub rev: u64,
    pub atas_acks: u64,
    pub received: u64,
    samples: VecDeque<u64>,
    waits: VecDeque<u64>,
    arrivals: VecDeque<Instant>,
    cpu: Option<f64>,
    peak_rss: u64,
    pub rss: Option<u64>,
}
impl Stats {
    pub fn observe(&mut self, start: Instant) {
        self.timed(start, start);
    }
    pub fn timed(&mut self, received: Instant, start: Instant) {
        self.received += 1;
        self.rev += 1;
        if self.samples.len() >= 2048 {
            self.samples.pop_front();
            self.waits.pop_front();
            self.arrivals.pop_front();
        }
        self.arrivals.push_back(received);
        self.waits
            .push_back(start.duration_since(received).as_micros() as u64);
        self.samples.push_back(start.elapsed().as_micros() as u64);
    }
    pub fn reset_window(&mut self) {
        self.samples.clear();
        self.waits.clear();
        self.arrivals.clear();
    }
}
fn quantiles(mut times: Vec<u64>) -> Option<[u64; 3]> {
    if times.is_empty() {
        return None;
    }
    times.sort_unstable();
    Some([50, 95, 99].map(|p| times[(times.len() * p).div_ceil(100) - 1]))
}
pub(super) async fn memory(a: Shared) {
    loop {
        let pid = std::process::id();
        let rss = tokio::task::spawn_blocking(move || {
            let out = Command::new("/bin/ps")
                .args(["-o", "rss=,pcpu=", "-p", &pid.to_string()])
                .output()
                .ok()?;
            let mut fields = std::str::from_utf8(&out.stdout).ok()?.split_whitespace();
            Some((
                fields.next()?.parse::<u64>().ok()?,
                fields.next().and_then(|x| x.parse::<f64>().ok()),
            ))
        })
        .await
        .ok()
        .flatten();
        {
            let mut s = a.session.lock().unwrap();
            s.stats.rss = rss.map(|x| x.0);
            s.stats.cpu = rss.and_then(|x| x.1);
            s.stats.peak_rss = s.stats.peak_rss.max(s.stats.rss.unwrap_or(0));
        }
        time::sleep(Duration::from_secs(3)).await;
    }
}

pub(super) struct Player {
    reader: tape::Reader,
    next: Option<tape::Record>,
    pub playing: bool,
    rate: f64,
    at: f64,
    clock: Instant,
    position: u64,
    seeking: bool,
}
impl Player {
    pub fn new(mut reader: tape::Reader) -> Result<Self> {
        let next = reader.next()?;
        Ok(Self {
            at: next.as_ref().map_or(0., |r| r.at),
            reader,
            next,
            playing: true,
            rate: 1.,
            clock: Instant::now(),
            position: 0,
            seeking: false,
        })
    }
    fn advance(&mut self, s: &mut Session, step: bool) -> Result<()> {
        let clock = Instant::now();
        if self.playing {
            self.at += clock.duration_since(self.clock).as_secs_f64() * self.rate;
        }
        self.clock = clock;
        for _ in 0..512 {
            let Some(rec) = self.next.as_ref() else {
                self.playing = false;
                break;
            };
            if !step && rec.at > self.at {
                break;
            }
            if step {
                self.at = rec.at
            }
            if rec.kind == tape::OPEN || rec.kind == tape::CLEAR {
                s.epoch += 1;
            }
            let start = Instant::now();
            rec.apply(&mut s.feed, &self.reader.month, self.reader.limit)?;
            if rec.kind == tape::DATA {
                s.stats.observe(start)
            } else {
                s.stats.rev += 1;
            }
            self.position += 1;
            self.next = self.reader.next()?;
            if self.next.is_none() {
                self.playing = false;
            }
            if step {
                break;
            }
        }
        Ok(())
    }
    fn command(&mut self, s: &mut Session, op: &str) -> Result<()> {
        match op {
            "restart" => {
                self.reader.reset()?;
                self.next = self.reader.next()?;
                self.position = 0;
                self.at = self.next.as_ref().ok_or(crate::INVALID)?.at;
                s.clear("離線回放");
                self.playing = false;
            }
            "play" => self.playing = self.next.is_some(),
            "pause" => self.playing = false,
            "step" => {
                self.playing = false;
                self.advance(s, true)?;
            }
            "slow" => self.rate = 0.25,
            "normal" => self.rate = 1.,
            "fast" => self.rate = 4.,
            _ => return Err(crate::INVALID),
        }
        self.clock = Instant::now();
        s.stats.rev += 1;
        Ok(())
    }
}
pub(super) async fn playback(a: Shared, reader: tape::Reader) {
    let mut started = a.started.subscribe();
    let mut stop = a.stop.subscribe();
    tokio::select! {_=started.wait_for(|v|*v)=>{},_=stop.wait_for(|v|*v)=>return}
    let Ok(p) = Player::new(reader) else {
        let mut s = a.session.lock().unwrap();
        s.error = true;
        s.clear("讀檔失敗");
        return;
    };
    {
        let mut s = a.session.lock().unwrap();
        s.player = Some(p);
        s.status = "離線回放";
    }
    let mut beat = time::interval(Duration::from_millis(5));
    beat.set_missed_tick_behavior(time::MissedTickBehavior::Skip);
    loop {
        tokio::select! {_=beat.tick()=>{},_=stop.wait_for(|v|*v)=>break}
        let mut s = a.session.lock().unwrap();
        let mut p = s.player.take().unwrap();
        if p.playing && p.advance(&mut s, false).is_err() {
            s.error = true;
            s.clear("回放資料錯誤");
            break;
        }
        s.player = Some(p);
    }
}
pub(super) async fn control(
    State(a): State<Shared>,
    Path(op): Path<String>,
    h: HeaderMap,
) -> StatusCode {
    if !a.allowed(&h, true, true) {
        return StatusCode::FORBIDDEN;
    }
    if let Some(ms) = op.strip_prefix("seek-") {
        let Ok(ms) = ms.parse::<u64>() else {
            return StatusCode::BAD_REQUEST;
        };
        let offset = ms as f64 / 1000.;
        let job = {
            let mut s = a.session.lock().unwrap();
            let Some(p) = s.player.as_mut() else {
                return StatusCode::CONFLICT;
            };
            if p.seeking {
                return StatusCode::CONFLICT;
            }
            if offset > p.reader.duration() {
                return StatusCode::BAD_REQUEST;
            }
            p.playing = false;
            p.seeking = true;
            let jump = p.reader.jump(offset);
            s.status = "正在定位回放";
            s.stats.rev += 1;
            jump
        };
        tokio::spawn(async move {
            let found = tokio::task::spawn_blocking(move || {
                let mut found = job()?;
                let pos = found.reader.index;
                let next = found.reader.next()?;
                Ok::<_, &'static str>((found, pos, next))
            })
            .await;
            let mut s = a.session.lock().unwrap();
            let Some(p) = s.player.as_mut() else { return };
            p.seeking = false;
            match found {
                Ok(Ok((found, pos, next))) => {
                    p.position = pos;
                    p.next = next;
                    p.reader = found.reader;
                    p.at = found.at;
                    p.clock = Instant::now();
                    s.clear("已定位 · 暫停");
                    s.feed = found.feed;
                }
                _ => s.status = "定位失敗，保留原位置",
            }
            s.stats.rev += 1;
        });
        return StatusCode::ACCEPTED;
    }
    let mut s = a.session.lock().unwrap();
    let Some(mut p) = s.player.take() else {
        return StatusCode::CONFLICT;
    };
    if p.seeking {
        s.player = Some(p);
        return StatusCode::CONFLICT;
    }
    let result = p.command(&mut s, &op);
    if result.is_ok() {
        s.status = "離線回放";
    }
    s.player = Some(p);
    if result.is_ok() {
        StatusCode::OK
    } else {
        StatusCode::BAD_REQUEST
    }
}

pub(super) async fn script(State(a): State<Shared>, h: HeaderMap) -> Response {
    if !a.allowed(&h, false, false) {
        return StatusCode::FORBIDDEN.into_response();
    }
    (
        [(
            axum::http::header::CONTENT_TYPE,
            "text/javascript; charset=utf-8",
        )],
        include_str!("../../../replay/stream-worker.js"),
    )
        .into_response()
}
pub(super) async fn upgrade(
    State(a): State<Shared>,
    Path(root): Path<String>,
    h: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    if !a.allowed(&h, false, true) || !matches!(root.as_str(), "ES" | "NQ") {
        return StatusCode::FORBIDDEN.into_response();
    }
    ws.max_message_size(128)
        .max_frame_size(128)
        .on_upgrade(move |socket| client(a, root, socket))
}

#[derive(Default)]
struct Client {
    seq: u64,
    epoch: u64,
    cursor: u64,
    heat: Option<u64>,
    ack_us: Option<u64>,
    rev: u64,
    received: u64,
    rows: BTreeMap<i64, Value>,
}
impl Client {
    fn encode(&mut self, mut d: Value, epoch: u64) -> Vec<u8> {
        self.seq += 1;
        let full = epoch != self.epoch || self.seq == 1;
        if full {
            self.rows.clear();
        }
        self.epoch = epoch;
        let mut ticks = vec![];
        if let Some(rows) = d.get_mut("rows").and_then(Value::as_array_mut) {
            let mut current = BTreeMap::new();
            for row in std::mem::take(rows) {
                current.insert(row[0].as_i64().unwrap(), row);
            }
            let removed: Vec<_> = self
                .rows
                .keys()
                .filter(|k| !current.contains_key(k))
                .copied()
                .collect();
            *rows = current
                .iter()
                .rev()
                .filter(|(p, row)| self.rows.get(p) != Some(*row))
                .map(|(_, r)| r.clone())
                .collect();
            self.rows = current;
            d["removed"] = json!(removed);
            self.cursor = d["cursor"].as_u64().unwrap();
            ticks = std::mem::take(d["ticks"].as_array_mut().unwrap());
        } else {
            self.cursor = 0;
        }
        d["seq"] = json!(self.seq);
        d["full"] = json!(full);
        d["sent"] = json!(now() * 1000.);
        let meta = serde_json::to_vec(&d).unwrap();
        let mut bytes = Vec::with_capacity(4 + meta.len() + 33 * ticks.len());
        bytes.extend_from_slice(&(meta.len() as u32).to_le_bytes());
        bytes.extend_from_slice(&meta);
        for t in ticks {
            for i in 0..4 {
                bytes.extend_from_slice(&t[i].as_u64().unwrap().to_le_bytes());
            }
            bytes.push(t[4].as_str().unwrap().as_bytes()[0]);
        }
        bytes
    }
    fn packet(&mut self, a: &App, symbol: &str, force: bool) -> Option<Vec<u8>> {
        let mut s = a.session.lock().unwrap();
        if !force && self.seq != 0 && self.rev == s.stats.rev && self.epoch == s.epoch {
            return None;
        }
        let epoch = s.epoch;
        let view = s
            .feed
            .0
            .get(symbol)
            .map(|m| m.deferred_view(if self.epoch == epoch { self.cursor } else { 0 }));
        let mut heat = None;
        if let Some(m) = s.feed.0.get(symbol) {
            if m.status == crate::feed::SETTLING {
                self.heat = None;
            } else {
                if self.epoch == epoch {
                    heat = self.heat.map(|cursor| m.book.peaks_since(cursor));
                }
                self.heat = Some(m.book.heat_cursor());
            }
        } else {
            self.heat = None;
        }
        let pending = s.feed.0.get(symbol).map_or(0, |m| m.pending());
        let player = s.player.as_ref().map(
            |p| json!({"at":p.position,"total":p.reader.total,"playing":p.playing,"rate":p.rate,"seeking":p.seeking,"duration":p.reader.duration(),"note":p.reader.note()}),
        );
        let rec = s.feed.1.as_ref();
        let recording = rec.map_or("off", |r| {
            if r.failed() {
                "error"
            } else if r.capped() {
                "capped"
            } else {
                "on"
            }
        });
        let samples = s.stats.samples.iter().copied().collect();
        let waits = s.stats.waits.iter().copied().collect();
        let batch = if self.seq > 0 && self.epoch == epoch {
            s.stats.received - self.received
        } else {
            0
        };
        let oldest = s
            .stats
            .arrivals
            .get(s.stats.arrivals.len().saturating_sub(batch as usize))
            .map(|t| t.elapsed().as_micros() as u64);
        let mut stats = json!({"cpu":s.stats.cpu,"peakRss":s.stats.peak_rss,
        "receivedAt":oldest.map(|age|now()*1000.-age as f64/1000.),
        "ackUs":self.ack_us.take().filter(|_| self.epoch==epoch),"oldestUs":oldest,"lowerBound":batch>s.stats.arrivals.len() as u64,"rss":s.stats.rss,"received":s.stats.received,
   "batch":batch,"pending":pending,"writeBytes":rec.map_or(0,|r|r.pending()),"record":recording});
        self.received = s.stats.received;
        self.rev = s.stats.rev;
        s.last = Instant::now();
        let mut props = json!({"connection":s.status,"epoch":epoch,"system":a.args.system(),"engine":"Rust",
    "stopped":s.error,"limit":a.args.levels,"player":player});
        drop(s);
        let engine = quantiles(samples);
        stats["p99"] = json!(engine.map(|q| q[2]));
        stats["engineUs"] = json!(engine);
        stats["waitUs"] = json!(quantiles(waits));
        props["stats"] = stats;
        if let Some((lost, peaks)) = heat {
            props["heatLost"] = json!(lost);
            props["peaks"] = json!(peaks);
        }
        let mut d = view
            .map(|encode| encode())
            .unwrap_or_else(|| json!({"symbol":symbol}));
        d.as_object_mut()
            .unwrap()
            .extend(props.as_object().unwrap().clone());
        Some(self.encode(d, epoch))
    }
}
async fn text(socket: &mut WebSocket, seconds: u64) -> Option<String> {
    match time::timeout(Duration::from_secs(seconds), socket.recv())
        .await
        .ok()??
        .ok()?
    {
        Message::Text(t) => Some(t.to_string()),
        _ => None,
    }
}
async fn client(a: Shared, root: String, mut socket: WebSocket) {
    let Some(auth) = text(&mut socket, 4).await else {
        return;
    };
    if !bool::from(auth.as_bytes().ct_eq(a.token.as_bytes())) {
        return;
    }
    a.started.send_replace(true);
    let symbol = format!("{root}{}", a.args.contract);
    let mut stop = a.stop.subscribe();
    let mut state = Client::default();
    let mut beat = time::interval(Duration::from_millis(33));
    beat.set_missed_tick_behavior(time::MissedTickBehavior::Skip);
    let mut last = Instant::now();
    loop {
        tokio::select! {_=beat.tick()=>{},_=stop.wait_for(|v|*v)=>break}
        let Some(frame) = state.packet(&a, &symbol, last.elapsed() >= Duration::from_secs(1))
        else {
            continue;
        };
        last = Instant::now();
        if !matches!(
            time::timeout(
                Duration::from_secs(3),
                socket.send(Message::Binary(frame.into()))
            )
            .await,
            Ok(Ok(()))
        ) {
            break;
        }
        let ack = tokio::select! {v=text(&mut socket,10)=>v,_=stop.wait_for(|v|*v)=>break};
        if ack != Some(state.seq.to_string()) {
            break;
        }
        state.ack_us = Some(last.elapsed().as_micros() as u64);
        if a.args.mode == Mode::Atas {
            a.session.lock().unwrap().stats.atas_acks += 1;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::{
        connect_async,
        tungstenite::{client::IntoClientRequest, Message as Packet},
    };
    fn meta(b: &[u8]) -> (Value, &[u8]) {
        let n = u32::from_le_bytes(b[..4].try_into().unwrap()) as usize;
        (serde_json::from_slice(&b[4..4 + n]).unwrap(), &b[4 + n..])
    }
    #[test]
    fn incremental_depth_ticks_tombstones_and_epoch() {
        let mut client = Client::default();
        let bytes = client.encode(json!({"symbol":"ESH7"}), 1);
        assert!(meta(&bytes).0.get("rows").is_none());
        let view = json!({"rows":[[401,"A",5,null,null],[400,"B",5,null,null]],"ticks":[[1,100,400,1,"B"]],"cursor":1});
        let bytes = client.encode(view.clone(), 2);
        let (d, b) = meta(&bytes);
        assert_eq!(d["full"], true);
        assert_eq!(d["rows"], view["rows"]);
        assert_eq!(b.len(), 33);
        assert_eq!(b[32], b'B');
        let bytes = client.encode(
            json!({"rows":[[401,"A",5,null,null],[399,"B",7,null,null]],"ticks":[],"cursor":1}),
            2,
        );
        let (d, b) = meta(&bytes);
        assert!(b.is_empty());
        assert_eq!(d["full"], false);
        assert_eq!(d["removed"], json!([400]));
        assert_eq!(d["rows"], json!([[399, "B", 7, null, null]]));
        let bytes = client.encode(view.clone(), 3);
        assert_eq!(meta(&bytes).0["rows"], view["rows"]);
    }
    #[tokio::test]
    async fn burst_peaks_reach_wire_even_when_price_diff_is_empty() {
        let args = Args::parse_from(["test", "ui-test", "--contract", "H7"]);
        let (_listener, a) = create(args, String::new()).await.unwrap();
        let mut tested = 0;
        for width in [1, 8, 33, 100, 250] {
            for phase in [0, 20, 40, 60, 80] {
                for cadence in [33, 500] {
                    let mut client = Client::default();
                    let change = |kind, ms, q| {
                        let mut s = a.session.lock().unwrap();
                        if kind == 3 {
                            s.clear("initial");
                            s.feed.open("H7", 0);
                        }
                        let m = s.feed.0.get_mut("ESH7").unwrap();
                        m.book
                            .mbp(kind, Some(vec![(400, 'B', q)]), ms as f64 / 1000.);
                        s.stats.rev += 1;
                    };
                    change(3, 0, 4);
                    client.packet(&a, "ESH7", true).unwrap();
                    change(7, phase, 99);
                    let split = phase / cadence != (phase + width) / cadence;
                    let high = if split {
                        client.packet(&a, "ESH7", true)
                    } else {
                        None
                    };
                    change(7, phase + width, 4);
                    let low = client.packet(&a, "ESH7", true).unwrap();
                    let (message, _) = meta(high.as_deref().unwrap_or(&low));
                    assert_eq!(message["peaks"], json!([[400, "B", 99]]));
                    assert_eq!(message["heatLost"], false);
                    if !split {
                        assert_eq!(message["rows"], json!([]));
                    }
                    assert_eq!(client.rows[&400][2], 4);
                    tested += 1;
                }
            }
        }
        assert_eq!(tested, 50);
    }
    #[test]
    fn bounded_p99() {
        let mut stats = Stats::default();
        assert_eq!(quantiles(vec![]), None);
        assert_eq!(quantiles((1..=100).rev().collect()), Some([50, 95, 99]));
        for _ in 0..2100 {
            stats.observe(Instant::now())
        }
        assert_eq!(stats.samples.len(), 2048);
        assert_eq!(stats.received, 2100);
    }
    #[tokio::test]
    async fn socket_rejects_foreign_origin_invalid_token_and_bad_ack() {
        let args = Args::parse_from(["test", "live", "--contract", "H7"]);
        let (listener, a) = create(args, String::new()).await.unwrap();
        crate::fixture::populate(&mut a.session.lock().unwrap().feed).unwrap();
        let app = router(a.clone());
        let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let request = |origin: String| {
            let mut req = format!("ws://{}/stream/ES", a.host)
                .into_client_request()
                .unwrap();
            req.headers_mut().insert("origin", origin.parse().unwrap());
            req
        };
        assert!(connect_async(request("https://example.org".into()))
            .await
            .is_err());
        let origin = format!("http://{}", a.host);
        for valid in [false, true] {
            let (mut ws, _) = connect_async(request(origin.clone())).await.unwrap();
            ws.send(Packet::text(if valid {
                a.token.clone()
            } else {
                "bad".into()
            }))
            .await
            .unwrap();
            if valid {
                let packet = ws.next().await.unwrap().unwrap().into_data();
                let (v, ticks) = meta(&packet);
                assert_eq!(v["symbol"], "ESH7");
                assert_eq!(ticks.len(), 99);
                ws.send(Packet::text("99")).await.unwrap();
            }
            let result = time::timeout(Duration::from_secs(2), ws.next())
                .await
                .unwrap();
            assert!(!matches!(result, Some(Ok(Packet::Binary(_)))));
            assert_eq!(*a.started.borrow(), valid);
        }
        task.abort();
    }
}
