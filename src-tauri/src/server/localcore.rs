//! The bundled OvertCMS Core engine running locally inside Studio Desktop.
//!
//! Starts automatically on 127.0.0.1 when Studio launches, stores SQLite + media in the app's
//! config directory, auto-bootstraps a private owner account (0600 credentials file), and keeps a
//! live session cookie so Studio never shows a setup or login wall for local development.
//! Unlimited local sites (`OVERTCMS_MAX_SITES=0`); stops cleanly when Studio quits.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, BufReader};

const FIRST_CORE_PORT: u16 = 47825;
/// Proactively refresh the local Core owner session before Core's 15-minute access cookie expires.
const SESSION_FRESH_TTL: Duration = Duration::from_secs(10 * 60);
const MAX_RECENT_CORE_LOGS: usize = 200;
/// The log line that opens each start, so an error quotes only its own run.
const START_MARK: &str = "[studio] Starting Core";
const MAX_CORE_LOG_FILE_BYTES: u64 = 5 * 1024 * 1024;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CoreCreds {
    secret_key: String,
    setup_token: String,
    email: String,
    password: String,
}

pub struct LocalCore {
    base_url: RwLock<Option<String>>,
    cookies: RwLock<HashMap<String, String>>,
    authenticated_at: RwLock<Option<Instant>>,
    creds: RwLock<Option<CoreCreds>>,
    agent_api_keys: RwLock<HashMap<String, String>>,
    draft_preview_keys: RwLock<HashMap<String, String>>,
    pid: Mutex<Option<u32>>,
    config_dir: RwLock<Option<PathBuf>>,
    recent_logs: Mutex<VecDeque<String>>,
    log_write_lock: Mutex<()>,
    lifecycle_lock: tokio::sync::Mutex<()>,
    auth_lock: tokio::sync::Mutex<()>,
    agent_key_lock: tokio::sync::Mutex<()>,
    draft_key_lock: tokio::sync::Mutex<()>,
    /// Why the last start failed, or why a running Core stopped. None while it runs.
    start_error: RwLock<Option<String>>,
    /// Signalled when a Core that was running exits without being asked to.
    crashed: tokio::sync::Notify,
}

impl Default for LocalCore {
    fn default() -> Self {
        Self {
            base_url: RwLock::new(None),
            cookies: RwLock::new(HashMap::new()),
            authenticated_at: RwLock::new(None),
            creds: RwLock::new(None),
            agent_api_keys: RwLock::new(HashMap::new()),
            draft_preview_keys: RwLock::new(HashMap::new()),
            pid: Mutex::new(None),
            config_dir: RwLock::new(None),
            recent_logs: Mutex::new(VecDeque::with_capacity(MAX_RECENT_CORE_LOGS)),
            log_write_lock: Mutex::new(()),
            lifecycle_lock: tokio::sync::Mutex::new(()),
            auth_lock: tokio::sync::Mutex::new(()),
            agent_key_lock: tokio::sync::Mutex::new(()),
            draft_key_lock: tokio::sync::Mutex::new(()),
            start_error: RwLock::new(None),
            crashed: tokio::sync::Notify::new(),
        }
    }
}

fn rand_hex(bytes: usize) -> String {
    use rand::RngCore;
    let mut buf = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut buf);
    hex::encode(buf)
}

fn load_or_create_creds(dir: &Path) -> Result<CoreCreds, String> {
    let file = dir.join("credentials.json");
    if let Ok(raw) = fs::read_to_string(&file) {
        if let Ok(c) = serde_json::from_str::<CoreCreds>(&raw) {
            if c.secret_key.len() >= 32 && !c.password.is_empty() {
                return Ok(c);
            }
        }
    }
    let creds = CoreCreds {
        secret_key: rand_hex(32),
        setup_token: rand_hex(24),
        email: "local@studio.overtcms.local".into(),
        password: format!("Studio#{}Aa1", rand_hex(16)),
    };
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let tmp = file.with_extension("json.tmp");
    fs::write(&tmp, serde_json::to_vec_pretty(&creds).unwrap_or_default()).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    crate::process_guard::rename_retry(&tmp, &file).map_err(|e| e.to_string())?;
    Ok(creds)
}

