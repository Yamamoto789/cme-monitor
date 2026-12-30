//! Single-chart, local-only ATAS X input. CME2 = 8 ASCII symbol bytes,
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
                let active = stream_chart(&a, &mut socket, &symbol);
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
    ids: Direct,
    orders: u64,
    trades: u64,
    priorities: u64,
    last_source: i64,
    overlap: bool,
    crossed_since: Option<f64>,
}
impl Input {
    fn apply(&mut self, m: &mut Market, buf: &[u8], snapshot: bool, at: f64) -> Result<()> {
        let (rows, remainder) = buf.as_chunks::<48>();
        if !remainder.is_empty() {
            return Err(INVALID);
        }
        let now_ms = (at * 1000.) as i64;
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
        if self.overlap {
            self.ids.baseline(&mut m.book);
        }
        tracker.tick(now_ms);
        self.overlap = snapshot;
        if self.ids.finish(&mut m.book, at) {
            self.crossed_since = None;
        } else if snapshot || at - *self.crossed_since.get_or_insert(at) >= 0.5 {
            return Err("買賣簿不完整 · 重新同步");
        }
        Ok(())
    }
}
async fn stream_chart(a: &App, socket: &mut UnixStream, symbol: &str) -> Result<()> {
    let mut hdr = [0; 12];
    time::timeout(Duration::from_secs(3), socket.read_exact(&mut hdr))
        .await
        .map_err(|_| LOST)?
        .map_err(|_| LOST)?;
    if hdr != format!("CME2{symbol:<8}").as_bytes() {
        return Err("合約不符 · 請核對 ATAS X 圖表");
    }
    let mut input = Input::default();
    let mut buf = vec![];
    let mut fresh = Instant::now();
    let mut report = fresh;
    for seq in 0.. {
        time::timeout(Duration::from_secs(3), batch(socket, seq, &mut buf))
            .await
            .map_err(|_| "指標心跳逾時 · 等待新快照")??;
        let start = Instant::now();
        let at = now();
        let mut s = a.session.lock().unwrap();
        let acquired = Instant::now();
        if seq == 0 {
            s.clear("ATAS X 已連線");
            s.feed
                .0
                .insert(symbol.to_owned(), Market::new(symbol.to_owned(), 0));
        }
        let m = s.feed.0.get_mut(symbol).ok_or(INVALID)?;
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
        m.status = if input.crossed_since.is_some() {
            crate::feed::SETTLING
        } else if m.seen == 0. {
            "快照 · 等待增量"
        } else if !(-0.25..3.).contains(&lag) {
            "時效待核"
        } else {
            "逐筆更新"
        };
        if seq == 0 {
            println!(
                "{symbol} · 快照 {} 筆委託 · {} 筆有順位",
                input.ids.len(),
                input.priorities
            );
        } else if report.elapsed() >= Duration::from_secs(10) {
            let view = m.book.view(u64::MAX);
            if let Some(x) = m.mbo.as_ref() {
                println!("主動 ID {}/{} · 分類訂閱 {} · ATAS 標註 {} · 原生回報與事件數（冰山/掃單/停損） {:?} / {:?}",x.active,x.prints,x.provider,x.annotated,x.flagged,x.counts());
            }
            println!("{symbol} · 累計增量 {} · 成交 {} · 配對 {} · 在簿 {} 筆 / {} 價 · 最新來源距今 {:.0} ms · 畫面回覆 {} 次",
                input.orders,input.trades,view.pairs,input.ids.len(),view.rows.len(),lag*1000.,s.stats.atas_acks);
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
