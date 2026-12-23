use crate::daemon::{parse_http_status_code, DaemonManager};
use serde::{Deserialize, Serialize};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

/// Default hardware-level emergency stop chord (handled by host shortcuts / tray / IPC).
pub const DEFAULT_EMERGENCY_STOP_SHORTCUT: &str = "CmdOrCtrl+Shift+Escape";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmergencyStopResponse {
    pub ok: bool,
    pub status_code: Option<u16>,
    pub message: String,
}

/// Sends a direct loopback HTTP POST to `127.0.0.1:<port>/v1/skydive/emergency-stop`
/// authenticated with the daemon's Bearer token, bypassing the frontend JS main thread.
pub fn send_emergency_stop_http(port: u16, token: &str, source: &str) -> EmergencyStopResponse {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = match TcpStream::connect_timeout(&addr, Duration::from_secs(2)) {
        Ok(stream) => stream,
        Err(err) => {
            return EmergencyStopResponse {
                ok: false,
                status_code: None,
                message: format!("无法连接本地 Daemon (127.0.0.1:{port}) 执行急停: {err}"),
            };
        }
    };

    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));

    let body = serde_json::json!({ "source": source }).to_string();
    let request = format!(
        "POST /v1/skydive/emergency-stop HTTP/1.1\r\n\
         Host: 127.0.0.1:{port}\r\n\
         Authorization: Bearer {token}\r\n\
         Content-Type: application/json\r\n\
         Content-Length: {}\r\n\
         Connection: close\r\n\r\n\
         {body}",
        body.len()
    );

    if let Err(err) = stream.write_all(request.as_bytes()) {
        return EmergencyStopResponse {
            ok: false,
            status_code: None,
            message: format!("发送 Skydive 急停请求失败: {err}"),
        };
    }

    let mut buffer = [0u8; 1024];
    let n = match stream.read(&mut buffer) {
        Ok(n) => n,
        Err(err) => {
            return EmergencyStopResponse {
                ok: false,
                status_code: None,
                message: format!("读取 Skydive 急停响应失败: {err}"),
            };
        }
    };

    let head = String::from_utf8_lossy(&buffer[..n]);
    let status_code = parse_http_status_code(&head);
    let ok = matches!(status_code, Some(200..=299));

    EmergencyStopResponse {
        ok,
        status_code,
        message: if ok {
            "已触发硬件级 Skydive 紧急停止。".to_string()
        } else {
            format!(
                "Daemon 急停接口返回异常状态码: {}",
                status_code
                    .map(|c| c.to_string())
                    .unwrap_or_else(|| "unknown".to_string())
            )
        },
    }
}

/// Triggers emergency stop directly against the managed `DaemonManager`.
pub fn trigger_emergency_stop(daemon: &DaemonManager, source: &str) -> EmergencyStopResponse {
    let (port, token) = daemon.connection_target();
    send_emergency_stop_http(port, &token, source)
}

/// Triggers emergency stop via Tauri `AppHandle` and broadcasts a UI event so LiveScreenView pauses immediately.
pub fn trigger_emergency_stop_for_app(app: &AppHandle, source: &str) -> EmergencyStopResponse {
    let daemon = app.state::<Arc<DaemonManager>>();
    let result = trigger_emergency_stop(daemon.inner(), source);
    let _ = app.emit("codewiz://emergency-stop", &result);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::thread;

    #[test]
    fn posts_bearer_authenticated_emergency_stop() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().expect("addr").port();

        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let mut buf = [0u8; 1024];
            let n = stream.read(&mut buf).expect("read");
            let req = String::from_utf8_lossy(&buf[..n]).into_owned();
            assert!(req.starts_with("POST /v1/skydive/emergency-stop HTTP/1.1"));
            assert!(req.contains("Authorization: Bearer kill-token"));
            assert!(req.contains("\"source\":\"tray\""));
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\n{\"ok\":true}")
                .expect("write");
        });

        let res = send_emergency_stop_http(port, "kill-token", "tray");
        assert!(res.ok);
        assert_eq!(res.status_code, Some(200));
        server.join().expect("server join");
    }
}
