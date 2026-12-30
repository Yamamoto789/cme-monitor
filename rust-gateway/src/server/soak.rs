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
    run_soak(cycles, 0).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "continuous synthetic desk soak with a local Chrome session"]
async fn continuous_desk_soak() {
    let setting = |key, default| {
        std::env::var(key)
            .map(|v| v.parse::<usize>().unwrap())
            .unwrap_or(default)
    };
    let rounds = setting("CME_SOAK_ROUNDS", 3);
    let unit = setting("CME_SOAK_UNIT_SECONDS", 20);
    assert!((1..=10000).contains(&rounds) && (2..=60).contains(&unit));
    run_soak(rounds, unit).await;
}

async fn run_soak(cycles: usize, unit: usize) {
    let args = Args::parse_from(["test", "ui-test", "--contract", "H7"]);
    let html = std::fs::read_to_string("../.local-data/rithmic.html").unwrap();
    let (listener, a) = create(args, html).await.unwrap();
    let app = router(a.clone());
    let service = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let memory = tokio::spawn(push::memory(a.clone()));
    let mut child = Command::new("node")
        .arg(if unit == 0 {
            "../replay/desk-soak.cjs"
        } else {
            "../replay/continuous-soak.cjs"
        })
        .arg(cycles.to_string())
        .arg(unit.to_string())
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
    let batch = || [depth(7, 99), tick(1), tick(2), depth(7, 4)];
    if unit > 0 {
        continuous(&a, cycles, unit, depth(3, 4), batch, ready).await;
    } else {
        let packets = batch();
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
    }
    for line in output {
        println!("{}", line.unwrap())
    }
    assert!(child.wait().unwrap().success());
    service.abort();
    memory.abort();
}

// Keep the same session and browser alive during the quiet periods as well.
async fn continuous(
    a: &Shared,
    cycles: usize,
    unit: usize,
    baseline: Vec<u8>,
    make_packets: impl Fn() -> [Vec<u8>; 4],
    mut ready: impl FnMut(),
) {
    ready();
    {
        let mut s = a.session.lock().unwrap();
        s.clear("baseline");
        s.feed.open("H7", 0);
        s.feed.accept(&baseline, now()).unwrap();
    }
    ready();
    let start = Instant::now();
    let mut ingress = Vec::with_capacity(unit * 12800);
    let mut waits = Vec::with_capacity(unit * 12800);
    let mut engine = Vec::with_capacity(unit * 12800);
    for round in 1..=cycles {
        // Equal work in each active phase. One epoch, one book, no reset between rounds.
        for (phase, units, groups) in [
            ("normal", 4, 16),
            ("burst", 1, 64),
            ("slow", 2, 32),
            ("reconnect", 2, 32),
        ] {
            let begin = Instant::now();
            let mut worst = Duration::ZERO;
            ingress.clear();
            waits.clear();
            engine.clear();
            for i in 0..units * unit * 50 {
                let deadline = begin + Duration::from_millis(i as u64 * 20);
                time::sleep_until(deadline).await;
                worst = worst.max(deadline.elapsed());
                let packets = make_packets();
                for _ in 0..groups {
                    for packet in &packets {
                        let received = Instant::now();
                        let mut s = a.session.lock().unwrap();
                        let acquired = Instant::now();
                        s.status = phase;
                        s.feed.accept(packet, now()).unwrap();
                        let elapsed = acquired.elapsed();
                        s.stats.timed(received, acquired);
                        drop(s);
                        ingress.push((received - deadline).as_micros() as u64);
                        waits.push((acquired - received).as_micros() as u64);
                        engine.push(elapsed.as_micros() as u64);
                    }
                }
            }
            let end = Instant::now();
            {
                let mut s = a.session.lock().unwrap();
                s.status = "drain";
                s.stats.rev += 1;
            }
            ready(); // browser confirmed final state on the following animation frame
            let drain = end.elapsed().as_millis();
            let pct = |v: &mut [u64]| {
                v.sort_unstable();
                [50, 95, 99].map(|n| v[(n * v.len()).div_ceil(100) - 1])
            };
            let report = json!({
                "round": round,
                "phase": phase,
                "elapsedMs": (end-begin).as_millis(),
                "drainMs": drain,
                "scheduleMaxUs": worst.as_micros(),
                "ingressUs": pct(&mut ingress),
                "lockUs": pct(&mut waits),
                "applyUs": pct(&mut engine),
            });
            eprintln!("{report}");
        }
        {
            let mut s = a.session.lock().unwrap();
            s.status = "idle";
            s.stats.rev += 1;
        }
        time::sleep(Duration::from_secs(unit as u64)).await;
        {
            let mut s = a.session.lock().unwrap();
            s.status = "finish";
            s.stats.rev += 1;
        }
        ready();
        eprintln!(
            "{}",
            json!({"round":round,"elapsedSeconds":start.elapsed().as_secs_f64()})
        );
    }
}
