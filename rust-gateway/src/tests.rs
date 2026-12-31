use super::{contract, feed::*, fixture, network::endpoint, pb::*, Args};
use clap::Parser;
use prost::Message;
use serde_json::json;
fn book() -> Feed {
    let mut f = Feed::default();
    let packets = f.open("H7", 0);
    assert_eq!(packets.len(), 2);
    for packet in packets {
        assert_eq!(unpack(&packet).unwrap().0, 100);
    }
    f
}
fn depth(q: u64) -> Vec<u8> {
    encode(OrderBook {
        template_id: 156,
        symbol: Some("ESH7".into()),
        exchange: Some("CME".into()),
        update_type: Some(3),
        bid_price: vec![100.],
        bid_size: vec![100],
        bid_size_64: vec![q],
        ..Default::default()
    })
}
fn change(seq: u64, q: u64) -> Vec<u8> {
    encode(DepthByOrder {
        template_id: 160,
        symbol: Some("ESH7".into()),
        exchange: Some("CME".into()),
        depth_price: vec![100.],
        update_type: vec![2],
        exchange_order_id: vec!["test-oid".into()],
        depth_size_64: vec![q],
        sequence_number: Some(seq),
        ..Default::default()
    })
}
#[test]
fn snapshot_race_backward_sequence_and_late_reply() {
    let mut f = book();
    f.accept(&depth(10), 1.).unwrap();
    let sent = f.reconcile(1.);
    assert_eq!(
        sent.iter()
            .map(|p| unpack(p).unwrap().0)
            .collect::<Vec<_>>(),
        [117, 115]
    );
    let req = RequestDepthByOrderSnapshot::decode(&sent[1][4..]).unwrap();
    let ack = encode(ResponseDepthByOrderUpdates {
        template_id: 118,
        user_msg: req.user_msg.clone(),
        rp_code: vec!["0".into()],
    });
    f.accept(&ack, 1.).unwrap();
    f.accept(&change(2, 9), 1.).unwrap();
    f.accept(&change(3, 7), 1.).unwrap();
    let snapshot = encode(ResponseDepthByOrderSnapshot {
        template_id: 116,
        symbol: req.symbol,
        exchange: req.exchange,
        depth_price: req.depth_price,
        depth_side: Some(1),
        depth_size_64: vec![10],
        depth_order_priority: vec![u64::MAX],
        exchange_order_id: vec!["test-oid".into()],
        sequence_number: Some(2),
        user_msg: req.user_msg,
        rp_code: vec!["0".into()],
        ..Default::default()
    });
    f.accept(&snapshot, 2.).unwrap();
    assert_eq!(
        f.0["ESH7"].view(0)["rows"],
        json!([[400, "B", 10, null, null]])
    );
    f.accept(&depth(7), 2.).unwrap();
    assert_eq!(f.0["ESH7"].view(0)["rows"], json!([[400, "B", 7, 1, [7]]]));
    let sent = f.accept(&change(1, 6), 2.).unwrap();
    assert_eq!(
        RequestDepthByOrderUpdates::decode(&sent[0][4..])
            .unwrap()
            .request,
        Some(2)
    );
    assert_eq!(f.reconcile(6.).len(), 2);
    f.accept(&ack, 6.).unwrap();
    f.accept(&snapshot, 6.).unwrap();
    assert_eq!(
        f.0["ESH7"].view(0)["rows"],
        json!([[400, "B", 7, null, null]])
    );
}
#[test]
fn missing_aggressor_and_wide_zero() {
    let mut f = book();
    let mut t = LastTrade {
        template_id: 150,
        symbol: Some("NQH7".into()),
        exchange: Some("CME".into()),
        trade_price: Some(123.25),
        presence_bits: Some(1),
        ssboe: Some(123),
        trade_size: Some(99),
        trade_size_64: Some(0),
        ..Default::default()
    };
    f.accept(&encode(t.clone()), 1.).unwrap();
    t.trade_size_64 = Some(7);
    f.accept(&encode(t), 1.).unwrap();
    assert_eq!(
        f.0["NQH7"].view(0)["ticks"],
        json!([[1, 123000, 493, 7, "N"]])
    );
    assert_eq!(f.0["ESH7"].view(0)["ticks"], json!([]));
    assert_eq!(f.0["NQH7"].view(1)["ticks"], json!([]));
    f.accept(&depth(0), 2.).unwrap();
    assert_eq!(f.0["ESH7"].view(0)["rows"], json!([]));
}
#[test]
fn invalid_frames_fail_closed() {
    for b in [
        vec![],
        vec![0; 4],
        vec![0, 0, 0, 1, 0],
        vec![0, 0, 0, 2, 0],
        encode(ForcedLogout { template_id: 77 }),
    ] {
        assert!(unpack(&b).is_err())
    }
    assert!(book().accept(&depth(u64::MAX), 0.).is_err());
}
#[test]
fn host_and_paper_guards() {
    for host in [
        "example.com",
        "a.rithmic.com:9999",
        "a.rithmic.com/",
        "x@y.rithmic.com",
        "a.b.rithmic.com",
        "-a.rithmic.com",
    ] {
        assert!(endpoint(host).is_err());
    }
    assert!(endpoint("rituz00100.rithmic.com").is_ok());
    for s in ["H", "NQH7", "F7", "H123", "H1X", "H."] {
        assert!(!contract(s, 2))
    }
    assert!(
        Args::parse_from(["cme", "live", "--contract", "H7", "--login", "paper"])
            .validate()
            .is_err()
    );
    assert!(Args::parse_from(["cme", "live", "--contract", "h7"])
        .validate()
        .is_ok());
}
#[test]
fn audit_is_bounded_and_local_only() {
    for (window, duration, valid) in [
        ("10", "139", false),
        ("10", "140", true),
        ("9", "140", false),
        ("600", "100800", true),
        ("601", "100800", false),
        ("60", "100801", false),
    ] {
        let mut args = Args::parse_from([
            "cme",
            "atas",
            "--contract",
            "H7",
            "--audit",
            "--seconds",
            window,
            "--session-seconds",
            duration,
        ]);
        assert_eq!(args.validate().is_ok(), valid);
    }
    assert!(Args::try_parse_from(["cme", "atas", "--session-seconds", "600"]).is_err());
    for (mode, seconds, ok) in [
        ("atas", "0", false),
        ("atas", "1", true),
        ("atas", "900", true),
        ("atas", "901", false),
        ("live", "60", false),
        ("ui-test", "60", false),
    ] {
        let mut args = Args::parse_from([
            "cme",
            mode,
            "--contract",
            "H7",
            "--audit",
            "--seconds",
            seconds,
        ]);
        assert_eq!(args.validate().is_ok(), ok);
    }
}
#[test]
fn browser_fixture_excludes_ids_and_reopens_cleanly() {
    let mut f = book();
    fixture::populate(&mut f).unwrap();
    for m in f.0.values() {
        let v = m.view(0);
        assert_eq!(v["rows"].as_array().unwrap().len(), 28);
        assert!(v["rows"].as_array().unwrap().iter().all(|r| r[3] == 1));
        assert!(!v.to_string().contains("fixture-"));
    }
    f.open("H7", 0);
    assert_eq!(f.0["ESH7"].view(0)["rows"], json!([]));
}

/// Optional cross-language oracle. Runs only against deterministic fixture frames.
#[test]
#[ignore = "requires the legacy Python test environment and licensed descriptors"]
fn python_wire_parity() {
    let output = std::process::Command::new("./.venv/bin/python")
        .current_dir("..")
        .args(["-E", "-s", "oracle_frames.py"])
        .output()
        .unwrap();
    assert!(output.status.success());
    let mut f = book();
    let mut count = 0;
    for line in output
        .stdout
        .split(|&b| b == b'\n')
        .filter(|s| !s.is_empty())
    {
        let (at, raw, cursor, sent, view): (f64, Vec<u8>, u64, Vec<i32>, serde_json::Value) =
            serde_json::from_slice(line).unwrap();
        let commands = if raw.is_empty() {
            f.reconcile(at)
        } else {
            f.accept(&raw, at).unwrap()
        };
        assert_eq!(
            commands
                .iter()
                .map(|packet| unpack(packet).unwrap().0)
                .collect::<Vec<_>>(),
            sent
        );
        assert_eq!(f.0["ESH7"].view(cursor), view, "frame {count}");
        count += 1;
    }
    println!("Compared {count} frames and timer steps with the Python reference");
    assert!(count > 2500);
}
