//! Offline tests: the WebSocket and REST layers are replaced with fakes, and time is virtual.
use std::collections::VecDeque;
use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
use std::sync::{Arc, Mutex};

use serde_json::json;

use super::*;

/// Results of the Python implementation for synthetic input.
const GOLDEN: &str = include_str!("../tests/fixtures/python-golden.json");

fn snapshot() -> Value {
    json!({"lastUpdateId": 100,
           "bids": [["100.50", "1"], ["100.10", "2"], ["40.00", "1"]],
           "asks": [["101.00", "1"], ["101.20", "0.5"], ["200.00", "1"]]})
}

fn depth(first: i64, last: i64, bids: Value) -> Value {
    json!({"e": "depthUpdate", "s": "BTCUSDT", "E": now_ms(), "U": first, "u": last, "b": bids, "a": []})
}

fn trade(id: i64, maker: bool) -> Value {
    json!({"e": "trade", "s": "BTCUSDT", "E": now_ms(), "T": now_ms() - 5, "t": id,
           "p": "100.75", "q": "0.00000003", "m": maker})
}

fn rest_trades(ids: &[i64]) -> Value {
    ids.iter()
        .map(|id| json!({"id": id, "time": 1000 + id, "price": "100.75", "qty": "0.5", "isBuyerMaker": true}))
        .collect()
}

fn message(outcome: Result<impl std::fmt::Debug>) -> String {
    outcome.unwrap_err().message
}

#[test]
fn matches_python_books_and_trades() {
    let golden: Value = serde_json::from_str(GOLDEN).unwrap();
    // Python kept insertion order. Rows are unique, so only their order may differ.
    let normal = |text: &str| {
        let mut frame: Value = serde_json::from_str(text).unwrap();
        frame["levels"]
            .as_array_mut()
            .unwrap()
            .sort_by_key(|row| row[0].as_str().unwrap().to_owned());
        frame
    };
    let same = |frame: Frame, want: &Value| {
        assert_eq!(
            normal(&serde_json::to_string(&frame).unwrap()),
            normal(want.as_str().unwrap())
        );
    };
    let mut frames = 0;
    for run in golden["runs"].as_array().unwrap() {
        let mut book = Book::new(&run["snapshot"]).unwrap();
        same(book.frame(1), &run["start"]);
        for (i, step) in run["steps"].as_array().unwrap().iter().enumerate() {
            let outcome = book.diff(&step["event"]);
            if let Some(error) = step.get("error") {
                assert_eq!(message(outcome), error.as_str().unwrap());
                continue;
            }
            assert_eq!(outcome.unwrap(), step["applied"]);
            assert_eq!(book.near_edge(), step["edge"]);
            same(book.frame(i as i64), &step["frame"]);
            frames += 1;
        }
    }
    assert_eq!(frames, 112);
    for case in golden["trades"].as_array().unwrap() {
        let row =
            json!({"T": 5, "t": 6, "p": case["price"], "q": case["size"], "m": case["maker"]});
        match trade_row(&row, ["T", "t", "p", "q", "m"]) {
            Ok(trade) => assert_eq!(
                json!([trade.ms, trade.id, trade.exact, trade.signed]),
                case["want"],
                "{case}"
            ),
            Err(error) => assert_eq!(error.message, case["want"], "{case}"),
        }
    }
}

#[test]
fn frame_matches_archive_format() {
    let frame = Book::new(&snapshot()).unwrap().frame(5);
    assert_eq!(
        serde_json::to_string(&frame).unwrap(),
        r#"{"ms":5,"bid":100.5,"ask":101.0,"low":60,"high":141,"levels":[["B100",300000000],["A101",150000000]]}"#
    );
}

