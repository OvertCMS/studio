//! The site on a development server: `astro dev`, run with the app's own Node in the active Core
//! connection's folder, so the Canvas shows each change the moment a file is saved (Vite's hot
//! reload) instead of rebuilding the whole site.
//!
//! One at a time, for the active connection; it starts when Studio loads for that connection (so it
//! is warm by the time the Canvas opens) and stops when the connection changes or the app quits.
//! Like the build, it runs with a scrubbed environment, and it exits by itself if the app goes
//! away (its stdin closes).
//!
//! - `GET  /desktop-api/v1/dev/status`        state, address, the last lines of its output
//! - `POST /desktop-api/v1/dev/start`         start it (or say how it is doing)
//! - `POST /desktop-api/v1/dev/restart`       stop and start again
//! - `GET  /desktop-api/v1/dev/logs?since=N`  its output after line N

use crate::settings::{Connection, ConnectionKind};
use crate::state::Shared;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, BufReader};

/// Where the dev server's port search starts.
const FIRST_PORT: u16 = 47830;
/// How long Astro may take to say it is listening.
const START_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_LOG_LINES: usize = 600;

/// Started with `node --input-type=module -e`: Astro's own `dev()`, with what Studio needs on top
/// of the site's config (its address, no dev toolbar, the build folders not watched).
const RUNNER: &str = r#"
import { pathToFileURL } from "node:url";
import { join } from "node:path";
const root = process.cwd();
const port = Number(process.env.STUDIO_DEV_PORT);
const { dev } = await import(pathToFileURL(join(root, "node_modules/astro/dist/index.js")).href);
const ignored = ["**/.git/**", "**/node_modules/**", "**/.preview-dist/**", "**/.preview-dist-*/**", "**/dist/**", "**/.studio-snapshots/**"];
const server = await dev({
  root,
  logLevel: "info",
  // On, for its source tags (each element says which file and line made it: "Point to ask" uses them);
  // the Canvas hides the toolbar itself.
  devToolbar: { enabled: true },
  server: { host: "127.0.0.1", port, open: false },
  vite: { clearScreen: false, server: { strictPort: true, watch: { ignored } } },
});
console.log(`[studio:ready] ${server.address.port}`);
const stop = async () => {
  try { await server.stop(); } catch {}
  process.exit(0);
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
// The app went away (its end of the pipe closed): stop too, never left running on its own.
process.stdin.on("end", stop);
process.stdin.on("error", stop);
process.stdin.resume();
"#;

#[derive(Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    /// idle, starting, ready, error
    pub state: &'static str,
    pub url: Option<String>,
    pub port: Option<u16>,
    pub folder: Option<String>,
    pub error: Option<String>,
    /// How long it took to be ready, the last time.
    pub ready_ms: Option<u64>,
    /// Bumps on every start, so the Canvas reloads onto a new server.
    pub generation: u64,
}

#[derive(Clone, Serialize)]
pub struct LogLine {
    pub seq: u64,
    /// "out" or "err"
    pub stream: &'static str,
    pub text: String,
}

struct Running {
    pid: Option<u32>,
    /// Kept open: the server stops when this closes.
    _stdin: Option<tokio::process::ChildStdin>,
}

pub struct DevServer {
    events: tokio::sync::broadcast::Sender<Value>,
    /// Serializes ensure/start/restart so concurrent boot calls never double-spawn or cancel each other.
    ensure_lock: tokio::sync::Mutex<()>,
    running: tokio::sync::Mutex<Option<Running>>,
    /// The key currently starting or running (set before npm install begins).
    active_key: Mutex<Option<String>>,
    status: Mutex<Status>,
    logs: Mutex<VecDeque<LogLine>>,
    seq: AtomicU64,
    generation: AtomicU64,
}

impl DevServer {
    pub fn new(events: tokio::sync::broadcast::Sender<Value>) -> Self {
        Self {
            events,
            ensure_lock: tokio::sync::Mutex::new(()),
            running: tokio::sync::Mutex::new(None),
            active_key: Mutex::new(None),
            status: Mutex::new(Status { state: "idle", ..Default::default() }),
            logs: Mutex::new(VecDeque::new()),
            seq: AtomicU64::new(0),
            generation: AtomicU64::new(0),
        }
    }
}

