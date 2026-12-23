use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

pub const DEFAULT_DAEMON_PORT: u16 = 4876;
pub const MAX_AUTO_RESTARTS: u32 = 5;
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
const HEALTH_POLL_INTERVAL: Duration = Duration::from_secs(5);
const GRACEFUL_STOP_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DaemonStatus {
    Stopped,
    Starting,
    Running,
    Degraded,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonInfo {
    pub http_url: String,
    pub ws_url: String,
    pub token: String,
    pub port: u16,
    pub workspace_root: Option<String>,
    pub status: DaemonStatus,
    pub pid: Option<u32>,
    pub restart_count: u32,
    pub last_error: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ReadyHandshake {
    #[serde(rename = "type")]
    kind: String,
    port: u16,
    #[serde(default)]
    host: Option<String>,
}

struct DaemonInner {
    child: Option<Child>,
    port: u16,
    token: String,
    workspace_root: Option<String>,
    status: DaemonStatus,
    restart_count: u32,
    last_error: Option<String>,
}

/// Manages the lifecycle of the local Node.js CodeWiz Daemon process.
///
/// - Generates a 32-byte CSPRNG `CODEWIZ_DAEMON_TOKEN` and passes it only via environment variables.
/// - Locates `dist/codewiz-daemon.js` and spawns it with `node`.
/// - Parses the single-line stdout JSON handshake `{"type":"ready","port":...}`.
/// - Monitors `/v1/health` and performs bounded automatic restarts on crash.
/// - Gracefully shuts down the daemon with `SIGTERM` before falling back to `SIGKILL`.
pub struct DaemonManager {
    inner: Mutex<DaemonInner>,
    lifecycle_lock: Mutex<()>,
    shutting_down: AtomicBool,
    watchdog_started: AtomicBool,
}

impl DaemonManager {
    pub fn new(workspace_root: Option<String>) -> Self {
        let token = generate_daemon_token().unwrap_or_else(|_| fallback_token());
        let resolved_workspace = workspace_root.or_else(detect_default_workspace_root);
        Self {
            inner: Mutex::new(DaemonInner {
                child: None,
                port: DEFAULT_DAEMON_PORT,
                token,
                workspace_root: resolved_workspace,
                status: DaemonStatus::Stopped,
                restart_count: 0,
                last_error: None,
            }),
            lifecycle_lock: Mutex::new(()),
            shutting_down: AtomicBool::new(false),
            watchdog_started: AtomicBool::new(false),
        }
    }

    pub fn info(&self) -> DaemonInfo {
        let guard = self.inner.lock().expect("daemon state mutex poisoned");
        let http_url = format!("http://127.0.0.1:{}", guard.port);
        let ws_url = format!("ws://127.0.0.1:{}/ws", guard.port);
        DaemonInfo {
            http_url,
            ws_url,
            token: guard.token.clone(),
            port: guard.port,
            workspace_root: guard.workspace_root.clone(),
            status: guard.status,
            pid: guard.child.as_ref().map(Child::id),
            restart_count: guard.restart_count,
            last_error: guard.last_error.clone(),
        }
    }

    /// Returns `(port, bearer_token)` for fast loopback control calls (e.g. emergency stop).
    pub fn connection_target(&self) -> (u16, String) {
        let guard = self.inner.lock().expect("daemon state mutex poisoned");
        (guard.port, guard.token.clone())
    }

    /// Starts the daemon if not already running. Returns updated `DaemonInfo`.
    pub fn start(&self) -> Result<DaemonInfo, String> {
        let _lifecycle = self
            .lifecycle_lock
            .lock()
            .map_err(|_| "Daemon lifecycle lock poisoned".to_string())?;
        self.start_locked(false)
    }

    /// Restarts the daemon cleanly with a fresh 32-byte CSPRNG token and resets auto-restart budget.
    pub fn restart(&self) -> Result<DaemonInfo, String> {
        let _lifecycle = self
            .lifecycle_lock
            .lock()
            .map_err(|_| "Daemon lifecycle lock poisoned".to_string())?;
        self.stop_child_locked();
        {
            let mut guard = self.inner.lock().expect("daemon state mutex poisoned");
            guard.restart_count = 0;
            guard.token = generate_daemon_token()?;
            guard.last_error = None;
        }
        self.start_locked(false)
    }

    /// Starts the background health-check & bounded auto-restart watchdog thread once.
    pub fn start_watchdog(self: &Arc<Self>) {
        if self.watchdog_started.swap(true, Ordering::SeqCst) {
            return;
        }
        let manager = Arc::clone(self);
        thread::Builder::new()
            .name("codewiz-daemon-watchdog".to_string())
            .spawn(move || {
                manager.watchdog_loop();
            })
            .ok();
    }

    /// Gracefully shuts down the daemon (SIGTERM -> wait up to 3s -> SIGKILL).
    pub fn shutdown(&self) {
        self.shutting_down.store(true, Ordering::SeqCst);
        let _lifecycle = match self.lifecycle_lock.lock() {
            Ok(guard) => guard,
            Err(_) => return,
        };
        self.stop_child_locked();
        let mut guard = self.inner.lock().expect("daemon state mutex poisoned");
        guard.status = DaemonStatus::Stopped;
    }

    fn start_locked(&self, is_auto_restart: bool) -> Result<DaemonInfo, String> {
        if self.shutting_down.load(Ordering::SeqCst) {
            return Err("DaemonManager is shutting down".to_string());
        }

        // If a healthy child is already alive, return its current info.
        {
            let mut guard = self.inner.lock().expect("daemon state mutex poisoned");
            if let Some(child) = guard.child.as_mut() {
                if matches!(child.try_wait(), Ok(None)) {
                    return Ok(snapshot_from_inner(&guard));
                }
            }
            guard.child = None;
            guard.status = DaemonStatus::Starting;
            guard.last_error = None;
        }

        let script_path = match resolve_daemon_script() {
            Some(path) => path,
            None => {
                let err = "未找到 dist/codewiz-daemon.js（请先构建 Daemon 或设置 CODEWIZ_DAEMON_ENTRY）"
                    .to_string();
                let mut guard = self.inner.lock().expect("daemon state mutex poisoned");
                guard.status = DaemonStatus::Stopped;
                guard.last_error = Some(err.clone());
                return Err(err);
            }
        };

        let (token, workspace_root, preferred_port) = {
            let guard = self.inner.lock().expect("daemon state mutex poisoned");
            (
                guard.token.clone(),
                guard.workspace_root.clone(),
                if is_auto_restart { 0 } else { guard.port },
            )
        };

        let node_bin = resolve_node_binary();
        let mut cmd = Command::new(&node_bin);
        cmd.arg(&script_path)
            .env("CODEWIZ_DAEMON_TOKEN", &token)
            .env("CODEWIZ_DAEMON_HOST", "127.0.0.1")
            .env("CODEWIZ_DAEMON_PORT", preferred_port.to_string())
            .env("PATH", build_enriched_path())
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit());

        if let Some(ref root) = workspace_root {
            cmd.env("CODEWIZ_WORKSPACE_ROOT", root);
            if Path::new(root).is_dir() {
                cmd.current_dir(root);
            }
        }

        let mut child = match cmd.spawn() {
            Ok(child) => child,
            Err(err) => {
                let msg = format!(
                    "启动 Daemon 失败（node={}, entry={}）: {}",
                    node_bin,
                    script_path.display(),
                    err
                );
                let mut guard = self.inner.lock().expect("daemon state mutex poisoned");
                guard.status = DaemonStatus::Error;
                guard.last_error = Some(msg.clone());
                return Err(msg);
            }
        };

        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "无法获取 Daemon stdout 管道".to_string())?;

        let (tx, rx) = mpsc::channel::<Result<ReadyHandshake, String>>();
        thread::Builder::new()
            .name("codewiz-daemon-stdout".to_string())
            .spawn(move || {
                let reader = BufReader::new(stdout);
                let mut sent = false;
                for line_result in reader.lines() {
                    let line = match line_result {
                        Ok(l) => l,
                        Err(err) => {
                            if !sent {
                                let _ = tx.send(Err(format!("读取 Daemon stdout 失败: {err}")));
                                sent = true;
                            }
                            break;
                        }
                    };
                    if !sent {
                        if let Some(handshake) = parse_ready_handshake(&line) {
                            let _ = tx.send(Ok(handshake));
                            sent = true;
                        }
                    }
                    // Continue draining subsequent lines so the child process never blocks on stdout.
                }
                if !sent {
                    let _ = tx.send(Err(
                        "Daemon 进程在输出 ready 握手 JSON 前已退出".to_string(),
                    ));
                }
            })
            .map_err(|err| format!("创建 stdout 监听线程失败: {err}"))?;

        let handshake = match rx.recv_timeout(HANDSHAKE_TIMEOUT) {
            Ok(Ok(ready)) => ready,
            Ok(Err(err)) => {
                terminate_child(&mut child);
                let mut guard = self.inner.lock().expect("daemon state mutex poisoned");
                guard.status = DaemonStatus::Error;
                guard.last_error = Some(err.clone());
                return Err(err);
            }
            Err(_) => {
                terminate_child(&mut child);
                let err = format!(
                    "等待 Daemon ready 握手超时（{}s）",
                    HANDSHAKE_TIMEOUT.as_secs()
                );
                let mut guard = self.inner.lock().expect("daemon state mutex poisoned");
                guard.status = DaemonStatus::Error;
                guard.last_error = Some(err.clone());
                return Err(err);
            }
        };

        let ready_port = handshake.port;
        let _ready_host = handshake.host.as_deref().unwrap_or("127.0.0.1");

        let mut guard = self.inner.lock().expect("daemon state mutex poisoned");
        guard.port = ready_port;
        guard.child = Some(child);
        guard.status = DaemonStatus::Running;
        guard.last_error = None;
        Ok(snapshot_from_inner(&guard))
    }

    fn stop_child_locked(&self) {
        let mut child_opt = {
            let mut guard = self.inner.lock().expect("daemon state mutex poisoned");
            guard.child.take()
        };
        if let Some(ref mut child) = child_opt {
            terminate_child(child);
        }
    }

    fn watchdog_loop(&self) {
        let mut consecutive_health_failures: u32 = 0;

        while !self.shutting_down.load(Ordering::SeqCst) {
            sleep_interruptible(HEALTH_POLL_INTERVAL, &self.shutting_down);
            if self.shutting_down.load(Ordering::SeqCst) {
                break;
            }

            let (has_child, exited, port, token, status, restart_count) = {
                let mut guard = self.inner.lock().expect("daemon state mutex poisoned");
                let mut exited = false;
                if let Some(child) = guard.child.as_mut() {
                    if let Ok(Some(_exit_status)) = child.try_wait() {
                        exited = true;
                    }
                }
                if exited {
                    guard.child = None;
                }
                (
                    guard.child.is_some(),
                    exited,
                    guard.port,
                    guard.token.clone(),
                    guard.status,
                    guard.restart_count,
                )
            };

            if has_child && !exited {
                match check_health(port, &token) {
                    Ok(true) => {
                        consecutive_health_failures = 0;
                        let mut guard = self.inner.lock().expect("daemon state mutex poisoned");
                        if guard.status != DaemonStatus::Running {
                            guard.status = DaemonStatus::Running;
                            guard.last_error = None;
                        }
                        continue;
                    }
                    Ok(false) | Err(_) => {
                        consecutive_health_failures += 1;
                        let mut guard = self.inner.lock().expect("daemon state mutex poisoned");
                        guard.status = DaemonStatus::Degraded;
                        if consecutive_health_failures < 3 {
                            continue;
                        }
                    }
                }
            } else if status == DaemonStatus::Stopped {
                // Intentionally stopped (e.g. daemon bundle not yet built); do not spin-restart.
                continue;
            }

            // Need to auto-restart if budget allows.
            if restart_count >= MAX_AUTO_RESTARTS {
                let mut guard = self.inner.lock().expect("daemon state mutex poisoned");
                guard.status = DaemonStatus::Error;
                guard.last_error = Some(format!(
                    "Daemon 连续异常，已达到最大自动重启次数（{MAX_AUTO_RESTARTS}）"
                ));
                continue;
            }

            let backoff_secs = (1u64 << restart_count.min(4)).min(15);
            sleep_interruptible(Duration::from_secs(backoff_secs), &self.shutting_down);
            if self.shutting_down.load(Ordering::SeqCst) {
                break;
            }

            let _lifecycle = match self.lifecycle_lock.lock() {
                Ok(g) => g,
                Err(_) => break,
            };
            self.stop_child_locked();
            {
                let mut guard = self.inner.lock().expect("daemon state mutex poisoned");
                guard.restart_count += 1;
            }
            if self.start_locked(true).is_ok() {
                consecutive_health_failures = 0;
            }
        }
    }
}