#[test]
fn sequence_range_and_crossed_book() {
    let mut book = Book::new(&snapshot()).unwrap();
    assert!(!book
        .diff(&depth(90, 100, json!([["100.50", "9"]])))
        .unwrap());
    assert!(book
        .diff(&depth(99, 102, json!([["100.50", "0"]])))
        .unwrap());
    assert_eq!((book.bid, book.seq), (100.1, 102));
    assert_eq!(
        message(book.diff(&depth(104, 105, json!([])))),
        "深度序號中斷"
    );
    book.diff(&depth(103, 103, json!([["500", "1"]]))).unwrap();
    assert_eq!(book.bid, 100.1);
    assert_eq!(
        message(book.diff(&depth(104, 104, json!([["150", "1"]])))),
        "報價交叉"
    );
    assert_eq!(
        message(Book::new(&json!({"lastUpdateId": 1, "bids": [], "asks": []})).map(|_| ())),
        "快照無效"
    );
}

#[test]
fn near_edge() {
    let mut book = Book::new(&snapshot()).unwrap();
    assert!(!book.near_edge());
    book.diff(&depth(101, 101, json!([["100.50", "0"], ["100.10", "0"]])))
        .unwrap();
    assert!(book.near_edge());
}

#[derive(Clone)]
enum Step {
    Send(Value),
    Wait(Duration),
    Fail,
}
use Step::{Fail, Send as Msg, Wait};

type Rest = Arc<dyn Fn(&str) -> Result<Value> + std::marker::Send + Sync>;

#[derive(Clone)]
struct Fake {
    sessions: Arc<Mutex<VecDeque<Vec<Step>>>>,
    rest: Rest,
    rest_delay: Duration,
    paths: Arc<Mutex<Vec<String>>>,
    opened: Arc<AtomicUsize>,
    closed: Arc<AtomicUsize>,
}

impl Fake {
    fn new(
        sessions: Vec<Vec<Step>>,
        rest: impl Fn(&str) -> Result<Value> + std::marker::Send + Sync + 'static,
    ) -> Self {
        Self {
            sessions: Arc::new(Mutex::new(sessions.into())),
            rest: Arc::new(rest),
            rest_delay: Duration::ZERO,
            paths: Arc::default(),
            opened: Arc::default(),
            closed: Arc::default(),
        }
    }

    fn count(&self, prefix: &str) -> usize {
        self.paths
            .lock()
            .unwrap()
            .iter()
            .filter(|path| path.starts_with(prefix))
            .count()
    }
}

struct FakeSocket {
    steps: VecDeque<Step>,
    until: Option<Instant>,
    closed: Arc<AtomicUsize>,
}

impl Socket for FakeSocket {
    async fn recv(&mut self) -> Result<Value> {
        if let Some(Wait(delay)) = self.steps.front() {
            let until = *self.until.get_or_insert(Instant::now() + *delay);
            sleep_until(until).await;
            self.steps.pop_front();
            self.until = None;
        }
        match self.steps.pop_front() {
            Some(Msg(mut event)) => {
                event["E"] = now_ms().into();
                Ok(event)
            }
            Some(_) => Err(FeedError::lost()),
            None => pending().await,
        }
    }

    async fn close(self) {
        self.closed.fetch_add(1, SeqCst);
    }
}

impl Transport for Fake {
    type Socket = FakeSocket;

    async fn connect(&self, _: &'static str) -> Result<FakeSocket> {
        self.opened.fetch_add(1, SeqCst);
        let steps = self
            .sessions
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_default();
        Ok(FakeSocket {
            steps: steps.into(),
            until: None,
            closed: self.closed.clone(),
        })
    }

    fn fetch(&self, path: String) -> Fetch {
        self.paths.lock().unwrap().push(path.clone());
        let (rest, delay) = (self.rest.clone(), self.rest_delay);
        Box::pin(async move {
            sleep(delay).await;
            rest(&path)
        })
    }
}

fn rest(
    ids: &'static [i64],
) -> impl Fn(&str) -> Result<Value> + std::marker::Send + Sync + 'static {
    move |path| {
        Ok(if path.starts_with("depth?") {
            snapshot()
        } else {
            rest_trades(ids)
        })
    }
}