/// The folder a connection's active site code is in, when it has one with Astro installed or not.
pub fn folder_of(conn: &Connection) -> Option<PathBuf> {
    if conn.kind != ConnectionKind::Core {
        return None;
    }
    let dir = PathBuf::from(conn.active_workspace_dir()?);
    dir.join("package.json").is_file().then_some(dir)
}

fn key_of(conn: &Connection, root: &Path) -> String {
    format!("{}|{}|{}|{}", conn.id, conn.active_site_slug(), root.display(), conn.core_url.clone().unwrap_or_default())
}

impl DevServer {
    pub fn status(&self) -> Status {
        self.status.lock().map(|s| s.clone()).unwrap_or_default()
    }

    fn set(&self, f: impl FnOnce(&mut Status)) {
        let now = self.status.lock().ok().map(|mut s| {
            let before = json!(*s);
            f(&mut s);
            let after = json!(*s);
            (before != after).then_some(after)
        });
        if let Some(Some(mut v)) = now {
            v["type"] = json!("dev");
            let _ = self.events.send(v);
        }
    }

    fn log(&self, stream: &'static str, text: &str) {
        let text = strip_ansi(text);
        if text.trim().is_empty() {
            return;
        }
        let seq = self.seq.fetch_add(1, Ordering::SeqCst) + 1;
        if let Ok(mut l) = self.logs.lock() {
            l.push_back(LogLine { seq, stream, text });
            while l.len() > MAX_LOG_LINES {
                l.pop_front();
            }
        }
    }

    pub fn logs_since(&self, since: u64, max: usize) -> Vec<LogLine> {
        let l = self.logs.lock().map(|l| l.iter().filter(|x| x.seq > since).cloned().collect::<Vec<_>>()).unwrap_or_default();
        let skip = l.len().saturating_sub(max);
        l.into_iter().skip(skip).collect()
    }

    fn tail(&self, n: usize) -> String {
        self.logs_since(0, n).into_iter().map(|l| l.text).collect::<Vec<_>>().join("\n")
    }

    pub fn recent_logs(&self) -> String {
        self.tail(250)
    }

    pub fn is_running(&self) -> bool {
        matches!(self.status().state, "starting" | "ready")
    }

    /// Makes sure it runs for this connection: starts it, or keeps the one already running for it.
    pub async fn ensure(&self, st: &Shared, conn: &Connection) -> Status {
        let Some(root) = folder_of(conn) else {
            self.stop().await;
            return self.status();
        };
        let key = key_of(conn, &root);
        // Fast path: if this exact site is already starting (e.g. npm install in flight) or ready,
        // return its current status immediately without spawning a duplicate.
        {
            let cur_key = self.active_key.lock().ok().and_then(|k| k.clone());
            let state = self.status().state;
            if cur_key.as_deref() == Some(key.as_str()) && matches!(state, "starting" | "ready") {
                return self.status();
            }
        }
        let _guard = self.ensure_lock.lock().await;
        // Verify this connection & site are still active after waiting on the lock so rapid site
        // switches never boot a stale site's dev server (N11).
        if let Some(current) = st.active() {
            if current.id != conn.id || current.active_site_slug() != conn.active_site_slug() {
                return self.status();
            }
        }
        // Re-check under the lock in case another caller just started or finished starting the same site.
        {
            let cur_key = self.active_key.lock().ok().and_then(|k| k.clone());
            let state = self.status().state;
            if cur_key.as_deref() == Some(key.as_str()) && matches!(state, "starting" | "ready") {
                return self.status();
            }
        }
        self.start(st, conn.clone(), root, key).await
    }

    pub async fn restart(&self, st: &Shared, conn: &Connection) -> Status {
        let _guard = self.ensure_lock.lock().await;
        self.stop().await;
        let Some(root) = folder_of(conn) else {
            return self.status();
        };
        let key = key_of(conn, &root);
        self.start(st, conn.clone(), root, key).await
    }

