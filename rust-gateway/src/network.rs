use crate::{
    feed::{encode, unpack, Packets},
    pb::*,
    Args, Result, INVALID,
};
use futures_util::{SinkExt, StreamExt};
use prost::Message as _;
use std::io::IsTerminal;
use tokio::{
    net::TcpStream,
    time::{timeout, Duration},
};
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::{protocol::WebSocketConfig, Message},
    MaybeTlsStream, WebSocketStream,
};
use zeroize::Zeroizing;

pub const NETWORK: &str = "行情通道中斷";
pub type Wire = WebSocketStream<MaybeTlsStream<TcpStream>>;
pub type Login = Zeroizing<Vec<u8>>;
pub fn endpoint(host: &str) -> Result<String> {
    let name = host.strip_suffix(".rithmic.com").ok_or(INVALID)?;
    if name.is_empty()
        || name.len() > 63
        || name.starts_with('-')
        || name.ends_with('-')
        || !name
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
    {
        return Err("請使用 Rithmic 閘道主機名稱");
    }
    Ok(format!("wss://{host}:443/"))
}
async fn open(host: &str) -> Result<Wire> {
    let cfg = WebSocketConfig::default()
        .max_message_size(Some(4 << 20))
        .max_frame_size(Some(4 << 20));
    let (ws, response) = timeout(
        Duration::from_secs(10),
        connect_async_with_config(endpoint(host)?, Some(cfg), true),
    )
    .await
    .map_err(|_| NETWORK)?
    .map_err(|_| NETWORK)?;
    if response.status() != 101 {
        return Err(INVALID);
    }
    Ok(ws)
}
pub async fn send(ws: &mut Wire, packet: Vec<u8>) -> Result<()> {
    timeout(
        Duration::from_secs(5),
        ws.send(Message::Binary(packet.into())),
    )
    .await
    .map_err(|_| NETWORK)?
    .map_err(|_| NETWORK)
}
pub async fn dispatch(ws: &mut Wire, packets: Packets) -> Result<()> {
    for packet in packets {
        send(ws, packet).await?;
    }
    Ok(())
}
pub async fn recv(ws: &mut Wire) -> Result<Vec<u8>> {
    loop {
        match ws.next().await.ok_or(NETWORK)?.map_err(|_| NETWORK)? {
            Message::Binary(bytes) => return Ok(bytes.to_vec()),
            Message::Ping(_) | Message::Pong(_) => continue,
            Message::Close(_) => return Err(NETWORK),
            _ => return Err(INVALID),
        }
    }
}
async fn reply<T: prost::Message + Default>(ws: &mut Wire, id: i32) -> Result<T> {
    let raw = timeout(Duration::from_secs(10), recv(ws))
        .await
        .map_err(|_| NETWORK)??;
    let (kind, data) = unpack(&raw)?;
    if kind != id {
        return Err(INVALID);
    }
    T::decode(data).map_err(|_| INVALID)
}
pub async fn discover(args: &Args) -> Result<()> {
    let mut ws = open(&args.host).await?;
    send(
        &mut ws,
        encode(RequestRithmicSystemInfo {
            template_id: 16,
            user_msg: vec!["CME Monitor".into()],
        }),
    )
    .await?;
    let m: ResponseRithmicSystemInfo = reply(&mut ws, 17).await?;
    let _ = timeout(Duration::from_secs(1), ws.close(None)).await;
    if m.rp_code.first().is_none_or(|s| s != "0")
        || !m.system_name.iter().any(|s| s == args.system())
    {
        return Err("閘道沒有提供指定系統，未送出登入資料");
    }
    Ok(())
}
pub fn credentials(args: &Args) -> Result<Login> {
    if !std::io::stdin().is_terminal() {
        return Err("請在終端機以隱藏輸入方式登入");
    }
    let read = |prompt| -> Result<Zeroizing<String>> {
        let value = Zeroizing::new(rpassword::prompt_password(prompt).map_err(|_| "無法讀取輸入")?);
        if value.is_empty() || value.contains(['\r', '\n', '\0']) {
            return Err("輸入無效");
        }
        Ok(value)
    };
    let mut user = read("Rithmic user (hidden): ")?;
    let mut password = read("Rithmic password (hidden): ")?;
    let mut m = RequestLogin {
        template_id: 10,
        template_version: Some("5.55".into()),
        user: Some(std::mem::take(&mut user)),
        password: Some(std::mem::take(&mut password)),
        app_name: Some(args.app.clone()),
        app_version: Some("0.1.0".into()),
        system_name: Some(args.system().into()),
        infra_type: Some(1),
        aggregated_quotes: Some(false),
        ..Default::default()
    };
    let mut raw = Zeroizing::new(Vec::with_capacity(m.encoded_len() + 4));
    raw.extend_from_slice(&(m.encoded_len() as u32).to_be_bytes());
    m.encode(&mut *raw).map_err(|_| INVALID)?;
    *user = m.user.take().unwrap();
    *password = m.password.take().unwrap();
    Ok(raw)
}
pub async fn login(args: &Args, credentials: &Login) -> Result<(Wire, Duration)> {
    let mut ws = open(&args.host).await?;
    send(&mut ws, credentials.to_vec()).await?;
    let m: ResponseLogin = reply(&mut ws, 11).await?;
    if m.rp_code.first().is_none_or(|s| s != "0") {
        return Err("登入未通過，停止重試");
    }
    let h = m.heartbeat_interval.unwrap_or(10.);
    if !h.is_finite() {
        return Err(INVALID);
    }
    send(&mut ws, heartbeat()).await?;
    Ok((ws, Duration::from_secs_f64((h / 2.).clamp(0.5, 5.))))
}
pub fn heartbeat() -> Vec<u8> {
    encode(RequestHeartbeat {
        template_id: 18,
        ..Default::default()
    })
}
pub async fn logout(ws: &mut Wire) {
    let _ = timeout(Duration::from_secs(2), async {
        let _ = send(
            ws,
            encode(RequestLogout {
                template_id: 12,
                ..Default::default()
            }),
        )
        .await;
        let _ = ws.close(None).await;
    })
    .await;
}