impl Drop for DaemonManager {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn snapshot_from_inner(inner: &DaemonInner) -> DaemonInfo {
    DaemonInfo {
        http_url: format!("http://127.0.0.1:{}", inner.port),
        ws_url: format!("ws://127.0.0.1:{}/ws", inner.port),
        token: inner.token.clone(),
        port: inner.port,
        workspace_root: inner.workspace_root.clone(),
        status: inner.status,
        pid: inner.child.as_ref().map(Child::id),
        restart_count: inner.restart_count,
        last_error: inner.last_error.clone(),
    }
}

fn sleep_interruptible(duration: Duration, stop_flag: &AtomicBool) {
    let deadline = Instant::now() + duration;
    while Instant::now() < deadline {
        if stop_flag.load(Ordering::SeqCst) {
            return;
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        thread::sleep(remaining.min(Duration::from_millis(150)));
    }
}

/// Generates a 32-byte cryptographically secure random token formatted as 64 lowercase hex characters.
pub fn generate_daemon_token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::getrandom(&mut bytes)
        .map_err(|err| format!("生成 32 字节安全随机 Token 失败: {err}"))?;
    Ok(bytes_to_hex(&bytes))
}

fn bytes_to_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn fallback_token() -> String {
    // Only reachable if OS CSPRNG fails catastrophically; avoid panicking at startup.
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{nanos:032x}{:032x}", std::process::id())
}

fn parse_ready_handshake(line: &str) -> Option<ReadyHandshake> {
    let trimmed = line.trim();
    if !trimmed.starts_with('{') {
        return None;
    }
    let parsed: ReadyHandshake = serde_json::from_str(trimmed).ok()?;
    if parsed.kind == "ready" && parsed.port > 0 {
        Some(parsed)
    } else {
        None
    }
}

/// Probes `GET http://127.0.0.1:<port>/v1/health` with Bearer authentication using pure `TcpStream`.
pub fn check_health(port: u16, token: &str) -> Result<bool, String> {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_millis(1500))
        .map_err(|err| format!("连接 /v1/health 失败: {err}"))?;
    let _ = stream.set_read_timeout(Some(Duration::from_millis(1500)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(1500)));

