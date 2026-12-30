//! HTTPS and WebSocket access to Binance's public market data hosts.
use std::sync::Arc;
use std::time::Duration;

use futures_util::StreamExt;
use reqwest::{header, Client, Proxy, StatusCode};
use rustls::{ClientConfig, RootCertStore};
use serde_json::Value;
use tokio::time::timeout;
use tokio_tungstenite::tungstenite::handshake::{client::generate_key, derive_accept_key};
use tokio_tungstenite::tungstenite::protocol::{Role, WebSocketConfig};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;

use crate::feed::{FeedError, Fetch, Socket, Transport};

const REST: &str = "https://data-api.binance.vision/api/v3/";
const STREAM: &str = "https://data-stream.binance.vision/stream?streams=";
const OPEN_TIMEOUT: Duration = Duration::from_secs(10);
const CLOSE_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_MESSAGE: usize = 4 << 20;

#[derive(Clone)]
pub struct Binance {
    rest: Arc<str>,
    stream: Arc<str>,
    tls: ClientConfig,
    /// None follows the macOS network settings and proxy environment variables.
    proxy: Option<Proxy>,
}

impl Binance {
    pub fn new() -> Self {
        Self::with(
            REST,
            STREAM,
            webpki_roots::TLS_SERVER_ROOTS.iter().cloned().collect(),
        )
    }

    fn with(rest: &str, stream: &str, roots: RootCertStore) -> Self {
        let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
        let tls = ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .expect("the provider supports the default TLS versions")
            .with_root_certificates(roots)
            .with_no_client_auth();
        Self {
            rest: rest.into(),
            stream: stream.into(),
            tls,
            proxy: None,
        }
    }

    /// A new client per connection picks up changes to the macOS proxy settings.
    fn client(&self) -> reqwest::Result<Client> {
        let builder = match &self.proxy {
            Some(proxy) => Client::builder().no_proxy().proxy(proxy.clone()),
            None => Client::builder(),
        };
        builder
            .tls_backend_preconfigured(self.tls.clone())
            .user_agent(concat!("cme-monitor-recorder/", env!("CARGO_PKG_VERSION")))
            .connect_timeout(OPEN_TIMEOUT)
            .read_timeout(OPEN_TIMEOUT)
            .http1_only()
            .build()
    }

    async fn get(self, path: String) -> Result<Value, FeedError> {
        let offline = |_| FeedError::new("REST 連線失敗");
        let response = self
            .client()
            .map_err(offline)?
            .get(format!("{}{path}", self.rest))
            .header(header::CACHE_CONTROL, "no-store")
            .send()
            .await
            .map_err(offline)?;
        let status = response.status();
        if !status.is_success() {
            let header = response.headers().get(header::RETRY_AFTER);
            let asked = header
                .and_then(|value| value.to_str().ok()?.trim().parse().ok())
                .unwrap_or(0);
            let floor = match status {
                StatusCode::IM_A_TEAPOT | StatusCode::TOO_MANY_REQUESTS => 60,
                _ => 0,
            };
            return Err(FeedError {
                message: format!("REST HTTP {}", status.as_u16()),
                retry_after: asked.clamp(floor, 3600),
            });
        }
        let body = response.bytes().await.map_err(offline)?;
        serde_json::from_slice(&body).map_err(|_| FeedError::new("REST 連線失敗"))
    }

    async fn open(&self, symbol: &str) -> Result<BinanceSocket, FeedError> {
        let name = symbol.to_lowercase();
        let key = generate_key();
        let response = self
            .client()
            .map_err(|_| FeedError::lost())?
            .get(format!("{}{name}@trade/{name}@depth@100ms", self.stream))
            .header(header::CONNECTION, "Upgrade")
            .header(header::UPGRADE, "websocket")
            .header(header::SEC_WEBSOCKET_VERSION, "13")
            .header(header::SEC_WEBSOCKET_KEY, &key)
            .send()
            .await
            .map_err(|_| FeedError::lost())?;
        let accept = response.headers().get(header::SEC_WEBSOCKET_ACCEPT);
        if response.status() != StatusCode::SWITCHING_PROTOCOLS
            || accept.is_none_or(|value| {
                value.as_bytes() != derive_accept_key(key.as_bytes()).as_bytes()
            })
        {
            return Err(FeedError::lost());
        }
        let io = response.upgrade().await.map_err(|_| FeedError::lost())?;
        let config = WebSocketConfig::default()
            .max_message_size(Some(MAX_MESSAGE))
            .max_frame_size(Some(MAX_MESSAGE));
        Ok(BinanceSocket(
            WebSocketStream::from_raw_socket(io, Role::Client, Some(config)).await,
        ))
    }
}

impl Transport for Binance {
    type Socket = BinanceSocket;

    async fn connect(&self, symbol: &'static str) -> Result<BinanceSocket, FeedError> {
        timeout(OPEN_TIMEOUT, self.open(symbol))
            .await
            .unwrap_or_else(|_| Err(FeedError::lost()))
    }

    fn fetch(&self, path: String) -> Fetch {
        Box::pin(self.clone().get(path))
    }
}

pub struct BinanceSocket(WebSocketStream<reqwest::Upgraded>);

impl Socket for BinanceSocket {
    async fn recv(&mut self) -> Result<Value, FeedError> {
        while let Some(Ok(message)) = self.0.next().await {
            let body = match &message {
                Message::Text(text) => text.as_bytes(),
                Message::Binary(bytes) => bytes,
                Message::Close(_) => break,
                _ => continue, // Reading also answers pings.
            };
            let mut envelope: Value =
                serde_json::from_slice(body).map_err(|_| FeedError::lost())?;
            return envelope
                .get_mut("data")
                .map(Value::take)
                .ok_or_else(FeedError::lost);
        }
        Err(FeedError::lost())
    }

    async fn close(mut self) {
        let _ = timeout(CLOSE_TIMEOUT, self.0.close(None)).await;
    }
}

#[cfg(test)]
#[path = "net_tests.rs"]
mod tests;