struct Run {
    fake: Fake,
    events: Arc<Mutex<Vec<(Duration, Event)>>>,
    halt: watch::Sender<bool>,
    task: tokio::task::JoinHandle<()>,
}

impl Run {
    fn new(fake: Fake) -> Self {
        Self::resume(fake, None)
    }

    fn resume(fake: Fake, last: Option<Mark>) -> Self {
        let events = Arc::new(Mutex::new(Vec::new()));
        let (halt, stop) = Stop::channel();
        let (log, started) = (events.clone(), Instant::now());
        let emit = move |event| log.lock().unwrap().push((started.elapsed(), event));
        let task = tokio::spawn(stream(SYMBOLS[0], fake.clone(), emit, stop, last));
        Self {
            fake,
            events,
            halt,
            task,
        }
    }

    fn all<T>(&self, pick: impl Fn(&Event) -> Option<T>) -> Vec<T> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter_map(|(_, event)| pick(event))
            .collect()
    }

    fn states(&self) -> Vec<&'static str> {
        self.all(|event| match event {
            Event::Status { state, .. } => Some(*state),
            _ => None,
        })
    }

    fn messages(&self) -> Vec<String> {
        self.all(|event| match event {
            Event::Status { message, .. } => Some(message.clone()),
            _ => None,
        })
    }

    fn ids(&self) -> Vec<i64> {
        self.all(|event| match event {
            Event::Trade(trade) => Some(trade.id),
            _ => None,
        })
    }

    fn frames(&self) -> usize {
        self.all(|event| matches!(event, Event::Frame(_)).then_some(()))
            .len()
    }

    fn times(&self, wanted: &str) -> Vec<f64> {
        let events = self.events.lock().unwrap();
        let of = |event: &Event| matches!(event, Event::Status { state, .. } if *state == wanted);
        events
            .iter()
            .filter(|(_, event)| of(event))
            .map(|(at, _)| at.as_secs_f64())
            .collect()
    }

    async fn until(&self, condition: impl Fn(&Self) -> bool) {
        for _ in 0..40_000 {
            if condition(self) {
                return;
            }
            sleep(Duration::from_millis(5)).await;
        }
        panic!("condition not met: {:?}", self.messages());
    }

    /// Stop must interrupt sockets, requests and backoff at once.
    async fn finish(self) -> Fake {
        let asked = Instant::now();
        self.halt.send(true).unwrap();
        self.task.await.unwrap();
        assert!(asked.elapsed() < Duration::from_millis(10));
        self.fake
    }
}

fn live(run: &Run) -> bool {
    run.states().last() == Some(&"live")
}

#[tokio::test(start_paused = true)]
async fn sync_emits_trades_frame_and_live() {
    let run = Run::new(Fake::new(
        vec![vec![
            Msg(trade(10, false)),
            Msg(depth(101, 101, json!([]))),
            Msg(trade(11, true)),
        ]],
        rest(&[8, 9, 10]),
    ));
    run.until(|run| live(run) && run.ids().len() == 5).await;
    let mut ids = run.ids();
    ids.sort();
    assert_eq!(ids, [8, 9, 10, 10, 11]);
    assert_eq!(run.frames(), 1);
    assert_eq!(run.states(), ["connecting", "live"]);
    let signed = run.all(|event| match event {
        Event::Trade(trade) => Some((trade.id, trade.signed)),
        _ => None,
    });
    assert!(
        signed.contains(&(8, -50_000_000))
            && signed.contains(&(10, 3))
            && signed.contains(&(11, -3))
    );
    let fake = run.finish().await;
    assert_eq!((fake.opened.load(SeqCst), fake.closed.load(SeqCst)), (1, 1));
}