    /// Stops it (the whole process group: Vite's own helpers too).
    pub async fn stop(&self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
        if let Ok(mut k) = self.active_key.lock() {
            *k = None;
        }
        let mut running = self.running.lock().await;
        if let Some(r) = running.take() {
            if let Some(pid) = r.pid {
                kill_group(pid, false);
                let pid2 = pid;
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_secs(3)).await;
                    kill_group(pid2, true);
                });
            }
        }
        self.set(|s| {
            *s = Status { state: "idle", generation: s.generation, ready_ms: s.ready_ms, ..Default::default() };
        });
    }

    /// Stops it at once, for the app quitting or pre-update shutdown (N8).
    pub fn stop_now(&self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
        if let Ok(mut k) = self.active_key.lock() {
            *k = None;
        }
        if let Ok(mut running) = self.running.try_lock() {
            if let Some(r) = running.take() {
                if let Some(pid) = r.pid {
                    kill_group(pid, false);
                    // Follow SIGTERM with SIGKILL so a wedged Node loop cannot peg CPU after quit.
                    std::thread::sleep(Duration::from_millis(250));
                    kill_group(pid, true);
                }
            }
        }
        self.set(|s| {
            *s = Status { state: "idle", generation: s.generation, ready_ms: s.ready_ms, ..Default::default() };
        });
    }

    async fn start(&self, st: &Shared, conn: Connection, root: PathBuf, key: String) -> Status {
        self.stop().await;
        if let Ok(mut k) = self.active_key.lock() {
            *k = Some(key.clone());
        }
        let generation = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
        let folder = root.file_name().map(|n| n.to_string_lossy().to_string());
        let fail = |this: &Self, msg: String| {
            if let Ok(mut k) = this.active_key.lock() {
                *k = None;
            }
            this.log("err", &msg);
            this.set(|s| *s = Status { state: "error", folder: folder.clone(), error: Some(msg.clone()), generation, ..Default::default() });
            this.status()
        };
        let Some(node) = super::workspace::node_binary() else {
            return fail(self, "Studio could not find its Node runtime.".into());
        };
        if super::workspace::needs_install(&root) {
            self.set(|s| *s = Status { state: "starting", port: None, folder: folder.clone(), generation, ..Default::default() });
            self.log("out", "Installing site packages (npm install)…");
            let install_res = {
                let _lock = st.build_lock.lock().await;
                if !super::workspace::needs_install(&root) {
                    Ok(String::new())
                } else {
                    super::workspace::install_packages(&root).await
                }
            };
            if self.generation.load(Ordering::SeqCst) != generation {
                return self.status();
            }
            if let Err(msg) = install_res {
                return fail(self, msg);
            }
            if super::workspace::needs_install(&root) {
                return fail(self, "Astro is not installed in this folder. Check package.json and try again.".into());
            }
            self.log("out", "Packages installed.");
        }
        let Some(port) = free_port(FIRST_PORT) else {
            return fail(self, "No free port for the site's dev server.".into());
        };
        self.set(|s| *s = Status { state: "starting", port: Some(port), folder: folder.clone(), generation, ..Default::default() });
        self.log("out", &format!("Starting {} on port {port}…", folder.as_deref().unwrap_or("the site")));

        let tmp_home = std::env::temp_dir().join("overtcms-studio-dev");
        let _ = std::fs::create_dir_all(&tmp_home);
        let node_dir = node.parent().map(|p| p.to_string_lossy().to_string()).unwrap_or_default();
        let site_slug = conn.active_site_slug();
        let delivery_url = if conn.builtin {
            format!("{}/__site-draft/{}/{}/delivery/v1", st.origin(), st.draft_secret, site_slug)
        } else {
            format!("{}/__site-delivery/{}/delivery/v1", st.origin(), site_slug)
        };
        let user_env = match super::site_env::load_for_process(&st.config_dir, &conn.id, &site_slug) {
            Ok(v) => v,
            Err(e) => return fail(self, format!("Could not read this site's environment variables: {e}")),
        };
        let mut cmd = tokio::process::Command::new(&node);
        cmd.args(["--input-type=module", "-e", RUNNER])
            .current_dir(&root)
            // Scrubbed, as the build: nothing from this computer's environment reaches the site's code.
            .env_clear();
        for (k, v) in &user_env {
            cmd.env(k, v);
        }
        cmd.env("PATH", format!("{node_dir}:/usr/bin:/bin"))
            .env("HOME", &tmp_home)
            .env("NODE_ENV", "development")
            .env("ASTRO_TELEMETRY_DISABLED", "1")
            .env("ASTRO_DISABLE_UPDATE_CHECK", "true")
            .env("NO_COLOR", "1")
            .env("FORCE_COLOR", "0")
            .env("BROWSER", "none")
            .env("STUDIO_DEV_PORT", port.to_string())
            .env("OVERTCMS_BUILD_MODE", "dev")
            .env("OVERTCMS_URL", conn.core_url.clone().unwrap_or_default())
            .env("OVERTCMS_DELIVERY_URL", &delivery_url)
            .env("OVERTCMS_SITE", &site_slug)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        #[cfg(unix)]
        cmd.process_group(0);
        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => return fail(self, format!("Could not start the site's dev server: {e}")),
        };
        let pid = child.id();
        if let Some(p) = pid {
            crate::process_guard::register_child(&st.config_dir, p, "devserver");
        }
        let stdin = child.stdin.take();
        let (ready_tx, mut ready_rx) = tokio::sync::mpsc::channel::<u16>(1);

        let dev = st.dev.clone();
        let scrub_out = user_env.clone();
        if let Some(out) = child.stdout.take() {
            let dev = dev.clone();
            let tx = ready_tx.clone();
            tokio::spawn(async move {
                let mut reader = BufReader::new(out);
                let mut buf = Vec::new();
                while let Ok(n) = reader.read_until(b'\n', &mut buf).await {
                    if n == 0 {
                        break;
                    }
                    let line = String::from_utf8_lossy(&buf);
                    let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
                    if let Some(p) = trimmed.strip_prefix("[studio:ready] ") {
                        let _ = tx.try_send(p.trim().parse().unwrap_or(0));
                    } else {
                        dev.log("out", &super::site_env::scrub_known_secrets(trimmed, &scrub_out));
                    }
                    buf.clear();
                }
            });
        }
        let scrub_err = user_env;
        if let Some(err) = child.stderr.take() {
            let dev = dev.clone();
            tokio::spawn(async move {
                let mut reader = BufReader::new(err);
                let mut buf = Vec::new();
                while let Ok(n) = reader.read_until(b'\n', &mut buf).await {
                    if n == 0 {
                        break;
                    }
                    let line = String::from_utf8_lossy(&buf);
                    dev.log("err", &super::site_env::scrub_known_secrets(line.trim_end_matches(&['\r', '\n'][..]), &scrub_err));
                    buf.clear();
                }
            });
        }
        drop(ready_tx);
        {
            let mut running = self.running.lock().await;
            *running = Some(Running { pid, _stdin: stdin });
        }
        // Watch it: an exit we did not ask for is an error, with its last words.
        {
            let dev = dev.clone();
            let cfg_dir = st.config_dir.clone();
            tokio::spawn(async move {
                let status = child.wait().await;
                if let Some(p) = pid {
                    crate::process_guard::unregister_child(&cfg_dir, p);
                }
                if dev.generation.load(Ordering::SeqCst) != generation {
                    return;
                }
                let stopped_by_us = dev.status().state == "idle";
                if stopped_by_us {
                    return;
                }
                let code = status.ok().and_then(|s| s.code());
                let tail = dev.tail(30);
                let msg = format!("The site's dev server stopped{}.", code.map(|c| format!(" (exit {c})")).unwrap_or_default());
                dev.log("err", &msg);
                dev.set(|s| {
                    s.state = "error";
                    s.url = None;
                    s.error = Some(if tail.is_empty() { msg.clone() } else { format!("{msg}\n\n{tail}") });
                });
                if let Ok(mut k) = dev.active_key.lock() {
                    *k = None;
                }
                if let Ok(mut r) = dev.running.try_lock() {
                    *r = None;
                }
            });
        }

        let started = Instant::now();
        let got = tokio::time::timeout(START_TIMEOUT, ready_rx.recv()).await;
        if self.generation.load(Ordering::SeqCst) != generation {
            return self.status();
        }
        match got {
            Ok(Some(_)) => {
                let url = format!("http://localhost:{port}");
                // A first request warms it up (dependencies, the site's data) before the Canvas asks.
                let _ = st.http.get(format!("http://127.0.0.1:{port}/")).timeout(Duration::from_secs(30)).send().await;
                let ms = started.elapsed().as_millis() as u64;
                self.log("out", &format!("Ready at {url} in {:.1}s", ms as f64 / 1000.0));
                self.set(|s| {
                    if s.generation == generation && s.state == "starting" {
                        s.state = "ready";
                        s.url = Some(url.clone());
                        s.ready_ms = Some(ms);
                        s.error = None;
                    }
                });
            }
            Ok(None) => {
                // It exited before it was ready: the watcher above has recorded why.
                tokio::time::sleep(Duration::from_millis(150)).await;
                if self.status().state == "starting" {
                    let tail = self.tail(30);
                    self.set(|s| {
                        s.state = "error";
                        s.error = Some(format!("The site's dev server did not start.\n\n{tail}"));
                    });
                }
            }
            Err(_) => {
                let tail = self.tail(30);
                self.stop().await;
                self.set(|s| {
                    s.state = "error";
                    s.generation = generation;
                    s.error = Some(format!("The site's dev server did not start within {} seconds.\n\n{tail}", START_TIMEOUT.as_secs()));
                });
            }
        }
        self.status()
    }
}