    let request = format!(
        "GET /v1/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n"
    );
    stream
        .write_all(request.as_bytes())
        .map_err(|err| format!("发送 /v1/health 请求失败: {err}"))?;

    let mut response = [0u8; 512];
    let n = stream
        .read(&mut response)
        .map_err(|err| format!("读取 /v1/health 响应失败: {err}"))?;
    let head = String::from_utf8_lossy(&response[..n]);
    Ok(parse_http_status_code(&head) == Some(200))
}

pub(crate) fn parse_http_status_code(response_head: &str) -> Option<u16> {
    let first_line = response_head.lines().next()?;
    let mut parts = first_line.split_whitespace();
    let _version = parts.next()?;
    let code_str = parts.next()?;
    code_str.parse::<u16>().ok()
}

fn terminate_child(child: &mut Child) {
    if matches!(child.try_wait(), Ok(Some(_))) {
        return;
    }

    #[cfg(unix)]
    {
        let pid = child.id() as libc::pid_t;
        if pid > 0 {
            // SAFETY: Sending SIGTERM to our own spawned child process PID.
            unsafe {
                libc::kill(pid, libc::SIGTERM);
            }
        }
        let deadline = Instant::now() + GRACEFUL_STOP_TIMEOUT;
        while Instant::now() < deadline {
            match child.try_wait() {
                Ok(Some(_)) => return,
                Ok(None) => thread::sleep(Duration::from_millis(50)),
                Err(_) => break,
            }
        }
    }

    let _ = child.kill();
    let _ = child.wait();
}