#[tokio::test(start_paused = true)]
async fn trade_gap_reconnects_and_backfills_again() {
    let first = vec![
        Msg(depth(101, 101, json!([]))),
        Msg(trade(10, false)),
        Msg(trade(12, false)),
    ];
    let run = Run::new(Fake::new(
        vec![first, vec![Msg(depth(101, 101, json!([])))]],
        rest(&[8, 9, 10]),
    ));
    run.until(|run| run.times("connecting").len() == 2 && live(run))
        .await;
    assert!(run
        .messages()
        .contains(&"成交序號中斷 · 將重新同步".to_owned()));
    assert!(!run.ids().contains(&12));
    let fake = run.finish().await;
    assert_eq!(fake.count("trades?symbol=BTCUSDT&limit=1000"), 2);
    assert_eq!((fake.opened.load(SeqCst), fake.closed.load(SeqCst)), (2, 2));
}

#[tokio::test(start_paused = true)]
async fn long_outage_reports_gap() {
    let answers = Mutex::new(VecDeque::from([[8, 9], [50, 51]]));
    let run = Run::new(Fake::new(
        vec![
            vec![
                Msg(depth(101, 101, json!([]))),
                Wait(Duration::from_millis(50)),
                Fail,
            ],
            vec![Msg(depth(101, 101, json!([])))],
        ],
        move |path| {
            Ok(if path.starts_with("depth?") {
                snapshot()
            } else {
                rest_trades(&answers.lock().unwrap().pop_front().unwrap())
            })
        },
    ));
    run.until(|run| {
        run.messages()
            .last()
            .is_some_and(|message| message.contains("缺口"))
    })
    .await;
    assert!(run.messages().contains(&"連線中斷 · 將重新同步".to_owned()));
    run.finish().await;
}

/// One session per list of REST answers. Each ends after 50 ms, except the last.
fn outage(answers: Vec<Vec<i64>>, sockets: Vec<Vec<Step>>) -> Fake {
    let answers = Mutex::new(VecDeque::from(answers));
    Fake::new(sockets, move |path| {
        Ok(if path.starts_with("depth?") {
            snapshot()
        } else {
            rest_trades(&answers.lock().unwrap().pop_front().unwrap_or_default())
        })
    })
}

fn broken() -> Vec<Step> {
    vec![
        Msg(depth(101, 101, json!([]))),
        Wait(Duration::from_millis(50)),
        Fail,
    ]
}

fn live_messages(run: &Run) -> Vec<String> {
    let mut messages = run.messages();
    messages.retain(|message| message.starts_with("接收中"));
    messages
}

#[tokio::test(start_paused = true)]
async fn short_outage_is_filled_without_a_gap() {
    let run = Run::new(outage(
        vec![vec![8, 9], vec![9, 10, 11]],
        vec![broken(), vec![Msg(depth(101, 101, json!([])))]],
    ));
    run.until(|run| live_messages(run).len() == 2).await;
    assert_eq!(live_messages(&run), ["接收中", "接收中"]);
    run.finish().await;
}

#[tokio::test(start_paused = true)]
async fn gap_keeps_its_bounds_after_the_next_reconnect() {
    let run = Run::new(outage(
        vec![vec![8, 9], vec![50, 51], vec![51, 52]],
        vec![broken(), broken(), vec![Msg(depth(101, 101, json!([])))]],
    ));
    run.until(|run| live_messages(run).len() == 3).await;
    let messages = live_messages(&run);
    assert!(messages[1].contains("缺 40 筆 · 01-01 00:00:01 – 01-01 00:00:01 UTC"));
    assert!(messages[1].contains("深度不可恢復"));
    assert_eq!(messages[1], messages[2]);
    run.finish().await;
}

