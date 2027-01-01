//! Single-chart, local-only ATAS X input. CME2/CME3 + 8 ASCII symbol bytes,
//! then little-endian (sequence, row count, rows of six i64s) per batch.
use super::*;
use crate::{feed::Market, mbo::Print, INVALID};
use cme_book::book::direct::Direct;
use std::{
    fs,
    os::unix::fs::{DirBuilderExt, FileTypeExt, PermissionsExt},
    path::PathBuf,
};
use tokio::{
    io::AsyncReadExt,
    net::{UnixListener, UnixStream},
};

pub(super) struct Bridge {
    listener: UnixListener,
    path: PathBuf,
}
impl Drop for Bridge {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}
impl Bridge {
    pub(super) fn bind() -> Result<Self> {
        let dir = PathBuf::from(std::env::var_os("HOME").ok_or(INVALID)?)
            .join("Library/Caches/CmeMonitorAtas");
        const DENIED: &str = "無法建立 ATAS X 私人通道";
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&dir)
            .map_err(|_| DENIED)?;
        let meta = dir.symlink_metadata().map_err(|_| DENIED)?;
        if !meta.is_dir() || meta.permissions().mode() & 0o077 != 0 {
            return Err(DENIED);
        }
        let path = dir.join("mbo.sock");
        if let Ok(old) = path.symlink_metadata() {
            if !old.file_type().is_socket() {
                return Err(DENIED);
            }
            match std::os::unix::net::UnixStream::connect(&path) {
                Err(e) if e.kind() == std::io::ErrorKind::ConnectionRefused => {
                    fs::remove_file(&path).map_err(|_| DENIED)?
                }
                _ => return Err("ATAS X 本機橋接已開啟"),
            }
        }
        let listener = UnixListener::bind(&path).map_err(|_| DENIED)?;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).map_err(|_| DENIED)?;
        Ok(Self { listener, path })
    }
    pub(super) async fn run(self, a: Shared) {
        let symbol = format!("{}{}", a.args.atas_root, a.args.contract);
        println!("ATAS X · {symbol} · 等待圖表指標 · 僅限本機 · 錄製關閉");
        a.session.lock().unwrap().status = "等待 ATAS X 圖表";
        let mut stop = a.stop.subscribe();
        loop {
            let connected = async {
                let (mut socket, _) = self.listener.accept().await.map_err(|_| "通道中斷")?;
                let active = stream_chart(&a, &mut socket, &symbol, now);
                tokio::pin!(active);
                loop {
                    tokio::select! {
                        result=&mut active => break result,
                        extra=self.listener.accept()=>{drop(extra.map_err(|_|"通道中斷")?);}
                    }
                }
            };
            let reason = tokio::select! {
                _=stop.wait_for(|x|*x)=>break,
                result=connected=>result.err().unwrap_or("等待圖表")
            };
            let mut s = a.session.lock().unwrap();
            // Invalid rows must clear under the same lock as the partial batch.
            if s.status != reason {
                eprintln!("{reason}");
                s.clear(reason);
            }
        }
    }
}

const LOST: &str = "橋接已中斷 · 等待新快照";
const STALE: &str = "委託停止更新 · 等待新快照";
fn word(bytes: &[u8]) -> i64 {
    i64::from_le_bytes(bytes[..8].try_into().unwrap())
}
async fn batch(socket: &mut UnixStream, seq: u64, buf: &mut Vec<u8>) -> Result<()> {
    let n = socket.read_u64_le().await.map_err(|_| LOST)?;
    let count = socket.read_u64_le().await.map_err(|_| LOST)?;
    if n != seq || count > 100_000 || (seq == 0 && count == 0) {
        return Err("橋接批次不連續 · 重新同步");
    }
    buf.resize(count as usize * 48, 0);
    socket.read_exact(buf).await.map_err(|_| LOST)?;
    Ok(())
}