fn resolve_node_binary() -> String {
    if let Ok(explicit) = std::env::var("CODEWIZ_NODE_BIN") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    #[cfg(unix)]
    {
        let mut candidates: Vec<PathBuf> = vec![
            PathBuf::from("/opt/homebrew/bin/node"),
            PathBuf::from("/usr/local/bin/node"),
        ];
        if let Ok(home) = std::env::var("HOME") {
            let home_path = PathBuf::from(home);
            candidates.push(home_path.join(".volta/bin/node"));
            candidates.push(home_path.join(".local/bin/node"));
            candidates.push(home_path.join(".fnm/current/bin/node"));
        }
        for path in candidates {
            if path.is_file() {
                return path.to_string_lossy().into_owned();
            }
        }
    }
    "node".to_string()
}

fn build_enriched_path() -> String {
    let existing = std::env::var("PATH").unwrap_or_default();
    #[cfg(unix)]
    {
        let mut segments: Vec<String> = Vec::new();
        if let Ok(home) = std::env::var("HOME") {
            segments.push(format!("{home}/.local/bin"));
            segments.push(format!("{home}/.volta/bin"));
            segments.push(format!("{home}/.cargo/bin"));
        }
        segments.push("/opt/homebrew/bin".to_string());
        segments.push("/usr/local/bin".to_string());
        if !existing.is_empty() {
            segments.push(existing);
        }
        segments.join(":")
    }
    #[cfg(not(unix))]
    {
        existing
    }
}