#[tokio::test(start_paused = true)]
async fn socket_trades_before_a_failed_backfill_do_not_hide_the_gap() {
    // The second session sees trade 60, then drops before any REST answer connects to it.
    let mut fake = outage(
        vec![vec![8, 9], vec![58, 59, 60]], // An answer is only used once it is delivered.
        vec![
            broken(),
            vec![Msg(trade(60, false)), Wait(Duration::from_millis(5)), Fail],
            vec![Msg(depth(101, 101, json!([])))],
        ],
    );
    fake.rest_delay = Duration::from_millis(20);
    let run = Run::new(fake);
    run.until(|run| live_messages(run).len() == 2).await;
    assert!(live_messages(&run)[1].contains("缺 48 筆"));
    run.finish().await;
}

#[tokio::test(start_paused = true)]
async fn restart_across_midnight_reports_the_gap_from_the_stored_trade() {
    // rest_trades stamps id N at 1000+N ms, so the stored trade is on the previous UTC day.
    let stored = Mark { id: 7, ms: -5000 };
    let run = Run::resume(
        outage(
            vec![vec![20, 21]],
            vec![vec![Msg(depth(101, 101, json!([])))]],
        ),
        Some(stored),
    );
    run.until(live).await;
    assert!(live_messages(&run)[0].contains("缺 12 筆 · 12-31 23:59:55 – 01-01 00:00:01 UTC"));
    run.finish().await;

    let run = Run::resume(
        outage(
            vec![vec![8, 9]],
            vec![vec![Msg(depth(101, 101, json!([])))]],
        ),
        Some(stored),
    );
    run.until(live).await;
    assert_eq!(live_messages(&run), ["接收中"]);
    run.finish().await;
}

#[tokio::test(start_paused = true)]
async fn stale_answers_are_fetched_again() {
    let (books, trades) = (AtomicUsize::new(0), AtomicUsize::new(0));
    let mut fake = Fake::new(
        vec![vec![Msg(trade(12, false)), Msg(depth(101, 101, json!([])))]],
        move |path| {
            Ok(if path.starts_with("depth?") {
                let mut book = snapshot();
                if books.fetch_add(1, SeqCst) == 0 {
                    book["lastUpdateId"] = 50.into();
                }
                book
            } else if trades.fetch_add(1, SeqCst) == 0 {
                rest_trades(&[8, 9])
            } else {
                rest_trades(&[10, 11])
            })
        },
    );
    fake.rest_delay = Duration::from_millis(20); // The socket trade arrives first.
    let run = Run::new(fake);
    run.until(live).await;
    assert_eq!(run.states(), ["connecting", "live"]);
    assert_eq!(run.ids(), [12, 8, 9, 10, 11]);
    let fake = run.finish().await;
    assert_eq!((fake.count("depth?"), fake.count("trades?")), (2, 2));
}

#[tokio::test(start_paused = true)]
async fn stale_answers_fail_after_three_tries() {
    let mut fake = Fake::new(vec![vec![Msg(trade(12, false))]], rest(&[8, 9]));
    fake.rest_delay = Duration::from_millis(20);
    let run = Run::new(fake);
    run.until(|run| run.states().contains(&"retrying")).await;
    assert_eq!(run.messages()[1], "近期回補未銜接 · 將重新同步");
    assert_eq!(run.finish().await.count("trades?"), 3);

    let old = |path: &str| {
        Ok(if path.starts_with("depth?") {
            json!({"lastUpdateId": 50})
        } else {
            json!([])
        })
    };
    let run = Run::new(Fake::new(vec![vec![Msg(depth(101, 101, json!([])))]], old));
    run.until(|run| run.states().contains(&"retrying")).await;
    assert_eq!(run.messages()[1], "快照過舊 · 將重新同步");
    assert_eq!(run.finish().await.count("depth?"), 3);
}

#[test]
fn first_socket_trade_after_stale_backfill() {
    let (emit, mut memory) = (|_| {}, Memory::default());
    let mut session = Session::new(SYMBOLS[0], &emit, &mut memory);
    assert!(session.backfill(&rest_trades(&[8, 9, 10])).unwrap());
    assert_eq!(
        message(session.socket_trade(&trade(12, false))),
        "近期回補未銜接"
    );
}