fn free_port(from: u16) -> Option<u16> {
    (from..from.saturating_add(60)).find(|p| {
        if std::net::TcpListener::bind(("127.0.0.1", *p)).is_err() {
            return false;
        }
        match std::net::TcpListener::bind(("::1", *p)) {
            Ok(_) => true,
            Err(e) => e.kind() == std::io::ErrorKind::AddrNotAvailable,
        }
    })
}

fn kill_group(pid: u32, hard: bool) {
    #[cfg(unix)]
    unsafe {
        let sig = if hard { libc::SIGKILL } else { libc::SIGTERM };
        libc::kill(-(pid as i32), sig);
    }
    #[cfg(not(unix))]
    {
        let _ = (pid, hard);
    }
}

fn strip_ansi(s: &str) -> String {
    use regex::Regex;
    use std::sync::OnceLock;
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\x1b\[[0-9;?]*[A-Za-z]").expect("ansi")).replace_all(s, "").trim_end().to_string()
}

/// `/desktop-api/v1/dev/…`
pub async fn handle(st: &Shared, method: &axum::http::Method, segs: &[&str], query: Option<&str>) -> Option<(axum::http::StatusCode, Value)> {
    use axum::http::{Method, StatusCode};
    let conn = st.active();
    let res = match (method, segs) {
        (&Method::GET, ["status"]) => json!(st.dev.status()),
        (&Method::POST, ["start"]) => match conn {
            Some(c) => json!(st.dev.ensure(st, &c).await),
            None => return Some((StatusCode::NOT_FOUND, json!({ "error": { "code": "no_connection", "message": "Studio is not connected." } }))),
        },
        (&Method::POST, ["restart"]) => match conn {
            Some(c) => {
                if c.builtin {
                    match st.local_core.restart(&st.config_dir, &st.http).await {
                        Ok(core_url) => st.ensure_local_connection(core_url),
                        Err(e) => {
                            return Some((
                                StatusCode::INTERNAL_SERVER_ERROR,
                                json!({ "error": { "code": "local_core_restart_failed", "message": e } }),
                            ));
                        }
                    }
                }
                let updated = st.active().unwrap_or(c);
                json!(st.dev.restart(st, &updated).await)
            }
            None => return Some((StatusCode::NOT_FOUND, json!({ "error": { "code": "no_connection", "message": "Studio is not connected." } }))),
        },
        (&Method::GET, ["logs"]) => {
            let since = query.and_then(|q| url::form_urlencoded::parse(q.as_bytes()).find(|(k, _)| k == "since").and_then(|(_, v)| v.parse().ok())).unwrap_or(0);
            json!({ "lines": st.dev.logs_since(since, 400), "status": st.dev.status() })
        }
        _ => return None,
    };
    Some((StatusCode::OK, res))
}