/// Finds the bundled `overtcms` binary.
pub fn core_binary() -> Option<PathBuf> {
    bundled_binary(&["overtcms", "overtcms.exe"])
}

/// Finds a program Studio ships with in `Contents/Resources/bin/` (macOS), `bin/` (Windows/Linux),
/// `src-tauri/resources/bin/` (dev), or next to the app executable.
pub fn bundled_binary(names: &[&str]) -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?;
    let mut dirs: Vec<PathBuf> = vec![];
    // macOS bundle: Contents/MacOS/../Resources/bin
    if let Some(contents) = dir.parent() {
        dirs.push(contents.join("Resources").join("bin"));
    }
    // Windows / Linux resource layouts and legacy sidecar fallback
    dirs.push(dir.join("bin"));
    dirs.push(dir.join("resources").join("bin"));
    dirs.push(dir.to_path_buf());
    // Dev build fallback (never embed developer build path in release binaries)
    #[cfg(debug_assertions)]
    dirs.push(Path::new(env!("CARGO_MANIFEST_DIR")).join("resources").join("bin"));
    for d in dirs {
        for name in names {
            let p = d.join(name);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}

fn free_port(from: u16) -> Option<u16> {
    (from..from.saturating_add(40)).find(|p| std::net::TcpListener::bind(("127.0.0.1", *p)).is_ok())
}

fn parse_set_cookies(headers: &reqwest::header::HeaderMap) -> Vec<(String, Option<String>)> {
    let mut out = Vec::new();
    for val in headers.get_all(reqwest::header::SET_COOKIE) {
        let Ok(raw) = val.to_str() else { continue };
        let mut parts = raw.split(';');
        let Some(first) = parts.next().map(str::trim) else { continue };
        let Some((name, value)) = first.split_once('=') else { continue };
        let name = name.trim();
        let value = value.trim();
        if name.is_empty() {
            continue;
        }
        let expired = value.is_empty()
            || parts.any(|attr| {
                let low = attr.trim().to_ascii_lowercase();
                low == "max-age=0" || low.starts_with("max-age=-")
            });
        out.push((name.to_string(), (!expired).then(|| value.to_string())));
    }
    out
}

fn format_cookie_jar(jar: &HashMap<String, String>) -> Option<String> {
    if jar.is_empty() {
        return None;
    }
    let mut pairs: Vec<(&String, &String)> = jar.iter().collect();
    pairs.sort_by(|a, b| a.0.cmp(b.0));
    Some(pairs.into_iter().map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>().join("; "))
}

fn with_output(what: &str, output: &str) -> String {
    if output.trim().is_empty() {
        what.to_string()
    } else {
        format!("{what}\n{output}")
    }
}

fn agent_key_name(slug: &str, approved: bool) -> String {
    format!("{slug}{}", if approved { "#approved" } else { "" })
}

impl LocalCore {
    pub fn base_url(&self) -> Option<String> {
        self.base_url.read().ok().and_then(|g| g.clone())
    }

    pub fn recent_logs(&self) -> Vec<String> {
        self.recent_logs
            .lock()
            .map(|g| g.iter().cloned().collect())
            .unwrap_or_default()
    }

    /// Why Core is not running, in words for the person (secrets redacted).
    pub fn start_error(&self) -> Option<String> {
        self.start_error.read().ok().and_then(|g| g.clone())
    }

    fn set_start_error(&self, e: Option<String>) {
        if let Ok(mut g) = self.start_error.write() {
            *g = e;
        }
    }

    /// Resolves when a running Core exits on its own (never for a stop or restart Studio asked for).
    pub async fn wait_for_crash(&self) {
        self.crashed.notified().await;
    }

    /// The last lines Core logged since its latest start, redacted before they are shortened.
    fn latest_output(&self) -> String {
        let logs = self.recent_logs();
        let from = logs.iter().rposition(|l| l == START_MARK).map_or(0, |i| i + 1);
        let lines: Vec<&str> = logs[from..].iter().map(|l| l.split_once("] ").map_or(l.as_str(), |(_, rest)| rest)).collect();
        let last = lines[lines.len().saturating_sub(4)..].join("\n");
        super::diagnostics::tail(&super::diagnostics::redact_text(&last), 600).to_string()
    }

    fn append_log(&self, config_dir: &Path, stream: &str, line: &str) {
        let formatted = format!("[{stream}] {line}");
        if let Ok(mut buf) = self.recent_logs.lock() {
            if buf.len() >= MAX_RECENT_CORE_LOGS {
                buf.pop_front();
            }
            buf.push_back(formatted.clone());
        }
        let _lock = self.log_write_lock.lock().ok();
        let logs_dir = config_dir.join("logs");
        let _ = fs::create_dir_all(&logs_dir);
        let log_path = logs_dir.join("core.log");
        if let Ok(meta) = fs::metadata(&log_path) {
            if meta.len() >= MAX_CORE_LOG_FILE_BYTES {
                let _ = crate::process_guard::rename_retry(&logs_dir.join("core.log.1"), &logs_dir.join("core.log.2"));
                let _ = crate::process_guard::rename_retry(&log_path, &logs_dir.join("core.log.1"));
            }
        }
        if let Ok(mut f) = fs::OpenOptions::new().create(true).append(true).open(&log_path) {
            let _ = writeln!(f, "{formatted}");
        }
    }

    pub fn cookie_header(&self) -> Option<String> {
        self.cookies.read().ok().and_then(|g| format_cookie_jar(&g))
    }

    /// Merges any `Set-Cookie` headers from local Core into the in-memory session jar so rotated
    /// access/refresh tokens stay current instead of going stale.
    pub fn merge_set_cookies(&self, headers: &reqwest::header::HeaderMap) -> bool {
        let updates = parse_set_cookies(headers);
        if updates.is_empty() {
            return false;
        }
        let mut inserted_any = false;
        if let Ok(mut jar) = self.cookies.write() {
            for (name, value) in updates {
                match value {
                    Some(v) => {
                        jar.insert(name, v);
                        inserted_any = true;
                    }
                    None => {
                        jar.remove(&name);
                    }
                }
            }
        }
        if inserted_any {
            if let Ok(mut ts) = self.authenticated_at.write() {
                *ts = Some(Instant::now());
            }
        }
        inserted_any
    }

    fn is_session_fresh(&self) -> bool {
        let has_cookies = self.cookies.read().ok().is_some_and(|g| !g.is_empty());
        if !has_cookies {
            return false;
        }
        self.authenticated_at
            .read()
            .ok()
            .and_then(|g| *g)
            .is_some_and(|t| t.elapsed() < SESSION_FRESH_TTL)
    }

    /// Starts the bundled local OvertCMS Core, waits until healthy, and signs in automatically.
    pub async fn start(self: &Arc<Self>, config_dir: &Path, http: &reqwest::Client) -> Result<String, String> {
        let _guard = self.lifecycle_lock.lock().await;
        self.start_locked(config_dir, http).await
    }

    async fn start_locked(self: &Arc<Self>, config_dir: &Path, http: &reqwest::Client) -> Result<String, String> {
        if let Some(existing) = self.base_url() {
            return Ok(existing);
        }
        let result = match core_binary() {
            Some(bin) => self.launch(&bin, config_dir, http).await,
            None => Err("The site engine is missing from this copy of Studio. Install Studio again.".into()),
        };
        self.set_start_error(result.as_ref().err().cloned());
        result
    }

    async fn launch(self: &Arc<Self>, bin: &Path, config_dir: &Path, http: &reqwest::Client) -> Result<String, String> {
        let core_dir = config_dir.join("core");
        let media_dir = core_dir.join("media");
        fs::create_dir_all(&media_dir).map_err(|e| format!("Could not create local Core data dir: {e}"))?;
        let creds = load_or_create_creds(&core_dir)?;
        let Some(port) = free_port(FIRST_CORE_PORT) else {
            return Err("No free localhost port for local OvertCMS Core.".into());
        };
        let bind = format!("127.0.0.1:{port}");
        let db_dsn = core_dir.join("overtcms.db").to_string_lossy().to_string();

        let mut cmd = tokio::process::Command::new(bin);
        crate::process_guard::hide_console_window(&mut cmd);
        cmd.arg("serve")
            .current_dir(&core_dir)
            .env_clear()
            .env("PATH", super::workspace::system_path_fallback())
            .env("HOME", &core_dir)
            .env("OVERTCMS_BIND", &bind)
            .env("OVERTCMS_DB_DRIVER", "sqlite")
            .env("OVERTCMS_DB_DSN", &db_dsn)
            .env("OVERTCMS_MEDIA_DRIVER", "local")
            .env("OVERTCMS_MEDIA_LOCAL_DIR", media_dir.to_string_lossy().as_ref())
            .env("OVERTCMS_SECRET_KEY", &creds.secret_key)
            .env("OVERTCMS_SETUP_TOKEN", &creds.setup_token)
            .env("OVERTCMS_AUTH_REQUIRED", "true")
            .env("OVERTCMS_COOKIE_SECURE", "false")
            .env("OVERTCMS_DEFAULT_SITE_NAME", "My Site")
            .env("OVERTCMS_DEFAULT_SITE_SLUG", "default")
            .env("OVERTCMS_MAX_SITES", "0")
            .env("OVERTCMS_MAX_USERS", "0")
            .env("OVERTCMS_LOG_LEVEL", "warn")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(windows)]
        {
            for key in ["SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PATHEXT", "PROGRAMDATA", "OS"] {
                if let Some(val) = std::env::var_os(key) {
                    cmd.env(key, val);
                }
            }
            cmd.env("USERPROFILE", &core_dir)
                .env("TEMP", &core_dir)
                .env("TMP", &core_dir);
        }
        #[cfg(unix)]
        cmd.process_group(0);

        self.append_log(config_dir, "studio", "Starting Core");
        let mut child = cmd.spawn().map_err(|e| format!("Could not start local OvertCMS Core: {e}"))?;
        let pid = child.id();
        if let Ok(mut d) = self.config_dir.write() {
            *d = Some(config_dir.to_path_buf());
        }
        if let Ok(mut g) = self.pid.lock() {
            *g = pid;
        }
        if let Some(p) = pid {
            crate::process_guard::register_child(config_dir, p, "localcore");
        }
        if let Some(stdout) = child.stdout.take() {
            let this = Arc::clone(self);
            let cfg_dir = config_dir.to_path_buf();
            tokio::spawn(async move {
                let mut reader = BufReader::new(stdout);
                let mut buf = Vec::new();
                while let Ok(n) = reader.read_until(b'\n', &mut buf).await {
                    if n == 0 {
                        break;
                    }
                    let line = String::from_utf8_lossy(&buf);
                    this.append_log(&cfg_dir, "out", line.trim_end_matches(&['\r', '\n'][..]));
                    buf.clear();
                }
            });
        }
        if let Some(stderr) = child.stderr.take() {
            let this = Arc::clone(self);
            let cfg_dir = config_dir.to_path_buf();
            tokio::spawn(async move {
                let mut reader = BufReader::new(stderr);
                let mut buf = Vec::new();
                while let Ok(n) = reader.read_until(b'\n', &mut buf).await {
                    if n == 0 {
                        break;
                    }
                    let line = String::from_utf8_lossy(&buf);
                    this.append_log(&cfg_dir, "err", line.trim_end_matches(&['\r', '\n'][..]));
                    buf.clear();
                }
            });
        }
        // Reap child and clear stale pid / base_url if Core exits unexpectedly so we never signal a recycled PID.
        let this = Arc::clone(self);
        let cfg_dir = config_dir.to_path_buf();
        let (exit_tx, mut exit_rx) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            let status = child.wait().await.map(|s| s.to_string()).unwrap_or_else(|e| e.to_string());
            if let Some(p) = pid {
                crate::process_guard::unregister_child(&cfg_dir, p);
            }
            let mut cleared = false;
            if let Ok(mut g) = this.pid.lock() {
                if *g == pid {
                    *g = None;
                    cleared = true;
                }
            }
            let was_running = cleared && this.base_url.write().ok().and_then(|mut b| b.take()).is_some();
            if was_running {
                this.set_start_error(Some(with_output(&format!("The site engine stopped unexpectedly ({status})."), &this.latest_output())));
                this.crashed.notify_one();
            }
            let _ = exit_tx.send(status);
        });

        let base = format!("http://{bind}");
        let health_url = format!("{base}/healthz");
        let mut ready = false;
        for _ in 0..150 {
            // A Core that has already exited (a damaged database, say) never answers: say why now.
            if let Ok(status) = exit_rx.try_recv() {
                tokio::time::sleep(Duration::from_millis(100)).await; // its last lines are still being read
                return Err(with_output(&format!("The site engine stopped while starting ({status})."), &self.latest_output()));
            }
            if let Ok(resp) = http.get(&health_url).timeout(Duration::from_millis(500)).send().await {
                if resp.status().is_success() {
                    ready = true;
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        if !ready {
            self.stop_now();
            return Err(with_output("The site engine did not answer in time.", &self.latest_output()));
        }

        if let Ok(mut g) = self.creds.write() {
            *g = Some(creds);
        }
        if let Ok(mut g) = self.base_url.write() {
            *g = Some(base.clone());
        }
        self.authenticate(http).await?;
        Ok(base)
    }

    async fn authenticate(&self, http: &reqwest::Client) -> Result<String, String> {
        let _guard = self.auth_lock.lock().await;
        self.authenticate_locked(http).await
    }

    async fn authenticate_locked(&self, http: &reqwest::Client) -> Result<String, String> {
        let Some(base) = self.base_url() else {
            return Err("Local Core is not running.".into());
        };
        let Some(creds) = self.creds.read().ok().and_then(|g| g.clone()) else {
            return Err("Local Core credentials missing.".into());
        };

        // Check whether first-run owner setup is needed.
        let status_res = http
            .get(format!("{base}/admin-api/v1/auth/status"))
            .timeout(Duration::from_secs(5))
            .send()
            .await
            .map_err(|e| format!("Local Core status check failed: {e}"))?;
        let status_json: Value = status_res.json().await.unwrap_or(Value::Null);
        let setup_required = status_json.get("setupRequired").and_then(Value::as_bool).unwrap_or(false);

        if setup_required {
            let setup_res = http
                .post(format!("{base}/admin-api/v1/auth/setup"))
                .header("Origin", &base)
                .json(&json!({
                    "setupToken": creds.setup_token,
                    "email": creds.email,
                    "password": creds.password,
                    "displayName": "Local Studio",
                }))
                .timeout(Duration::from_secs(10))
                .send()
                .await
                .map_err(|e| format!("Local Core setup failed: {e}"))?;
            if setup_res.status().is_success() {
                if let Ok(mut jar) = self.cookies.write() {
                    jar.clear();
                }
                if self.merge_set_cookies(setup_res.headers()) {
                    if let Some(c) = self.cookie_header() {
                        return Ok(c);
                    }
                }
            }
        }

        // Standard login to obtain a fresh local session cookie.
        let login_res = http
            .post(format!("{base}/admin-api/v1/auth/login"))
            .header("Origin", &base)
            .json(&json!({
                "email": creds.email,
                "password": creds.password,
            }))
            .timeout(Duration::from_secs(10))
            .send()
            .await
            .map_err(|e| format!("Local Core login failed: {e}"))?;
        if !login_res.status().is_success() {
            return Err(format!("Local Core authentication failed ({}).", login_res.status().as_u16()));
        }
        if let Ok(mut jar) = self.cookies.write() {
            jar.clear();
        }
        if !self.merge_set_cookies(login_res.headers()) {
            return Err("Local Core login returned no session cookies.".into());
        }
        self.cookie_header().ok_or_else(|| "Local Core login returned empty session cookies.".into())
    }

    /// Returns a fresh local Core cookie header, proactively re-authenticating if the session is
    /// missing or older than `SESSION_FRESH_TTL`.
    pub async fn ensure_fresh_auth(&self, http: &reqwest::Client) -> Option<String> {
        if self.is_session_fresh() {
            if let Some(c) = self.cookie_header() {
                return Some(c);
            }
        }
        let _guard = self.auth_lock.lock().await;
        if self.is_session_fresh() {
            if let Some(c) = self.cookie_header() {
                return Some(c);
            }
        }
        self.authenticate_locked(http).await.ok().or_else(|| self.cookie_header())
    }

    /// Returns a loopback-locked API key for the Core MCP calls of local CLI coding agents, cached in
    /// memory per site slug. Only Studio's own MCP proxy (`agent_mcp.rs`) uses it: the agent never
    /// gets it. It cannot publish or delete entries, delete media, or read form submissions.
    /// `approved` returns the key for one call the person approved, which can publish and delete.
    pub async fn ensure_agent_api_key(&self, http: &reqwest::Client, site_slug: &str, approved: bool) -> Option<String> {
        let slug = site_slug.trim();
        let slug = if slug.is_empty() { "default" } else { slug };
        let cached = agent_key_name(slug, approved);
        if let Ok(g) = self.agent_api_keys.read() {
            if let Some(existing) = g.get(&cached) {
                return Some(existing.clone());
            }
        }
        let _guard = self.agent_key_lock.lock().await;
        if let Ok(g) = self.agent_api_keys.read() {
            if let Some(existing) = g.get(&cached) {
                return Some(existing.clone());
            }
        }
        let mut scopes = vec![
            "delivery:read",
            "schema:read",
            "schema:write",
            "site:read",
            "site:write",
            "entries:read",
            "entries:write",
            "media:read",
            "media:write",
            "forms:read",
            "forms:write",
            "forms:submit",
        ];
        if approved {
            scopes.extend(["entries:publish", "entries:delete"]);
        }
        let plaintext = self
            .mint_site_api_key(
                http,
                slug,
                if approved { "OvertCMS Studio Approved Actions" } else { "OvertCMS Studio Local Agent" },
                "schema_admin",
                &scopes,
                600,
                10000,
            )
            .await?;
        if let Ok(mut g) = self.agent_api_keys.write() {
            g.insert(cached, plaintext.clone());
        }
        Some(plaintext)
    }

    /// Forgets a key Core no longer accepts, so the next call makes a new one.
    pub fn forget_agent_api_key(&self, site_slug: &str, approved: bool) {
        if let Ok(mut g) = self.agent_api_keys.write() {
            g.remove(&agent_key_name(site_slug, approved));
        }
    }

    /// Returns a loopback-locked read-only API key for Studio's local Canvas draft-preview proxy
    /// (`/__site-draft/{site}/delivery/v1/...`), cached in memory per site slug.
    pub async fn ensure_draft_preview_api_key(&self, http: &reqwest::Client, site_slug: &str) -> Option<String> {
        let slug = site_slug.trim();
        let slug = if slug.is_empty() { "default" } else { slug };
        if let Ok(g) = self.draft_preview_keys.read() {
            if let Some(existing) = g.get(slug) {
                return Some(existing.clone());
            }
        }
        let _guard = self.draft_key_lock.lock().await;
        if let Ok(g) = self.draft_preview_keys.read() {
            if let Some(existing) = g.get(slug) {
                return Some(existing.clone());
            }
        }
        let plaintext = self
            .mint_site_api_key(
                http,
                slug,
                "OvertCMS Studio Draft Preview",
                "agent_drafter",
                &["delivery:read", "entries:read"],
                1200,
                0,
            )
            .await?;
        if let Ok(mut g) = self.draft_preview_keys.write() {
            g.insert(slug.to_string(), plaintext.clone());
        }
        Some(plaintext)
    }

    #[allow(clippy::too_many_arguments)]
    async fn mint_site_api_key(
        &self,
        http: &reqwest::Client,
        slug: &str,
        key_name: &str,
        preset: &str,
        scopes: &[&str],
        rate_limit_rpm: u32,
        daily_write_cap: u32,
    ) -> Option<String> {
        let base = self.base_url()?;
        let cookie = self.ensure_fresh_auth(http).await?;

        // Remove any prior key with this exact Studio-managed name on this site so repeated launches never pile up keys.
        if let Ok(list_res) = http
            .get(format!("{base}/admin-api/v1/sites/{slug}/api-keys"))
            .header("Cookie", &cookie)
            .timeout(Duration::from_secs(5))
            .send()
            .await
        {
            if let Ok(val) = list_res.json::<Value>().await {
                if let Some(items) = val.get("apiKeys").and_then(Value::as_array) {
                    for item in items {
                        let name = item.get("name").and_then(Value::as_str).unwrap_or("");
                        let id = item.get("id").and_then(Value::as_str).unwrap_or("");
                        let revoked = item
                            .get("revokedAt")
                            .and_then(Value::as_str)
                            .is_some_and(|s| !s.trim().is_empty());
                        if name == key_name && !id.is_empty() && !revoked {
                            let _ = http
                                .delete(format!("{base}/admin-api/v1/sites/{slug}/api-keys/{id}"))
                                .header("Cookie", &cookie)
                                .header("Origin", &base)
                                .timeout(Duration::from_secs(5))
                                .send()
                                .await;
                        }
                    }
                }
            }
        }

        let mut payload = json!({
            "name": key_name,
            "preset": preset,
            "scopes": scopes,
            "allowedIps": ["127.0.0.1", "::1"],
            "rateLimitRpm": rate_limit_rpm,
        });
        if daily_write_cap > 0 {
            payload["dailyWriteCap"] = json!(daily_write_cap);
        }

        let create_res = http
            .post(format!("{base}/admin-api/v1/sites/{slug}/api-keys"))
            .header("Cookie", &cookie)
            .header("Origin", &base)
            .json(&payload)
            .timeout(Duration::from_secs(10))
            .send()
            .await
            .ok()?;
        if !create_res.status().is_success() {
            return None;
        }
        let body: Value = create_res.json().await.ok()?;
        let plaintext = body.get("plaintextKey").and_then(Value::as_str)?.trim().to_string();
        (!plaintext.is_empty()).then_some(plaintext)
    }

    /// Re-authenticates local Core after a `401 Unauthorized`, deduplicating concurrent refreshes
    /// that observed the same stale cookie header.
    pub async fn refresh_auth_if_stale(&self, http: &reqwest::Client, failed_cookie: Option<&str>) -> Option<String> {
        let _guard = self.auth_lock.lock().await;
        if let (Some(failed), Some(current)) = (failed_cookie, self.cookie_header()) {
            if current != failed && self.is_session_fresh() {
                return Some(current);
            }
        }
        self.authenticate_locked(http).await.ok()
    }

    /// Stops and restarts the bundled local OvertCMS Core engine and refreshes its session cookie.
    pub async fn restart(self: &Arc<Self>, config_dir: &Path, http: &reqwest::Client) -> Result<String, String> {
        let _guard = self.lifecycle_lock.lock().await;
        self.stop_now();
        if let Ok(mut g) = self.base_url.write() {
            *g = None;
        }
        if let Ok(mut g) = self.cookies.write() {
            g.clear();
        }
        if let Ok(mut g) = self.authenticated_at.write() {
            *g = None;
        }
        if let Ok(mut g) = self.agent_api_keys.write() {
            g.clear();
        }
        if let Ok(mut g) = self.draft_preview_keys.write() {
            g.clear();
        }
        tokio::time::sleep(Duration::from_millis(180)).await;
        self.start_locked(config_dir, http).await
    }

    pub fn stop_now(&self) {
        let taken = self.pid.lock().ok().and_then(|mut g| g.take());
        if let Some(pid) = taken {
            crate::process_guard::terminate_process_group(pid, 1500);
            if let Some(dir) = self.config_dir.read().ok().and_then(|d| d.clone()) {
                crate::process_guard::unregister_child(&dir, pid);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use reqwest::header::{HeaderMap, HeaderValue, SET_COOKIE};

    #[test]
    fn merges_rotated_cookies_and_drops_expired_ones() {
        let lc = LocalCore::default();
        let mut h1 = HeaderMap::new();
        h1.append(SET_COOKIE, HeaderValue::from_static("overtcms_access=old_a; Path=/; HttpOnly"));
        h1.append(SET_COOKIE, HeaderValue::from_static("overtcms_refresh=old_r; Path=/; HttpOnly"));
        assert!(lc.merge_set_cookies(&h1));
        assert_eq!(lc.cookie_header().as_deref(), Some("overtcms_access=old_a; overtcms_refresh=old_r"));
        assert!(lc.is_session_fresh());

        // Rotating access token preserves refresh token.
        let mut h2 = HeaderMap::new();
        h2.append(SET_COOKIE, HeaderValue::from_static("overtcms_access=new_a; Path=/; HttpOnly"));
        assert!(lc.merge_set_cookies(&h2));
        assert_eq!(lc.cookie_header().as_deref(), Some("overtcms_access=new_a; overtcms_refresh=old_r"));

        // Max-Age=0 clears the cookie.
        let mut h3 = HeaderMap::new();
        h3.append(SET_COOKIE, HeaderValue::from_static("overtcms_access=; Path=/; Max-Age=0"));
        lc.merge_set_cookies(&h3);
        assert_eq!(lc.cookie_header().as_deref(), Some("overtcms_refresh=old_r"));
    }

    #[cfg(unix)]
    fn fake_core(name: &str, script: &str) -> (PathBuf, PathBuf) {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("studio-core-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let bin = dir.join("fake-core");
        fs::write(&bin, format!("#!/bin/sh\n{script}\n")).unwrap();
        fs::set_permissions(&bin, fs::Permissions::from_mode(0o755)).unwrap();
        (dir, bin)
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_core_that_exits_while_starting_says_why_at_once() {
        let (dir, bin) = fake_core("exit", "echo 'database disk image is malformed password=hunter2hunter2' >&2; exit 3");
        let lc = Arc::new(LocalCore::default());
        let began = Instant::now();
        let err = lc.launch(&bin, &dir, &reqwest::Client::new()).await.unwrap_err();
        assert!(began.elapsed() < Duration::from_secs(5), "it waited for a process that had exited");
        assert!(err.contains("stopped while starting") && err.contains("database disk image is malformed"), "{err}");
        assert!(!err.contains("hunter2hunter2"), "{err}");
        assert!(lc.base_url().is_none());
        // Not a crash of a running Core: the supervisor must not start it over and over.
        assert!(tokio::time::timeout(Duration::from_millis(50), lc.wait_for_crash()).await.is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_error_quotes_only_the_latest_start() {
        let dir = std::env::temp_dir().join(format!("studio-core-quote-{}", std::process::id()));
        let lc = LocalCore::default();
        lc.append_log(&dir, "err", "an old problem");
        lc.append_log(&dir, "studio", "Starting Core");
        lc.append_log(&dir, "err", "the real problem");
        assert_eq!(lc.latest_output(), "the real problem");
        let _ = fs::remove_dir_all(&dir);
    }
}