#[test]
fn rejects_foreign_or_delayed_events() {
    let (emit, mut memory) = (|_| {}, Memory::default());
    let mut session = Session::new(SYMBOLS[0], &emit, &mut memory);
    let event = trade(1, false);
    let at = event["E"].as_i64().unwrap();
    let mut foreign = event.clone();
    foreign["s"] = "ETHUSDT".into();
    assert_eq!(message(session.receive(foreign, at)), "商品或事件時間異常");
    assert_eq!(
        message(session.receive(event.clone(), at + 15_001)),
        "商品或事件時間異常"
    );
    session.receive(event, at + 15_000).unwrap();
    assert_eq!(session.trade_id, Some(1));
}

#[tokio::test(start_paused = true)]
async fn silence_times_out_and_backs_off() {
    let run = Run::new(Fake::new(vec![], rest(&[8])));
    run.until(|run| run.times("retrying").len() == 3).await;
    let (failed, tried) = (run.times("retrying"), run.times("connecting"));
    for (i, (failed, tried)) in failed.iter().zip(&tried).enumerate() {
        assert!((failed - tried - 12.0).abs() < 0.1, "sync timeout {i}");
    }
    assert!((tried[1] - failed[0] - 1.5).abs() < 0.1 && (tried[2] - failed[1] - 3.0).abs() < 0.1);
    assert_eq!(run.messages()[1], "行情過期 · 將重新同步");
    run.finish().await;

    // Trades alone do not keep a session alive once the book is synced.
    let mut steps = vec![Msg(depth(101, 101, json!([])))];
    steps.extend((11..40).flat_map(|id| [Wait(Duration::from_millis(500)), Msg(trade(id, false))]));
    let run = Run::new(Fake::new(vec![steps], rest(&[10])));
    run.until(|run| run.states().contains(&"retrying")).await;
    assert!((run.times("retrying")[0] - 5.0).abs() < 0.1);
    run.finish().await;
}

#[tokio::test(start_paused = true)]
async fn rate_limit_delays_the_next_attempt() {
    let run = Run::new(Fake::new(vec![], |_| {
        Err(FeedError {
            message: "REST HTTP 429".into(),
            retry_after: 60,
        })
    }));
    run.until(|run| run.times("connecting").len() == 2).await;
    assert_eq!(run.messages()[1], "REST HTTP 429 · 將重新同步");
    assert!(run.times("connecting")[1] - run.times("retrying")[0] >= 60.0);
    run.finish().await;
}

#[tokio::test(start_paused = true)]
async fn one_frame_per_second_and_range_refresh() {
    // Ten depth events a second for 31 s. The bid then sits at the edge of the snapshot's range.
    let mut steps = vec![Msg(depth(
        101,
        101,
        json!([["100.50", "0"], ["100.10", "0"]]),
    ))];
    steps.extend((102..412).flat_map(|n| {
        [
            Wait(Duration::from_millis(100)),
            Msg(depth(n, n, json!([]))),
        ]
    }));
    let run = Run::new(Fake::new(vec![steps], rest(&[8])));
    run.until(|run| run.states().contains(&"retrying")).await;
    assert_eq!(run.messages()[2], "更新快照範圍 · 將重新同步");
    let failed = run.times("retrying")[0];
    assert!((failed - 30.0).abs() < 0.2, "{failed}");
    assert!((29..=31).contains(&run.frames()), "{}", run.frames());
    run.finish().await;
}

#[tokio::test]
async fn preset_stop() {
    let (halt, stop) = Stop::channel();
    halt.send(true).unwrap();
    let fake = Fake::new(vec![], rest(&[]));
    stream(
        SYMBOLS[1],
        fake.clone(),
        |event| panic!("{event:?}"),
        stop,
        None,
    )
    .await;
    assert_eq!(fake.opened.load(SeqCst), 0);
}