fn detect_default_workspace_root() -> Option<String> {
    if let Ok(explicit) = std::env::var("CODEWIZ_WORKSPACE_ROOT") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    let cwd = std::env::current_dir().ok()?;
    let mut cursor: Option<&Path> = Some(cwd.as_path());
    for _ in 0..6 {
        let Some(dir) = cursor else {
            break;
        };
        if dir.join(".git").exists() {
            return Some(dir.to_string_lossy().into_owned());
        }
        cursor = dir.parent();
    }
    Some(cwd.to_string_lossy().into_owned())
}

/// Resolves the Node daemon entrypoint (`dist/codewiz-daemon.js`) across env override,
/// bundled app resources, current working directory ancestors, and compile-time repo root.
pub fn resolve_daemon_script() -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("CODEWIZ_DAEMON_ENTRY") {
        let candidate = PathBuf::from(explicit.trim());
        if candidate.is_file() {
            return Some(candidate);
        }
    }

    let mut roots: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            roots.push(exe_dir.to_path_buf());
            if let Some(contents_dir) = exe_dir.parent() {
                roots.push(contents_dir.join("Resources"));
            }
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        roots.push(cwd);
    }
    // Compile-time manifest dir (`apps/desktop-tauri/src-tauri`) for local `cargo` / `tauri dev`.
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    roots.push(manifest_dir);

    let relative_candidates = [
        "dist/codewiz-daemon.cjs",
        "dist/codewiz-daemon.js",
        "packages/daemon/dist/main.js",
    ];

    for root in roots {
        let mut cursor: Option<&Path> = Some(root.as_path());
        for _ in 0..6 {
            let Some(dir) = cursor else {
                break;
            };
            for rel in &relative_candidates {
                let candidate = dir.join(rel);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
            cursor = dir.parent();
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn generates_64_char_unique_hex_tokens() {
        let t1 = generate_daemon_token().expect("token 1");
        let t2 = generate_daemon_token().expect("token 2");
        assert_eq!(t1.len(), 64);
        assert_eq!(t2.len(), 64);
        assert!(t1.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(t1, t2);
    }

    #[test]
    fn parses_ready_handshake_lines() {
        let parsed = parse_ready_handshake(r#"{"type":"ready","port":4876,"host":"127.0.0.1"}"#)
            .expect("should parse ready handshake");
        assert_eq!(parsed.port, 4876);
        assert_eq!(parsed.host.as_deref(), Some("127.0.0.1"));

        assert!(parse_ready_handshake("ordinary log line").is_none());
        assert!(parse_ready_handshake(r#"{"type":"other","port":4876}"#).is_none());
    }

    #[test]
    fn health_check_sends_bearer_token_and_validates_200() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let port = listener.local_addr().expect("local addr").port();

        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let mut buf = [0u8; 1024];
            let n = stream.read(&mut buf).expect("read");
            let req = String::from_utf8_lossy(&buf[..n]).into_owned();
            assert!(req.starts_with("GET /v1/health HTTP/1.1"));
            assert!(req.contains("Authorization: Bearer secret-token-123"));
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\n{\"ok\":true}")
                .expect("write");
        });

        let healthy = check_health(port, "secret-token-123").expect("health check");
        assert!(healthy);
        server.join().expect("server thread");
    }
}
