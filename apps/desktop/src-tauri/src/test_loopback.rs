// Test-only client for the independently deployed Web server. Never read
// pairing codes or credentials from an installed desktop application.
use super::*;
use crate::protocol::endpoint;
use std::{
    io::ErrorKind,
    net::{TcpStream, ToSocketAddrs},
};
use tungstenite::{
    client_tls_with_config, protocol::WebSocketConfig, stream::MaybeTlsStream, Error, Message,
    WebSocket,
};

struct Loopback {
    timeout: TcpStream,
    ws: WebSocket<MaybeTlsStream<TcpStream>>,
    code: Option<String>,
    seen: Instant,
}

impl Transport for Loopback {
    fn receive(&mut self, timeout: Duration) -> Result<Option<String>> {
        self.timeout
            .set_read_timeout(Some(timeout))
            .map_err(|_| OFFLINE)?;
        if self.seen.elapsed() > Duration::from_secs(35) {
            return Err(OFFLINE);
        }
        let frame = match self.ws.read() {
            Err(Error::Io(ref e))
                if matches!(e.kind(), ErrorKind::TimedOut | ErrorKind::WouldBlock) =>
            {
                return Ok(None)
            }
            Err(_) => return Err(OFFLINE),
            Ok(frame) => frame,
        };
        self.seen = Instant::now();
        match frame {
            Message::Text(text) => {
                if self.code.is_some()
                    && serde_json::from_str::<Value>(&text).map_err(|_| INVALID)?["type"]
                        == "pending"
                {
                    return Ok(None);
                }
                Ok(Some(text.to_string()))
            }
            Message::Ping(_) => {
                self.ws.flush().map_err(|_| OFFLINE)?;
                Ok(None)
            }
            _ => Err(OFFLINE),
        }
    }
    fn write(&mut self, mut frame: Value) -> Result<()> {
        if frame["type"] == "hello" {
            frame["code"] = json!(self.code);
        }
        self.ws
            .send(Message::Text(frame.to_string().into()))
            .map_err(|_| OFFLINE)
    }
}

fn connect(url: &str, code: Option<String>) -> Result<Loopback> {
    let remote = endpoint(url)?;
    let port = remote.port_or_known_default().ok_or(INVALID)?;
    let host = remote.host_str().ok_or(INVALID)?.trim_matches(['[', ']']);
    let tcp = (host, port)
        .to_socket_addrs()
        .map_err(|_| OFFLINE)?
        .filter(|addr| addr.ip().is_loopback())
        .find_map(|addr| TcpStream::connect_timeout(&addr, Duration::from_secs(5)).ok())
        .ok_or(OFFLINE)?;
    tcp.set_read_timeout(Some(Duration::from_secs(10)))
        .map_err(|_| OFFLINE)?;
    tcp.set_write_timeout(Some(Duration::from_secs(10)))
        .map_err(|_| OFFLINE)?;
    let timeout = tcp.try_clone().map_err(|_| OFFLINE)?;
    let config = WebSocketConfig::default()
        .max_message_size(Some(262144))
        .max_frame_size(Some(262144));
    let (ws, _) = client_tls_with_config(url, tcp, Some(config), None).map_err(|_| OFFLINE)?;
    Ok(Loopback {
        timeout,
        ws,
        code,
        seen: Instant::now(),
    })
}
pub(super) fn run(state: Shared, url: String, code: String) {
    loop {
        let (generation, secret) = {
            let s = lock(&state).unwrap();
            (
                s.generation,
                s.config.device.is_none().then(|| code.clone()),
            )
        };
        let _ = connect(&url, secret).and_then(|ws| serve(&state, generation, ws));
        thread::sleep(Duration::from_millis(200));
    }
}
