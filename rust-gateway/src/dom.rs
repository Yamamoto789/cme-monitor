//! Single-use Smart DOM authorization. Only the expiration time enters the page.
use crate::{launch, now, Result};
use serde_json::Value;
use std::{
    io::{IsTerminal, Write},
    time::Duration,
};
use zeroize::Zeroizing;
const ENDPOINT: &str = "https://fapi.binance.com/fapi/v1/historicalTrades?symbol=BTCUSDT&limit=1";
const MARKER: &str = "const deadline=0; /* LOCAL_DOM_DEADLINE */";
const ERROR: &str = "無法確認行情權限";
fn valid(key: &str) -> bool {
    (16..=160).contains(&key.len())
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}
fn trade(data: &[u8]) -> bool {
    let Ok(Value::Array(rows)) = serde_json::from_slice(data) else {
        return false;
    };
    let [t] = rows.as_slice() else { return false };
    t["id"].is_u64()
        && t["time"].is_u64()
        && t["isBuyerMaker"].is_boolean()
        && ["qty", "price"].iter().all(|k| {
            t[k].as_f64()
                .or_else(|| t[k].as_str()?.parse().ok())
                .is_some_and(|n| n.is_finite() && n > 0.)
        })
}
async fn verify(key: &str) -> Result<()> {
    if !valid(key) {
        return Err("API Key 格式錯誤");
    }
    let http = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .timeout(Duration::from_secs(12))
        .https_only(true)
        .build()
        .map_err(|_| ERROR)?;
    if http.get(ENDPOINT).send().await.map_err(|_| ERROR)?.status() != 401 {
        return Err("端點未確認需要授權，未送出 Key");
    }
    let mut header = reqwest::header::HeaderValue::from_str(key).map_err(|_| ERROR)?;
    header.set_sensitive(true);
    let mut response = http
        .get(ENDPOINT)
        .header("X-MBX-APIKEY", header)
        .send()
        .await
        .map_err(|_| ERROR)?;
    if response.status() != 200 {
        return Err(ERROR);
    }
    let mut buf = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| ERROR)? {
        if buf.len() + chunk.len() > 8192 {
            return Err(ERROR);
        }
        buf.extend_from_slice(&chunk);
    }
    if !trade(&buf) {
        return Err(ERROR);
    }
    Ok(())
}
pub async fn run() -> Result<()> {
    if !std::io::stdin().is_terminal() {
        return Err("請從終端機啟動");
    }
    let path = ".local-data/smart-dom.html";
    let html = std::fs::read_to_string(path).map_err(|_| ERROR)?;
    if html.matches(MARKER).count() != 1 {
        return Err("請更新 Smart DOM 模板");
    }
    println!("BTCUSDT Smart DOM · 僅輸入唯讀 API Key，不接受 Secret 或密碼。");
    let key =
        Zeroizing::new(rpassword::prompt_password("API Key（留空使用十檔） ").map_err(|_| ERROR)?);
    if key.is_empty() {
        return launch(path);
    }
    verify(&key).await?;
    drop(key);
    let mut file = tempfile::Builder::new()
        .suffix(".html")
        .tempfile()
        .map_err(|_| ERROR)?;
    let html = html.replace(
        MARKER,
        &format!("const deadline={};", (now() as u64 + 28800) * 1000),
    );
    file.write_all(html.as_bytes()).map_err(|_| ERROR)?;
    launch(file.path().to_str().ok_or(ERROR)?)?;
    println!("頁面有效 8 小時，暫存檔將於 30 秒後清除。");
    tokio::select! {_=tokio::time::sleep(Duration::from_secs(30))=>{},_=tokio::signal::ctrl_c()=>{}}
    Ok(())
}

#[test]
fn verify_dom_shape() {
    assert!(valid("synthetic-public-12345"));
    assert!(!valid("bad value 1234567890"));
    assert!(trade(
        br#"[{"id":1,"time":5,"price":"123.45","qty":"1","isBuyerMaker":false}]"#
    ));
    assert!(!trade(
        br#"[{"id":1,"time":5,"price":"NaN","qty":"0","isBuyerMaker":true}]"#
    ));
    assert!(!trade(b"[]"));
}