#[derive(Default)]
struct Input {
    chart: bool,
    last_depth_event: i64,
    ids: Direct,
    orders: u64,
    trades: u64,
    priorities: u64,
    last_source: i64,
    overlap: bool,
    crossed_since: Option<f64>,
    // The chart image is too old to show. The numbered order and trade stream still is not.
    late: bool,
    lates: u64,
}
impl Input {
    // Nothing about the book may be published as current.
    fn hidden(&self) -> bool {
        self.late || self.crossed_since.is_some()
    }
    fn apply(&mut self, m: &mut Market, buf: &[u8], snapshot: bool, at: f64) -> Result<()> {
        if self.crossed_since.is_some_and(|since| at - since >= 0.5) {
            return Err(INCOMPLETE);
        }
        let (mut rows, remainder) = buf.as_chunks::<48>();
        if !remainder.is_empty() {
            return Err(INVALID);
        }
        let now_ms = (at * 1000.) as i64;
        // CME3 prefixes the image and periodic batches with a separate DOM
        // snapshot from this indicator instance. Never infer a missing side
        // from order age, and never silently fall back to a crossed ledger.
        if self.chart {
            if let Some(h) = rows.first().filter(|h| word(&h[..]) == 23) {
                let n = word(&h[8..]);
                let event = word(&h[32..]);
                let captured = word(&h[40..]);
                if !(2..=400).contains(&n)
                    || n as usize >= rows.len()
                    || word(&h[16..]) != 0
                    || word(&h[24..]) != 0
                    || event <= 0
                    || event > captured
                    || event < self.last_depth_event
                    || captured > now_ms + 250
                    || m.chart_ms.is_some_and(|old| captured < old)
                {
                    return Err(DOM_LOST);
                }
                let mut depth = Vec::with_capacity(n as usize);
                let mut bids = 0;
                for r in &rows[1..=n as usize] {
                    let side = match word(r) {
                        21 => {
                            bids += 1;
                            'B'
                        }
                        22 => 'A',
                        _ => return Err(INVALID),
                    };
                    if word(&r[8..]) != 0 || word(&r[32..]) != 0 || word(&r[40..]) != 0 {
                        return Err(INVALID);
                    }
                    depth.push((word(&r[16..]), side, word(&r[24..])));
                }
                if bids > 200 || n - bids > 200 || !self.ids.chart_snapshot(&mut m.book, &depth) {
                    return Err(DOM_LOST);
                }
                self.last_depth_event = event;
                m.chart_ms = Some(captured);
                rows = &rows[1 + n as usize..];
            }
            // A late image alone leaves no gap in the numbered batches. Hide the book until a
            // fresh one arrives, for a bounded time. A new session must start with a fresh one.
            let age = m.chart_ms.map_or(i64::MAX, |ts| now_ms - ts);
            let limit = if snapshot { DOM_FRESH } else { DOM_GRACE };
            if age >= limit || snapshot && rows.is_empty() {
                return Err(DOM_LOST);
            }
            let late = age >= DOM_FRESH;
            self.lates += u64::from(late && !self.late);
            self.late = late;
        }
        let tracker = m.mbo.get_or_insert_with(Default::default);
        let live = !snapshot && !self.overlap;
        let mut clock = None;
        for r in rows {
            let (kind, id, p, q, pri, ms) = (
                word(r),
                word(&r[8..]),
                word(&r[16..]),
                word(&r[24..]),
                word(&r[32..]),
                word(&r[40..]),
            );
            if clock.is_some() && !(3..=5).contains(&kind) {
                return Err(INVALID);
            }
            match kind {
                // Optional trade timing, immediately before exactly one print.
                // Keep chart time unchanged. Do not infer sub-ms times from order IDs.
                20 if !snapshot
                    && q == 0
                    && pri == 0
                    && ms > 0
                    && p / 1000 == ms
                    && p <= 9_007_199_254_740_991 =>
                {
                    let source = if id > 0 && (p - 5_000_000..=p + 250_000).contains(&id) {
                        id
                    } else {
                        0
                    };
                    clock = Some([source, p]);
                }
                0..=2 if id > 0 && !(snapshot && kind == 0) => {
                    let order = (kind != 0).then_some((
                        p,
                        if kind == 1 { 'B' } else { 'A' },
                        q,
                        (pri > 0).then_some(pri as u64),
                    ));
                    if live {
                        let old = self.ids.resting(&m.book, id as u64);
                        tracker.order(id, old, order, now_ms);
                    }
                    if !self.ids.apply(&mut m.book, id as u64, order, at) {
                        return Err("委託內容不一致 · 重新同步");
                    }
                    if snapshot {
                        self.priorities += u64::from(pri > 0);
                    } else {
                        self.orders += 1;
                        if ms > 0 && ms <= ((at + 1.) * 1000.) as i64 && ms > self.last_source {
                            self.last_source = ms;
                            m.seen = ms as f64 / 1000.;
                        }
                    }
                }
                3..=5
                    if !snapshot
                        && (1..40_000_000).contains(&p)
                        && (1..=100_000_000).contains(&q)
                        && ms > 0
                        && (ms as f64 / 1000. - at).abs() < 10. =>
                {
                    let side = match kind {
                        3 => 'B',
                        4 => 'A',
                        _ => 'N',
                    };
                    let timing = clock.take().unwrap_or_default();
                    if timing[1] != 0 && timing[1] / 1000 != ms {
                        return Err(INVALID);
                    }
                    if m.clocks.len() == 60_000 {
                        m.clocks.pop_front();
                    }
                    m.clocks.push_back(timing);
                    m.book.trade(ms, p, q, side, &id.max(0).to_string(), at);
                    if live {
                        tracker.trade(
                            Print {
                                ms,
                                side,
                                p,
                                qty: q,
                                active: pri,
                            },
                            id,
                            now_ms,
                        );
                    } else {
                        // These prints also reach Footprint. Count coverage even
                        // while order-flow inference is disarmed for the overlap.
                        tracker.prints += 1;
                        tracker.active += u64::from(pri > 0);
                    }
                    self.trades += 1;
                }
                6..=15 if !snapshot => {
                    // Independent callbacks may arrive late. Never treat one as a second print.
                    if !live
                        || !(1..40_000_000).contains(&p)
                        || !(1..=100_000_000).contains(&q)
                        || !(now_ms - 5000..=now_ms + 250).contains(&ms)
                    {
                        continue;
                    }
                    let t = Print {
                        ms,
                        side: if kind % 2 == 0 { 'B' } else { 'A' },
                        p,
                        qty: q,
                        active: id,
                    };
                    if kind < 12 {
                        tracker.annotate(kind, t, pri, now_ms);
                    } else if (5..=100_000_000).contains(&pri) {
                        tracker.iceberg(kind, t, pri);
                    }
                }
                16 if !snapshot && (-1..=1).contains(&id) => tracker.provider = id,
                _ => return Err("ATAS X 欄位異常 · 重新同步"),
            }
        }
        if clock.is_some() {
            return Err(INVALID);
        }
        if self.chart {
            m.chart_sources = Some([self.last_source, self.last_depth_event]);
            m.seen = self.last_source.min(self.last_depth_event) as f64 / 1000.;
        }
        if self.overlap {
            self.ids.baseline(&mut m.book);
        }
        tracker.tick(now_ms);
        self.overlap = snapshot;
        if self.ids.finish(&mut m.book, at) {
            self.crossed_since = None;
        } else {
            self.crossed_since.get_or_insert(at);
            if snapshot {
                self.ids.begin_deltas();
            }
        }
        Ok(())
    }
}
// macOS monotonic timers may pause while asleep. Check elapsed wall time
// independently before accepting even a fully buffered batch from an old socket.
fn continuous(previous: f64, current: f64) -> bool {
    (0.0..3.0).contains(&(current - previous))
}
const CLOCK_GAP: &str = "系統時間中斷 · 等待新快照";
const INCOMPLETE: &str = "買賣簿不完整 · 重新同步";
const DOM_LOST: &str = "圖表買賣簿失效 · 重新同步";
// Milliseconds since the chart depth was captured.
const DOM_FRESH: i64 = 500;
const DOM_GRACE: i64 = 3000;
async fn stream_chart(
    a: &App,
    socket: &mut UnixStream,
    symbol: &str,
    mut wall: impl FnMut() -> f64,
) -> Result<()> {
    let mut previous = wall();
    let mut hdr = [0; 12];
    time::timeout(Duration::from_secs(3), socket.read_exact(&mut hdr))
        .await
        .map_err(|_| LOST)?
        .map_err(|_| LOST)?;
    let chart = hdr == format!("CME3{symbol:<8}").as_bytes();
    if !chart && hdr != format!("CME2{symbol:<8}").as_bytes() {
        return Err("合約不符 · 請核對 ATAS X 圖表");
    }
    let mut input = Input {
        chart,
        ..Input::default()
    };
    // Do not publish any part of an initial crossed image, including its
    // overlap prints. Give queued absolute updates one settling interval.
    let mut staging = Some(Market::new(symbol.to_owned(), 0));
    let mut buf = vec![];
    let mut fresh = Instant::now();
    let mut report = fresh;
    for seq in 0.. {
        let settling = input
            .crossed_since
            .map(|since| Duration::from_secs_f64((0.5 - (previous - since)).clamp(0., 0.5)));
        time::timeout(
            settling.unwrap_or(Duration::from_secs(3)),
            batch(socket, seq, &mut buf),
        )
        .await
        .map_err(|_| {
            if settling.is_some() {
                INCOMPLETE
            } else {
                "指標心跳逾時 · 等待新快照"
            }
        })??;
        let start = Instant::now();
        let at = wall();
        if !continuous(previous, at) {
            return Err(CLOCK_GAP);
        }
        previous = at;
        let mut s = a.session.lock().unwrap();
        let acquired = Instant::now();
        if seq == 0 {
            s.clear(crate::feed::SETTLING);
        }
        let m = staging
            .as_mut()
            .or_else(|| s.feed.0.get_mut(symbol))
            .ok_or(INVALID)?;
        let prior = input.last_source;
        if let Err(e) = input.apply(m, &buf, seq == 0, at) {
            eprintln!("{e}");
            s.clear(e);
            return Err(e);
        }
        if input.last_source > prior {
            fresh = start;
        }
        if fresh.elapsed() > Duration::from_secs(8) {
            eprintln!("{STALE}");
            s.clear(STALE);
            return Err(STALE);
        }
        let lag = at - m.seen;
        m.status = if input.hidden() {
            crate::feed::SETTLING
        } else if m.seen == 0. {
            "快照 · 等待增量"
        } else if !(-0.25..3.).contains(&lag) {
            "時效待核"
        } else {
            "逐筆更新"
        };
        if staging.is_some() && input.crossed_since.is_some() {
            input.overlap = true;
            continue;
        }
        if let Some(ready) = staging.take() {
            s.status = if chart {
                "ATAS X · 同圖深度核對"
            } else {
                "ATAS X 已連線"
            };
            s.feed.0.insert(symbol.to_owned(), ready);
            println!(
                "{symbol} · 快照 {} 筆委託 · {} 筆有順位",
                input.ids.len(),
                input.priorities
            );
        } else if report.elapsed() >= Duration::from_secs(10) {
            let m = s.feed.0.get(symbol).ok_or(INVALID)?;
            let view = m.book.view(u64::MAX);
            if let Some(x) = m.mbo.as_ref() {
                println!("主動 ID {}/{} · 分類訂閱 {} · ATAS 標註 {} · 原生回報與事件數（冰山/掃單/停損） {:?} / {:?}",x.active,x.prints,x.provider,x.annotated,x.flagged,x.counts());
            }
            println!("{symbol} · 累計增量 {} · 成交 {} · 配對 {} · 在簿 {} 筆 / {} 價 · 深度延遲 {} 次 · 最新來源距今 {:.0} ms · 畫面回覆 {} 次",
                input.orders,input.trades,view.pairs,input.ids.len(),view.rows.len(),input.lates,lag*1000.,s.stats.atas_acks);
            report = start;
        }
        s.stats.timed(start, acquired);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;
    use tokio::io::AsyncWriteExt;

    #[test]
    fn reject_buffered_batches_across_sleep_or_clock_reset() {
        assert!(continuous(100., 102.999));
        assert!(!continuous(100., 103.));
        assert!(!continuous(100., 3700.));
        assert!(!continuous(100., 99.));
    }

    fn rows(data: &[[i64; 6]]) -> Vec<u8> {
        data.iter()
            .flatten()
            .flat_map(|x| x.to_le_bytes())
            .collect()
    }
    const IMAGE: [[i64; 6]; 2] = [
        [1, 999999991, 400, 3, 1, 900],
        [2, 999999992, 401, 2, 2, 900],
    ];

    const DOM: [[i64; 6]; 3] = [
        [23, 2, 0, 0, 990, 1000],
        [21, 0, 400, 3, 0, 0],
        [22, 0, 401, 2, 0, 0],
    ];
    #[test]
    fn cme3_keeps_the_tape_when_the_order_cache_crosses_the_chart() {
        let mut m = Market::new("NQH7".into(), 0);
        let mut input = Input {
            chart: true,
            ..Default::default()
        };
        let mut image = DOM.to_vec();
        image.extend(IMAGE);
        image.push([1, 123, 440, 1, 4, 5]);
        image.push([2, 124, 400, 1, 5, 3]);
        input.apply(&mut m, &rows(&image), true, 1.).unwrap();
        assert!(input.crossed_since.is_none());
        assert_eq!(m.seen, 0.);
        let view = m.view(0);
        assert_eq!(
            view["rows"],
            json!([[401, "A", 2, 1, [2]], [400, "B", 3, null, null]])
        );
        assert_eq!(view["bbo"], json!({"B":400,"A":401}));
        assert_eq!(view["chartMs"], 1000);
        assert_eq!(view["orderMs"], 0);
        assert_eq!(view["depthMs"], 990);
        input
            .apply(&mut m, &rows(&[[0, 124, 0, 0, 0, 1010]]), false, 1.01)
            .unwrap();
        assert_eq!(m.seen, 0.99);
        assert_eq!(m.view(0)["rows"][1][3], 1);
        input
            .apply(&mut m, &rows(&[[3, 991, 401, 3, 78, 1020]]), false, 1.02)
            .unwrap();
        let mut next = DOM;
        next[0] = [23, 2, 0, 0, 1090, 1100];
        next[2][3] = 5;
        input.apply(&mut m, &rows(&next), false, 1.1).unwrap();
        let v = m.view(0);
        assert_eq!(v["cursor"], 1);
        assert_eq!(v["mbo"]["active"], 1);
        assert_eq!(v["rows"][0], json!([401, "A", 5, null, null]));
        assert_eq!(m.seen, 1.01);
        assert_eq!(v["orderMs"], 1010);
        assert_eq!(v["depthMs"], 1090);
    }
    #[test]
    fn late_chart_depth_is_bounded_and_never_starts_a_session() {
        let start = || {
            let mut m = Market::new("NQH7".into(), 0);
            let mut i = Input {
                chart: true,
                ..Default::default()
            };
            let mut image = DOM.to_vec();
            image.extend(IMAGE);
            i.apply(&mut m, &rows(&image), true, 1.).unwrap();
            (m, i)
        };
        let (mut m, mut i) = start();
        i.apply(&mut m, &[], false, 1.499).unwrap();
        assert!(!i.hidden());
        let print = [3, 991, 401, 1, 78, 1500];
        i.apply(&mut m, &rows(&[print]), false, 1.5).unwrap();
        assert!(i.hidden());
        assert_eq!(m.view(0)["cursor"], 1);
        i.apply(&mut m, &[], false, 3.999).unwrap();
        assert_eq!(i.lates, 1);
        assert_eq!(i.apply(&mut m, &[], false, 4.), Err(DOM_LOST));
        // An image that was already old on arrival keeps its own capture time.
        let (mut m, mut i) = start();
        let mut old = DOM;
        old[0] = [23, 2, 0, 0, 1090, 1100];
        i.apply(&mut m, &rows(&old), false, 1.6).unwrap();
        assert!(i.hidden());
        assert_eq!(m.chart_ms, Some(1100));
        old[0] = [23, 2, 0, 0, 1590, 1600];
        i.apply(&mut m, &rows(&old), false, 1.61).unwrap();
        assert!(!i.hidden());
        // Order and capture clocks that run backwards are not lateness.
        for clocks in [[1589, 1610], [1590, 1599]] {
            let (mut m, mut i) = start();
            i.apply(&mut m, &rows(&old), false, 1.61).unwrap();
            let mut bad = old;
            bad[0][4..].copy_from_slice(&clocks);
            assert_eq!(i.apply(&mut m, &rows(&bad), false, 1.62), Err(DOM_LOST));
        }
        let mut image = DOM.to_vec();
        image.extend(IMAGE);
        let mut i = Input {
            chart: true,
            ..Default::default()
        };
        let mut m = Market::new("NQH7".into(), 0);
        assert_eq!(i.apply(&mut m, &rows(&image), true, 1.5), Err(DOM_LOST));
    }
    #[test]
    fn cme3_rejects_missing_truncated_or_invalid_dom() {
        for (field, value) in [(1, 1), (1, 401), (4, 0), (4, 1100), (5, 2000), (5, 400)] {
            let mut data = DOM.to_vec();
            data[0][field] = value;
            data.extend(IMAGE);
            let mut i = Input {
                chart: true,
                ..Default::default()
            };
            assert!(i
                .apply(&mut Market::new("NQH7".into(), 0), &rows(&data), true, 1.)
                .is_err());
        }
        for data in [&IMAGE[..], &DOM[..2], &DOM[..]] {
            let mut i = Input {
                chart: true,
                ..Default::default()
            };
            assert!(i
                .apply(&mut Market::new("NQH7".into(), 0), &rows(data), true, 1.)
                .is_err());
        }
    }

    #[test]
    fn first_batch_counts_prints_without_emitting_signals() {
        let mut m = Market::new("NQH7".into(), 0);
        let mut i = Input::default();
        i.apply(&mut m, &rows(&IMAGE), true, 1.).unwrap();
        i.apply(
            &mut m,
            &rows(&[
                [3, 91, 401, 50, 82, 1001],
                [3, 92, 403, 50, 82, 1003],
                [4, 93, 402, 1, 0, 1005],
            ]),
            false,
            1.01,
        )
        .unwrap();
        i.apply(&mut m, &[], false, 1.6).unwrap();
        let v = m.view(0);
        assert_eq!(v["cursor"], 3);
        assert_eq!(v["mbo"]["prints"], v["cursor"]);
        assert_eq!(v["mbo"]["active"], 2);
        assert_eq!(v["mbo"]["events"], json!([]));
    }
    #[test]
    fn cme2_annotations_are_not_additional_volume_or_raw_ids() {
        let mut m = Market::new("NQH7".into(), 0);
        let mut i = Input::default();
        i.apply(&mut m, &rows(&IMAGE), true, 1.).unwrap();
        i.apply(
            &mut m,
            &rows(&[[16, 1, 0, 0, 0, 0], [15, 321, 401, 15, 10, 1000]]),
            false,
            1.01,
        )
        .unwrap();
        assert_eq!(m.view(0)["mbo"]["events"], json!([]));
        let raw = [
            [3, 77777771, 401, 60, 88888881, 1100],
            [3, 77777772, 403, 40, 88888881, 1110],
            [10, 88888881, 401, 60, 0, 1100],
            [10, 88888881, 403, 40, 0, 1110],
            [9, 88888882, 407, 50, 0, 1111],
            [9, 88888883, 405, 50, 0, 1112],
            [15, 77777773, 408, 15, 10, 1115],
            [15, 77777773, 408, 20, 15, 1117],
        ];
        i.apply(&mut m, &rows(&raw), false, 1.12).unwrap();
        i.apply(&mut m, &[], false, 1.6).unwrap();
        let v = m.view(0);
        assert_eq!(v["cursor"], 2);
        assert_eq!(v["ticks"].as_array().unwrap().len(), 2);
        assert_eq!(v["mbo"]["active"], 2);
        assert_eq!(v["mbo"]["annotated"], 4);
        assert_eq!(v["mbo"]["flagged"], json!([2, 2, 2]));
        let events = v["mbo"]["events"].as_array().unwrap();
        assert_eq!(events.len(), 3);
        assert!(events.iter().all(|e| e["native"] == true));
        assert_eq!(events[0]["hidden"], 15);
        assert_eq!(events[1]["kind"], "stop");
        assert_eq!(events[2]["kind"], "sweep");
        assert!(!v.to_string().contains("7777777") && !v.to_string().contains("8888888"));
    }
    #[test]
    fn trade_clocks_follow_trade_cursor_without_changing_prints() {
        let mut m = Market::new("NQH7".into(), 0);
        let mut i = Input::default();
        i.apply(&mut m, &rows(&IMAGE), true, 1.).unwrap();
        i.apply(&mut m, &rows(&[[3, 50, 401, 1, 88, 1001]]), false, 1.01)
            .unwrap();
        assert!(m.view(0).get("clocks").is_none());
        i.apply(
            &mut m,
            &rows(&[
                [20, 1002345, 1020543, 0, 0, 1020],
                [3, 51, 401, 1, 88, 1020],
                [20, i64::MAX, 1020888, 0, 0, 1020],
                [4, 52, 400, 2, 89, 1020],
            ]),
            false,
            1.03,
        )
        .unwrap();
        assert_eq!(
            m.view(0)["clocks"],
            json!([[0, 0], [1002345, 1020543], [0, 1020888]])
        );
        assert_eq!(m.view(2)["clocks"], json!([[0, 1020888]]));
        assert_eq!(m.view(2)["ticks"], json!([[3, 1020, 400, 2, "A"]]));
        assert!(m.view(3).get("clocks").is_none());
        let meta = [20, 1002345, 1020543, 0, 0, 1020];
        for packet in [
            vec![meta],
            vec![meta, meta],
            vec![meta, [3, 51, 401, 1, 88, 1021]],
            vec![meta, [16, 1, 0, 0, 0, 0]],
        ] {
            assert!(i.apply(&mut m, &rows(&packet), false, 1.03).is_err());
        }
        assert_eq!(m.view(0)["cursor"], 3);
    }
    #[test]
    fn overlap_cannot_trigger_a_false_cancel() {
        let mut m = Market::new("NQH7".into(), 0);
        let mut i = Input::default();
        i.apply(&mut m, &rows(&IMAGE), true, 1.).unwrap();
        i.apply(
            &mut m,
            &rows(&[[1, 88, 399, 30, 1, 1000], [0, 88, 399, 0, 1, 1001]]),
            false,
            1.01,
        )
        .unwrap();
        i.apply(&mut m, &[], false, 3.).unwrap();
        let v = m.view(0);
        assert_eq!(v["events"], json!([]));
        assert_eq!(v["signals"], json!([]));
        assert_eq!(v["rows"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn incomplete_snapshot_accepts_only_timely_overlap_and_never_duplicate_ids() {
        let mut m = Market::new("NQH7".into(), 0);
        let mut i = Input::default();
        let mut locked = IMAGE.to_vec();
        locked.push([1, 97, 401, 5, 4, 900]);
        i.apply(&mut m, &rows(&locked), true, 1.).unwrap();
        assert!(i.crossed_since.is_some());
        assert_eq!(m.view(0)["image"], false);
        i.apply(&mut m, &rows(&[[1, 97, 401, 6, 4, 1010]]), false, 1.01)
            .unwrap();
        assert!(i.crossed_since.is_some());
        i.apply(&mut m, &rows(&[[0, 97, 401, 0, 4, 1020]]), false, 1.02)
            .unwrap();
        assert!(i.crossed_since.is_none());
        assert_eq!(m.view(0)["bbo"], json!({"B":400,"A":401}));
        assert_eq!(m.view(0)["events"], json!([]));
        let mut m = Market::new("NQH7".into(), 0);
        let mut i = Input::default();
        i.apply(&mut m, &rows(&IMAGE[..1]), true, 1.).unwrap();
        assert!(i.apply(&mut m, &rows(&IMAGE[1..]), false, 1.5).is_err());
        let mut m = Market::new("NQH7".into(), 0);
        let mut i = Input::default();
        assert!(i
            .apply(&mut m, &rows(&[IMAGE[0], IMAGE[0]]), true, 1.)
            .is_err());
    }
    #[test]
    fn temporary_cross_retains_trade_history_but_hides_quotes() {
        let mut m = Market::new("NQH7".into(), 0);
        let mut i = Input::default();
        i.apply(&mut m, &rows(&IMAGE), true, 1.).unwrap();
        i.apply(&mut m, &rows(&[[2, 99, 402, 3, 6, 990]]), false, 1.)
            .unwrap();
        i.apply(
            &mut m,
            &rows(&[[3, 999999992, 401, 2, 0, 1000], [1, 97, 401, 5, 4, 1000]]),
            false,
            1.01,
        )
        .unwrap();
        assert!(i.crossed_since.is_some());
        m.status = crate::feed::SETTLING;
        assert_eq!(m.view(0)["rows"], json!([]));
        assert_eq!(m.view(0)["bbo"], json!({}));
        i.apply(
            &mut m,
            &rows(&[[0, 999999992, 401, 0, 2, 1010]]),
            false,
            1.02,
        )
        .unwrap();
        assert!(i.crossed_since.is_none());
        m.status = "逐筆更新";
        assert_eq!(m.view(0)["cursor"], 1);
        assert_eq!(m.view(0)["bbo"], json!({"B":401,"A":402}));
        i.apply(&mut m, &rows(&[[1, 98, 403, 3, 5, 1020]]), false, 1.03)
            .unwrap();
        assert!(i.apply(&mut m, &[], false, 1.6).is_err());
    }

    #[test]
    fn source_clock_is_independent_of_heartbeat_and_prints() {
        let mut m = Market::new("NQH7".into(), 0);
        let mut input = Input::default();
        input.apply(&mut m, &rows(&IMAGE), true, 1.).unwrap();
        input.apply(&mut m, &[], false, 2.).unwrap();
        input
            .apply(&mut m, &rows(&[[3, 999999992, 401, 1, 0, 2000]]), false, 2.)
            .unwrap();
        assert_eq!(m.seen, 0.);
        input
            .apply(&mut m, &rows(&[[2, 999999992, 401, 1, 2, 1920]]), false, 2.)
            .unwrap();
        let view = m.view(0);
        assert_eq!(view["pairs"], 1);
        assert_eq!(view["seen"], 1.92);
        assert!(!view.to_string().contains("99999999"));
        assert!(input
            .apply(&mut m, &rows(&[[1, 0, 399, 3, 1, 2000]]), false, 2.)
            .is_err());
    }

    async fn send(s: &mut UnixStream, seq: u64, data: &[[i64; 6]]) {
        s.write_u64_le(seq).await.unwrap();
        s.write_u64_le(data.len() as u64).await.unwrap();
        s.write_all(&rows(data)).await.unwrap();
    }
    async fn wait_for(a: &App, predicate: impl Fn(&Session) -> bool) {
        time::timeout(Duration::from_secs(2), async {
            while !predicate(&a.session.lock().unwrap()) {
                time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap()
    }
    #[tokio::test]
    async fn cme3_socket_checks_depth_without_losing_order_updates() {
        let args = Args::parse_from(["test", "atas", "--contract", "H7"]);
        let (_listener, a) = create(args, String::new()).await.unwrap();
        let (mut tx, mut rx) = UnixStream::pair().unwrap();
        let client = a.clone();
        let task =
            tokio::spawn(async move { stream_chart(&client, &mut rx, "NQH7", || 1.02).await });
        tx.write_all(b"CME3NQH7    ").await.unwrap();
        let mut first = DOM.to_vec();
        first.extend(IMAGE);
        first.push([1, 77, 401, 1, 3, 5]);
        send(&mut tx, 0, &first).await;
        wait_for(&a, |s| s.feed.0.contains_key("NQH7")).await;
        let before = a.session.lock().unwrap().feed.0["NQH7"].view(0);
        assert_eq!(before["seen"], 0.);
        assert_eq!(before["rows"][0][3], json!(null));
        let mut update = DOM.to_vec();
        update[0] = [23, 2, 0, 0, 1010, 1020];
        update.push([0, 77, 0, 0, 0, 1011]);
        send(&mut tx, 1, &update).await;
        wait_for(&a, |s| s.feed.0["NQH7"].status == "逐筆更新").await;
        let after = a.session.lock().unwrap().feed.0["NQH7"].view(0);
        assert_eq!(after["rows"][0][3], 1);
        assert_eq!(after["chartMs"], 1020);
        assert_eq!(after["seen"], 1.01);
        send(&mut tx, 2, &DOM).await;
        assert_eq!(task.await.unwrap(), Err(DOM_LOST));
        assert!(a.session.lock().unwrap().feed.0.is_empty());
    }
    #[tokio::test]
    async fn late_depth_hides_the_book_without_a_new_epoch_or_a_hole_in_the_tape() {
        use std::sync::atomic::{AtomicI64, Ordering::SeqCst};
        let args = Args::parse_from(["test", "atas", "--contract", "H7"]);
        let (_listener, a) = create(args, String::new()).await.unwrap();
        let (mut tx, mut rx) = UnixStream::pair().unwrap();
        let clock = Arc::new(AtomicI64::new(1000));
        let (client, wall) = (a.clone(), clock.clone());
        let task = tokio::spawn(async move {
            stream_chart(&client, &mut rx, "NQH7", || {
                wall.load(SeqCst) as f64 / 1000.
            })
            .await
        });
        tx.write_all(b"CME3NQH7    ").await.unwrap();
        let mut image = DOM.to_vec();
        image.extend(IMAGE);
        send(&mut tx, 0, &image).await;
        wait_for(&a, |s| s.feed.0.contains_key("NQH7")).await;
        let dom = |ms: i64| [[23, 2, 0, 0, ms - 5, ms], DOM[1], DOM[2]];
        let view = || a.session.lock().unwrap().feed.0["NQH7"].view(0);
        let status = |want: &'static str, cursor: u64| {
            move |s: &Session| {
                let m = &s.feed.0["NQH7"];
                m.status == want && m.view(0)["cursor"] == cursor
            }
        };
        let mut live = dom(1100).to_vec();
        live.push([2, 77, 402, 1, 3, 1099]);
        live.push([3, 991, 401, 1, 78, 1100]);
        clock.store(1100, SeqCst);
        send(&mut tx, 1, &live).await;
        wait_for(&a, status("逐筆更新", 1)).await;
        let epoch = a.session.lock().unwrap().epoch;
        // Orders and trades keep coming while the chart image is overdue, or arrives overdue.
        clock.store(1650, SeqCst);
        send(
            &mut tx,
            2,
            &[[2, 78, 402, 1, 4, 1640], [3, 992, 401, 2, 79, 1650]],
        )
        .await;
        wait_for(&a, status(crate::feed::SETTLING, 2)).await;
        let v = view();
        assert_eq!((&v["rows"], &v["bbo"]), (&json!([]), &json!({})));
        assert_eq!((&v["image"], &v["chartMs"]), (&json!(false), &json!(1100)));
        let mut overdue = dom(1200).to_vec();
        overdue.push([4, 993, 400, 1, 80, 1750]);
        clock.store(1750, SeqCst);
        send(&mut tx, 3, &overdue).await;
        wait_for(&a, status(crate::feed::SETTLING, 3)).await;
        assert_eq!(view()["rows"], json!([]));
        // The first fresh image shows the same session, with every print and order.
        clock.store(1800, SeqCst);
        send(&mut tx, 4, &dom(1795)).await;
        wait_for(&a, status("逐筆更新", 3)).await;
        let v = view();
        assert_eq!(v["rows"].as_array().unwrap().len(), 2);
        assert_eq!(v["ticks"].as_array().unwrap().len(), 3);
        assert_eq!(v["orderMs"], 1640);
        assert_eq!(a.session.lock().unwrap().epoch, epoch);
        // Without one the session still ends.
        clock.store(4700, SeqCst);
        send(&mut tx, 5, &[]).await;
        wait_for(&a, status(crate::feed::SETTLING, 3)).await;
        clock.store(4795, SeqCst);
        send(&mut tx, 6, &[]).await;
        assert_eq!(task.await.unwrap(), Err(DOM_LOST));
        let s = a.session.lock().unwrap();
        assert!(s.feed.0.is_empty() && s.epoch > epoch);
    }
    #[tokio::test]
    async fn startup_never_publishes_a_partial_book() {
        let args = Args::parse_from(["test", "atas", "--contract", "H7"]);
        let (_listener, a) = create(args, String::new()).await.unwrap();
        let (mut tx, mut rx) = UnixStream::pair().unwrap();
        let client = a.clone();
        let task = tokio::spawn(async move { stream_chart(&client, &mut rx, "NQH7", || 1.).await });
        tx.write_all(b"CME2NQH7    ").await.unwrap();
        send(&mut tx, 0, &IMAGE[..1]).await;
        wait_for(&a, |s| s.status == crate::feed::SETTLING).await;
        assert!(a.session.lock().unwrap().feed.0.is_empty());
        send(&mut tx, 1, &IMAGE[1..]).await;
        wait_for(&a, |s| s.feed.0.contains_key("NQH7")).await;
        let v = a.session.lock().unwrap().feed.0["NQH7"].view(0);
        assert_eq!(v["bbo"], json!({"B":400,"A":401}));
        assert_eq!(v["image"], true);
        drop(tx);
        assert_eq!(task.await.unwrap(), Err(LOST));
    }
    #[tokio::test]
    async fn sleeping_socket_drops_old_batch_then_accepts_fresh_microseconds() {
        let args = Args::parse_from(["test", "atas", "--contract", "H7"]);
        let (_listener, a) = create(args, String::new()).await.unwrap();
        let (mut tx, mut rx) = UnixStream::pair().unwrap();
        tx.write_all(b"CME2NQH7    ").await.unwrap();
        send(&mut tx, 0, &IMAGE).await;
        send(&mut tx, 1, &[[3, 51, 401, 1, 88, 1020]]).await;
        // No monotonic time elapses between reads, but wall time jumps an hour.
        let mut times = [1., 1.01, 3601.02].into_iter();
        let result = stream_chart(&a, &mut rx, "NQH7", || times.next().unwrap()).await;
        assert_eq!(result, Err(CLOCK_GAP));
        let epoch = {
            let s = a.session.lock().unwrap();
            assert_eq!(s.feed.0["NQH7"].view(0)["cursor"], 0);
            s.epoch
        };
        let (mut tx, mut rx) = UnixStream::pair().unwrap();
        tx.write_all(b"CME2NQH7    ").await.unwrap();
        send(&mut tx, 0, &IMAGE).await;
        send(
            &mut tx,
            1,
            &[
                [20, 3601020123, 3601020543, 0, 0, 3601020],
                [3, 51, 401, 1, 88, 3601020],
            ],
        )
        .await;
        drop(tx);
        assert_eq!(
            stream_chart(&a, &mut rx, "NQH7", || 3601.03).await,
            Err(LOST)
        );
        let s = a.session.lock().unwrap();
        assert!(s.epoch > epoch);
        let v = s.feed.0["NQH7"].view(0);
        assert_eq!(v["cursor"], 1);
        assert_eq!(v["clocks"], json!([[3601020123u64, 3601020543u64]]));
    }
    #[tokio::test]
    async fn contract_sequence_disconnect_and_clean_recovery() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("mbo.sock");
        let listener = UnixListener::bind(&path).unwrap();
        let bridge = Bridge {
            listener,
            path: path.clone(),
        };
        let args = Args::parse_from(["test", "atas", "--contract", "H7"]);
        let (_listener, a) = create(args, String::new()).await.unwrap();
        let task = tokio::spawn(bridge.run(a.clone()));
        let mut wrong = UnixStream::connect(&path).await.unwrap();
        wrong.write_all(b"CME2NQM7    ").await.unwrap();
        wait_for(&a, |s| s.status.contains("合約不符") && s.feed.0.is_empty()).await;
        for i in 0..2 {
            let mut socket = UnixStream::connect(&path).await.unwrap();
            socket.write_all(b"CME2NQH7    ").await.unwrap();
            send(&mut socket, 0, &IMAGE).await;
            wait_for(&a, |s| s.feed.0.contains_key("NQH7")).await;
            let epoch = a.session.lock().unwrap().epoch;
            assert_eq!(
                a.session.lock().unwrap().feed.0["NQH7"].view(0)["cursor"],
                0
            );
            if i == 0 {
                send(
                    &mut socket,
                    1,
                    &[[3, 999999992, 401, 1, 0, (now() * 1000.) as i64]],
                )
                .await;
                wait_for(&a, |s| s.feed.0["NQH7"].view(0)["cursor"] == 1).await;
                send(&mut socket, 3, &[]).await;
            } else {
                drop(socket);
            }
            wait_for(&a, |s| s.feed.0.is_empty() && s.epoch > epoch).await;
        }
        a.stop.send_replace(true);
        task.await.unwrap();
        assert!(!path.exists());
    }
}
