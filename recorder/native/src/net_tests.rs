//! Real TLS, HTTP and WebSocket traffic, on loopback only.
use std::sync::Mutex;

use futures_util::SinkExt;
use rustls::pki_types::{CertificateDer, PrivatePkcs8KeyDer};
use rustls::ServerConfig;
use tokio::io::{copy_bidirectional, AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_rustls::TlsAcceptor;

use super::*;

async fn head(io: &mut (impl AsyncRead + Unpin)) -> String {
    let mut head = Vec::new();
    while !head.ends_with(b"\r\n\r\n") {
        head.push(io.read_u8().await.unwrap());
    }
    String::from_utf8(head).unwrap()
}

async fn serve(stream: TcpStream, tls: TlsAcceptor) {
    let Ok(mut io) = tls.accept(stream).await else {
        return;
    };
    let head = head(&mut io).await;
    let path = head.split(' ').nth(1).unwrap();
    let field = |name: &str| {
        head.lines()
            .find_map(|line| {
                line.split_once(": ")
                    .filter(|(key, _)| key.eq_ignore_ascii_case(name))
            })
            .map(|(_, value)| value)
    };
    let (status, extra, body) = match path {
        "/api/trades?symbol=BTCUSDT" => ("200 OK", "", r#"[{"id":7}]"#),
        "/api/limited" => ("429 Too Many Requests", "Retry-After: 7\r\n", "{}"),
        "/api/busy" => ("503 Service Unavailable", "Retry-After: 120\r\n", "{}"),
        "/api/date" => (
            "503 Service Unavailable",
            "Retry-After: Wed, 30 Dec 2026 07:00:00 GMT\r\n",
            "{}",
        ),
        "/api/broken" => ("200 OK", "", "<html>"),
        "/stream?streams=btcusdt@trade/btcusdt@depth@100ms" => {
            let accept = derive_accept_key(field("Sec-WebSocket-Key").unwrap().as_bytes());
            let reply = format!("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: {accept}\r\n\r\n");
            io.write_all(reply.as_bytes()).await.unwrap();
            let mut socket = WebSocketStream::from_raw_socket(io, Role::Server, None).await;
            socket.send(Message::Ping("alive".into())).await.unwrap();
            socket
                .send(Message::text(r#"{"stream":"x","data":{"n":1}}"#))
                .await
                .unwrap();
            assert_eq!(
                socket.next().await.unwrap().unwrap(),
                Message::Pong("alive".into())
            );
            socket
                .send(Message::binary(r#"{"data":{"n":2}}"#))
                .await
                .unwrap();
            let _ = socket.close(None).await;
            return;
        }
        _ => ("404 Not Found", "", "{}"),
    };
    let reply = format!(
        "HTTP/1.1 {status}\r\n{extra}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    io.write_all(reply.as_bytes()).await.unwrap();
    let _ = io.shutdown().await;
}

/// Returns the server's port and a client that trusts it and connects directly.
async fn server() -> (u16, Binance) {
    let issued = rcgen::generate_simple_self_signed(["localhost".to_owned()]).unwrap();
    let cert = CertificateDer::from(issued.cert.der().to_vec());
    let key = PrivatePkcs8KeyDer::from(issued.signing_key.serialize_der());
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let config = ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(vec![cert.clone()], key.into())
        .unwrap();
    let acceptor = TlsAcceptor::from(Arc::new(config));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            tokio::spawn(serve(stream, acceptor.clone()));
        }
    });
    let mut roots = RootCertStore::empty();
    roots.add(cert).unwrap();
    (port, direct(port, roots))
}

fn direct(port: u16, roots: RootCertStore) -> Binance {
    let host = format!("https://localhost:{port}");
    let mut client = Binance::with(
        &format!("{host}/api/"),
        &format!("{host}/stream?streams="),
        roots,
    );
    client.proxy = Some(Proxy::custom(|_| None::<reqwest::Url>));
    client
}

async fn exchange(client: &Binance) {
    assert_eq!(
        client.fetch("trades?symbol=BTCUSDT".into()).await.unwrap()[0]["id"],
        7
    );
    let mut socket = client.connect("BTCUSDT").await.unwrap();
    assert_eq!(socket.recv().await.unwrap()["n"], 1);
    assert_eq!(socket.recv().await.unwrap()["n"], 2);
    assert_eq!(socket.recv().await.unwrap_err(), FeedError::lost());
    timeout(Duration::from_secs(5), socket.close())
        .await
        .unwrap();
}

#[tokio::test]
async fn rest_and_websocket_over_tls() {
    let (_, client) = server().await;
    exchange(&client).await;
    for (path, message, retry_after) in [
        ("limited", "REST HTTP 429", 60),
        ("busy", "REST HTTP 503", 120),
        ("date", "REST HTTP 503", 0),
        ("missing", "REST HTTP 404", 0),
        ("broken", "REST 連線失敗", 0),
    ] {
        let expected = FeedError {
            message: message.into(),
            retry_after,
        };
        assert_eq!(
            client.fetch(path.into()).await.unwrap_err(),
            expected,
            "{path}"
        );
    }
}

#[tokio::test]
async fn untrusted_server_is_refused() {
    let (port, _) = server().await;
    let client = direct(
        port,
        webpki_roots::TLS_SERVER_ROOTS.iter().cloned().collect(),
    );
    assert_eq!(
        client
            .fetch("trades?symbol=BTCUSDT".into())
            .await
            .unwrap_err()
            .message,
        "REST 連線失敗"
    );
    assert_eq!(
        client.connect("BTCUSDT").await.err(),
        Some(FeedError::lost())
    );
}

#[tokio::test]
async fn rest_and_websocket_through_a_proxy() {
    let (_, mut client) = server().await;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let log = seen.clone();
    tokio::spawn(async move {
        while let Ok((mut inner, _)) = listener.accept().await {
            let request = head(&mut inner).await;
            let target = request.split(' ').nth(1).unwrap().to_owned();
            log.lock()
                .unwrap()
                .push(request.split(' ').next().unwrap().to_owned());
            tokio::spawn(async move {
                let port = target.rsplit(':').next().unwrap().parse().unwrap();
                let mut outer = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
                inner.write_all(b"HTTP/1.1 200 OK\r\n\r\n").await.unwrap();
                let _ = copy_bidirectional(&mut inner, &mut outer).await;
            });
        }
    });
    client.proxy = Some(Proxy::all(format!("http://127.0.0.1:{port}")).unwrap());
    exchange(&client).await;
    assert_eq!(*seen.lock().unwrap(), ["CONNECT", "CONNECT"]);
}
