//! Opt-in, synthetic only. No provider login, recording, or browser URL on stdout.
use super::*;
use crate::{
    feed::encode,
    pb::{LastTrade, OrderBook},
};
use clap::Parser;
use std::io::{BufRead, BufReader};

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires a packed local desk, Chrome and playwright-core"]
async fn synthetic_desk_soak() {
    let cycles = std::env::var("CME_SOAK_CYCLES")
        .unwrap_or_default()
        .parse::<usize>()
        .unwrap_or(1)
        .clamp(1, 100000);
    let args = Args::parse_from(["test", "ui-test", "--contract", "H7"]);
    let html = std::fs::read_to_string("../.local-data/rithmic.html").unwrap();
    let (listener, a) = create(args, html).await.unwrap();
    let app = router(a.clone());
    let service = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let memory = tokio::spawn(push::memory(a.clone()));
    let mut child = Command::new("node")
        .arg("../replay/desk-soak.cjs")
        .arg(cycles.to_string())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    write!(
        child.stdin.take().unwrap(),
        "http://{}/#{}",
        a.host,
        a.token
    )
    .unwrap();
    let mut output = BufReader::new(child.stdout.take().unwrap()).lines();
    let mut ready = || assert_eq!(output.next().unwrap().unwrap(), "ready");
    let depth = |kind, n| {
        encode(OrderBook {
            template_id: 156,
            exchange: Some("CME".into()),
            symbol: Some("ESH7".into()),
            update_type: Some(kind),
            bid_price: vec![100.],
            bid_size: vec![n],
            ask_price: vec![100.25],
            ask_size: vec![5],
            ..Default::default()
        })
    };
    let tick = |side| {
        encode(LastTrade {
            template_id: 150,
            exchange: Some("CME".into()),
            symbol: Some("ESH7".into()),
            trade_price: Some(100.),
            trade_size: Some(side),
            aggressor: Some(side),
            presence_bits: Some(1),
            ssboe: Some(now() as i32),
            ..Default::default()
        })
    };
    let packets = [depth(7, 99), tick(1), tick(2), depth(7, 4)];
    for _ in 0..cycles {
        for (phase, width) in [
            ("normal", 8),
            ("burst", 160),
            ("slow", 40),
            ("reconnect", 40),
        ] {
            ready();
            {
                let mut s = a.session.lock().unwrap();
                s.clear(phase);
                s.feed.open("H7", 0);
                s.feed.accept(&depth(3, 4), now()).unwrap();
            }
            ready(); // every client has seen the initial image
            for i in 0..3200 {
                let received = Instant::now();
                {
                    let mut s = a.session.lock().unwrap();
                    let acquired = Instant::now();
                    s.feed.accept(&packets[i % 4], now()).unwrap();
                    s.stats.timed(received, acquired);
                }
                if (i + 1) % width == 0 {
                    time::sleep(Duration::from_millis(3)).await;
                }
            }
            let mut s = a.session.lock().unwrap();
            s.status = "drain";
            s.stats.rev += 1;
        }
    }
    for line in output {
        println!("{}", line.unwrap())
    }
    assert!(child.wait().unwrap().success());
    service.abort();
    memory.abort();
}
