use crate::http_loopback::{loopback_request, LoopbackError};
use serde::Serialize;
use std::collections::HashSet;
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

const MIN_NODE_MAJOR: u64 = 22;
const MIN_NODE_MINOR: u64 = 22;
const DEFAULT_PORT: u16 = 4317;
const HEALTH_POLL_INTERVAL: Duration = Duration::from_millis(120);
const STARTUP_TIMEOUT: Duration = Duration::from_secs(15);
const SHUTDOWN_GRACE_PERIOD: Duration = Duration::from_secs(3);

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ServerState {
    Starting {
        port: u16,
    },
    #[serde(rename_all = "camelCase")]
    Managed {
        server_url: String,
        port: u16,
        pid: u32,
    },
    #[serde(rename_all = "camelCase")]
    Attached {
        server_url: String,
        port: u16,
    },
    NodeMissing {
        message: String,
    },
    Failed {
        message: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        detail: Option<String>,
    },
}

impl ServerState {
    pub fn ready_port(&self) -> Option<u16> {
        match self {
            Self::Managed { port, .. } | Self::Attached { port, .. } => Some(*port),
            _ => None,
        }
    }
}

pub struct ManagedChild {
    child: Child,
    pid: u32,
    // Kept open while the server runs. If this desktop app crashes, the OS closes
    // the write end and the server exits gracefully on stdin EOF.
    stdin: Option<ChildStdin>,
}

impl ManagedChild {
    pub fn pid(&self) -> u32 {
        self.pid
    }

    pub fn stop(&mut self) {
        self.stdin.take();
        if let Ok(Some(_)) = self.child.try_wait() {
            return;
        }
        #[cfg(unix)]
        unsafe {
            libc::kill(self.pid as libc::pid_t, libc::SIGTERM);
        }
        let deadline = Instant::now() + SHUTDOWN_GRACE_PERIOD;
        while Instant::now() < deadline {
            match self.child.try_wait() {
                Ok(Some(_)) => return,
                Ok(None) => thread::sleep(Duration::from_millis(50)),
                Err(_) => break,
            }
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Drop for ManagedChild {
    fn drop(&mut self) {
        self.stop();
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProbeResult {
    NotListening,
    HoneyPotterRunning,
    OtherProcess(String),
}

pub fn probe_server(port: u16) -> ProbeResult {
    let timeout = Duration::from_millis(500);
    let health = match loopback_request(port, "GET", "/api/health", None, timeout) {
        Ok(resp) => resp,
        Err(LoopbackError::Connect(_)) => return ProbeResult::NotListening,
        Err(err) => return ProbeResult::OtherProcess(err.to_string()),
    };
    if health.status != 200 {
        return ProbeResult::OtherProcess(format!("GET /api/health returned HTTP {}", health.status));
    }
    let ok = serde_json::from_str::<serde_json::Value>(&health.body)
        .ok()
        .and_then(|v| v.get("ok").and_then(|flag| flag.as_bool()))
        .unwrap_or(false);
    if !ok {
        return ProbeResult::OtherProcess("GET /api/health did not return {\"ok\":true}".to_string());
    }
    let settings = match loopback_request(port, "GET", "/api/settings", None, timeout) {
        Ok(resp) => resp,
        Err(err) => return ProbeResult::OtherProcess(err.to_string()),
    };
    let has_settings = settings.status == 200
        && serde_json::from_str::<serde_json::Value>(&settings.body)
            .ok()
            .and_then(|v| v.get("settings").cloned())
            .is_some();
    if has_settings {
        ProbeResult::HoneyPotterRunning
    } else {
        ProbeResult::OtherProcess(format!(
            "GET /api/settings returned HTTP {}",
            settings.status
        ))
    }
}

pub fn read_factories_paused(port: u16) -> Result<bool, String> {
    let response = loopback_request(port, "GET", "/api/factories", None, Duration::from_secs(2))
        .map_err(|err| err.to_string())?;
    if response.status != 200 {
        return Err(format!("GET /api/factories returned HTTP {}", response.status));
    }
    let parsed: serde_json::Value =
        serde_json::from_str(&response.body).map_err(|err| err.to_string())?;
    parsed
        .get("paused")
        .and_then(|v| v.as_bool())
        .ok_or_else(|| "GET /api/factories response missing paused boolean".to_string())
}

pub fn set_factories_paused(port: u16, paused: bool) -> Result<bool, String> {
    let payload = serde_json::json!({ "paused": paused }).to_string();
    let response = loopback_request(
        port,
        "PUT",
        "/api/factories/pause",
        Some(&payload),
        Duration::from_secs(2),
    )
    .map_err(|err| err.to_string())?;
    if response.status != 200 {
        return Err(format!(
            "PUT /api/factories/pause returned HTTP {}",
            response.status
        ));
    }
    let parsed: serde_json::Value =
        serde_json::from_str(&response.body).map_err(|err| err.to_string())?;
    parsed
        .get("paused")
        .and_then(|v| v.as_bool())
        .ok_or_else(|| "PUT /api/factories/pause response missing paused boolean".to_string())
}

fn read_env(primary: &'static str, legacy: &'static str) -> Option<(String, &'static str)> {
    if let Ok(val) = std::env::var(primary) {
        if !val.trim().is_empty() {
            return Some((val, primary));
        }
    }
    if let Ok(val) = std::env::var(legacy) {
        if !val.trim().is_empty() {
            return Some((val, legacy));
        }
    }
    None
}

pub fn resolve_repo_root() -> Option<PathBuf> {
    if let Some((explicit, _)) = read_env("HONEY_POTTER_APP_DIR", "HONEYPOT_APP_DIR") {
        let candidate = PathBuf::from(explicit);
        if is_repo_root(&candidate) {
            return Some(candidate);
        }
        return None;
    }
    if let Ok(exe) = std::env::current_exe() {
        for ancestor in exe.ancestors() {
            if is_repo_root(ancestor) {
                return Some(ancestor.to_path_buf());
            }
        }
    }
    if let Some(compiled) = option_env!("HONEY_POTTER_REPO_ROOT") {
        let candidate = PathBuf::from(compiled);
        if is_repo_root(&candidate) {
            return Some(candidate);
        }
    }
    None
}

fn is_repo_root(dir: &Path) -> bool {
    dir.join("apps/server/src/main.ts").is_file()
}

pub fn resolve_port(repo_root: Option<&Path>) -> u16 {
    if let Some((raw, _)) = read_env("HONEY_POTTER_PORT", "HONEYPOT_PORT") {
        if let Ok(port) = raw.trim().parse::<u16>() {
            if port > 0 {
                return port;
            }
        }
    }
    if let Some(root) = repo_root {
        if let Ok(contents) = fs::read_to_string(root.join(".env")) {
            if let Some(port) = parse_env_port(&contents) {
                return port;
            }
        }
    }
    DEFAULT_PORT
}

fn parse_env_port(contents: &str) -> Option<u16> {
    let mut legacy_port: Option<u16> = None;
    for raw_line in contents.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if let Some((key, value)) = line.split_once('=') {
            let trimmed_key = key.trim();
            if trimmed_key == "HONEY_POTTER_PORT" || trimmed_key == "HONEYPOT_PORT" {
                let cleaned = value.trim().trim_matches('"').trim_matches('\'');
                if let Ok(port) = cleaned.parse::<u16>() {
                    if port > 0 {
                        if trimmed_key == "HONEY_POTTER_PORT" {
                            return Some(port);
                        }
                        legacy_port = Some(port);
                    }
                }
            }
        }
    }
    legacy_port
}

#[derive(Debug, Clone)]
pub struct ResolvedNode {
    pub binary: PathBuf,
    pub path_env: String,
}

pub fn resolve_node() -> Result<ResolvedNode, String> {
    let base_path = build_search_path();
    if let Some((explicit, var_name)) = read_env("HONEY_POTTER_NODE_PATH", "HONEYPOT_NODE_PATH") {
        let trimmed = explicit.trim();
        let candidate = PathBuf::from(trimmed);
        if !candidate.is_file() {
            return Err(format!(
                "{var_name} points to '{trimmed}', which was not found."
            ));
        }
        let version = read_node_version(&candidate)?;
        if !meets_min_node_version(version) {
            return Err(format!(
                "Node.js {}.{} at '{trimmed}' is too old. Honey Potter needs Node.js {MIN_NODE_MAJOR}.{MIN_NODE_MINOR} or later.",
                version.0, version.1
            ));
        }
        return Ok(ResolvedNode {
            binary: candidate,
            path_env: base_path,
        });
    }

    let mut seen = HashSet::new();
    let mut oldest_found: Option<(PathBuf, (u64, u64))> = None;
    for dir in std::env::split_paths(&base_path) {
        let candidate = dir.join("node");
        if !seen.insert(candidate.clone()) || !candidate.is_file() {
            continue;
        }
        if let Ok(version) = read_node_version(&candidate) {
            if meets_min_node_version(version) {
                return Ok(ResolvedNode {
                    binary: candidate,
                    path_env: base_path,
                });
            }
            if oldest_found.is_none() {
                oldest_found = Some((candidate, version));
            }
        }
    }

    if let Some((path, (major, minor))) = oldest_found {
        return Err(format!(
            "Found Node.js {major}.{minor} at '{}', but Honey Potter needs Node.js {MIN_NODE_MAJOR}.{MIN_NODE_MINOR} or later.",
            path.display()
        ));
    }
    Err(format!(
        "Honey Potter needs Node.js {MIN_NODE_MAJOR}.{MIN_NODE_MINOR} or later installed on this Mac, but no node binary was found."
    ))
}

fn build_search_path() -> String {
    let mut entries: Vec<PathBuf> = Vec::new();
    if let Ok(current) = std::env::var("PATH") {
        entries.extend(std::env::split_paths(&current));
    }
    if let Some(shell_path) = read_login_shell_path() {
        entries.extend(std::env::split_paths(&shell_path));
    }
    for fallback in ["/opt/homebrew/bin", "/usr/local/bin"] {
        entries.push(PathBuf::from(fallback));
    }
    if let Ok(home) = std::env::var("HOME") {
        let home_path = PathBuf::from(home);
        entries.push(home_path.join(".volta/bin"));
        entries.push(home_path.join(".local/bin"));
    }

    let mut deduped: Vec<PathBuf> = Vec::new();
    let mut seen: HashSet<PathBuf> = HashSet::new();
    for entry in entries {
        if !entry.as_os_str().is_empty() && seen.insert(entry.clone()) {
            deduped.push(entry);
        }
    }
    std::env::join_paths(deduped)
        .ok()
        .and_then(|s| s.into_string().ok())
        .unwrap_or_default()
}

fn read_login_shell_path() -> Option<String> {
    let shell = std::env::var("SHELL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "/bin/zsh".to_string());
    let output = Command::new(shell)
        .args(["-lc", "printf %s \"$PATH\""])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let path = String::from_utf8(output.stdout).ok()?;
    if path.is_empty() {
        None
    } else {
        Some(path)
    }
}

fn read_node_version(binary: &Path) -> Result<(u64, u64), String> {
    let output = Command::new(binary)
        .arg("--version")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .map_err(|err| format!("failed to run '{}': {err}", binary.display()))?;
    if !output.status.success() {
        return Err(format!("'{} --version' exited with {}", binary.display(), output.status));
    }
    let raw = String::from_utf8_lossy(&output.stdout);
    parse_node_version(&raw).ok_or_else(|| format!("unexpected node version output: {}", raw.trim()))
}

pub fn parse_node_version(raw: &str) -> Option<(u64, u64)> {
    let cleaned = raw.trim().trim_start_matches('v');
    let mut parts = cleaned.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    Some((major, minor))
}

pub fn meets_min_node_version((major, minor): (u64, u64)) -> bool {
    major > MIN_NODE_MAJOR || (major == MIN_NODE_MAJOR && minor >= MIN_NODE_MINOR)
}

pub fn start_or_attach(port: u16) -> (ServerState, Option<ManagedChild>) {
    let server_url = format!("http://127.0.0.1:{port}");
    match probe_server(port) {
        ProbeResult::HoneyPotterRunning => {
            return (ServerState::Attached { server_url, port }, None);
        }
        ProbeResult::OtherProcess(reason) => {
            return (
                ServerState::Failed {
                    message: format!(
                        "Port {port} is already in use by another process that is not Honey Potter."
                    ),
                    detail: Some(reason),
                },
                None,
            );
        }
        ProbeResult::NotListening => {}
    }

    let Some(repo_root) = resolve_repo_root() else {
        return (
            ServerState::Failed {
                message: "Could not locate Honey Potter's server checkout (apps/server/src/main.ts)."
                    .to_string(),
                detail: Some(
                    "Set HONEY_POTTER_APP_DIR to the Honey Potter repository root if you moved the app."
                        .to_string(),
                ),
            },
            None,
        );
    };

    let node = match resolve_node() {
        Ok(resolved) => resolved,
        Err(message) => return (ServerState::NodeMissing { message }, None),
    };

    let server_dir = repo_root.join("apps/server");
    let mut cmd = Command::new(&node.binary);
    cmd.current_dir(&server_dir);
    if repo_root.join(".env").is_file() {
        cmd.arg("--env-file=../../.env");
    }
    cmd.arg("src/main.ts")
        .env("PATH", &node.path_env)
        .env("HONEY_POTTER_PORT", port.to_string())
        .env("HONEY_POTTER_EXIT_ON_STDIN_EOF", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(err) => {
            return (
                ServerState::Failed {
                    message: format!("Failed to start Node.js at '{}'.", node.binary.display()),
                    detail: Some(err.to_string()),
                },
                None,
            );
        }
    };

    let pid = child.id();
    let stdin = child.stdin.take();
    let stderr_tail = Arc::new(Mutex::new(String::new()));

    if let Some(stdout) = child.stdout.take() {
        thread::spawn(move || {
            let reader = BufReader::new(stdout);
            for line in reader.lines().map_while(Result::ok) {
                eprintln!("[honey-potter-server:{pid}] {line}");
            }
        });
    }
    if let Some(stderr) = child.stderr.take() {
        let tail = Arc::clone(&stderr_tail);
        thread::spawn(move || {
            let reader = BufReader::new(stderr);
            for line in reader.lines().map_while(Result::ok) {
                eprintln!("[honey-potter-server:{pid}] {line}");
                if let Ok(mut buf) = tail.lock() {
                    if buf.len() > 4096 {
                        let drain_to = buf.len() - 2048;
                        buf.drain(..drain_to);
                    }
                    if !buf.is_empty() {
                        buf.push('\n');
                    }
                    buf.push_str(&line);
                }
            }
        });
    }

    let mut managed = ManagedChild { child, pid, stdin };
    let deadline = Instant::now() + STARTUP_TIMEOUT;
    while Instant::now() < deadline {
        if let Ok(Some(status)) = managed.child.try_wait() {
            let detail = stderr_tail
                .lock()
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            return (
                ServerState::Failed {
                    message: format!("Honey Potter server exited early ({status})."),
                    detail,
                },
                None,
            );
        }
        if matches!(probe_server(port), ProbeResult::HoneyPotterRunning) {
            return (
                ServerState::Managed {
                    server_url,
                    port,
                    pid,
                },
                Some(managed),
            );
        }
        thread::sleep(HEALTH_POLL_INTERVAL);
    }

    managed.stop();
    let detail = stderr_tail
        .lock()
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    (
        ServerState::Failed {
            message: format!(
                "Honey Potter server did not answer /api/health on 127.0.0.1:{port} within 15 seconds."
            ),
            detail,
        },
        None,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn parses_node_versions() {
        assert_eq!(parse_node_version("v22.22.0\n"), Some((22, 22)));
        assert_eq!(parse_node_version("v26.1.0"), Some((26, 1)));
        assert_eq!(parse_node_version("v20.19.0"), Some((20, 19)));
        assert_eq!(parse_node_version("nope"), None);

        assert!(meets_min_node_version((22, 22)));
        assert!(meets_min_node_version((24, 0)));
        assert!(!meets_min_node_version((22, 21)));
        assert!(!meets_min_node_version((20, 99)));
    }

    #[test]
    fn parses_dotenv_port() {
        let primary = "# comment\nHONEY_POTTER_PORT=4399\nNX_LOAD_DOT_ENV_FILES=false\n";
        assert_eq!(parse_env_port(primary), Some(4399));
        let legacy = "# comment\nHONEYPOT_PORT=4398\nNX_LOAD_DOT_ENV_FILES=false\n";
        assert_eq!(parse_env_port(legacy), Some(4398));
        let both = "HONEYPOT_PORT=4398\nHONEY_POTTER_PORT=4399\n";
        assert_eq!(parse_env_port(both), Some(4399));
        assert_eq!(parse_env_port("OTHER=1\n"), None);
    }

    #[test]
    fn serializes_server_state_matching_web_contract() {
        let managed = serde_json::to_value(ServerState::Managed {
            server_url: "http://127.0.0.1:4317".to_string(),
            port: 4317,
            pid: 12345,
        })
        .unwrap();
        assert_eq!(
            managed,
            serde_json::json!({
                "kind": "managed",
                "serverUrl": "http://127.0.0.1:4317",
                "port": 4317,
                "pid": 12345
            })
        );

        let missing = serde_json::to_value(ServerState::NodeMissing {
            message: "No node".to_string(),
        })
        .unwrap();
        assert_eq!(
            missing,
            serde_json::json!({
                "kind": "node_missing",
                "message": "No node"
            })
        );
    }

    #[test]
    fn starts_real_server_toggles_pause_all_attaches_and_stops_cleanly() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);

        let temp_dir = std::env::temp_dir().join(format!(
            "honey-potter-desktop-rust-test-{}-{}",
            std::process::id(),
            port
        ));
        fs::create_dir_all(&temp_dir).unwrap();
        let db_path = temp_dir.join("honeypot.db");

        std::env::set_var("HONEY_POTTER_DB_PATH", &db_path);
        std::env::set_var("HONEY_POTTER_RUNTIME", "stub");

        let (state, managed) = start_or_attach(port);
        let mut child = managed.expect("expected a managed server child");
        match state {
            ServerState::Managed {
                port: managed_port,
                pid,
                ..
            } => {
                assert_eq!(managed_port, port);
                assert_eq!(pid, child.pid());
            }
            other => panic!("expected Managed state, got {other:?}"),
        }

        assert_eq!(read_factories_paused(port).unwrap(), false);
        assert_eq!(set_factories_paused(port, true).unwrap(), true);
        assert_eq!(read_factories_paused(port).unwrap(), true);
        assert_eq!(set_factories_paused(port, false).unwrap(), false);
        assert_eq!(read_factories_paused(port).unwrap(), false);

        let (attached_state, attached_child) = start_or_attach(port);
        assert!(attached_child.is_none());
        assert_eq!(
            attached_state,
            ServerState::Attached {
                server_url: format!("http://127.0.0.1:{port}"),
                port,
            }
        );

        let pid = child.pid();
        child.stop();
        assert_eq!(probe_server(port), ProbeResult::NotListening);
        #[cfg(unix)]
        unsafe {
            assert_eq!(libc::kill(pid as libc::pid_t, 0), -1);
        }

        std::env::remove_var("HONEY_POTTER_DB_PATH");
        std::env::remove_var("HONEY_POTTER_RUNTIME");
        let _ = fs::remove_dir_all(&temp_dir);
    }
}
