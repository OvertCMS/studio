//! The bundled OvertCMS Core engine running locally inside Studio Desktop.
//!
//! Starts automatically on 127.0.0.1 when Studio launches, stores SQLite + media in the app's
//! config directory, auto-bootstraps a private owner account (0600 credentials file), and keeps a
//! live session cookie so Studio never shows a setup or login wall for local development.
//! Unlimited local sites (`OVERTCMS_MAX_SITES=0`); stops cleanly when Studio quits.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Mutex, RwLock};
use std::time::Duration;

const FIRST_CORE_PORT: u16 = 47825;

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
    cookie: RwLock<String>,
    creds: RwLock<Option<CoreCreds>>,
    pid: Mutex<Option<u32>>,
    auth_lock: tokio::sync::Mutex<()>,
}

impl Default for LocalCore {
    fn default() -> Self {
        Self {
            base_url: RwLock::new(None),
            cookie: RwLock::new(String::new()),
            creds: RwLock::new(None),
            pid: Mutex::new(None),
            auth_lock: tokio::sync::Mutex::new(()),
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
    fs::rename(&tmp, &file).map_err(|e| e.to_string())?;
    Ok(creds)
}

/// Finds the bundled `overtcms` binary in `Contents/Resources/bin/` (macOS), `bin/` (Windows/Linux),
/// `src-tauri/resources/bin/` (dev), or next to the app executable.
pub fn core_binary() -> Option<PathBuf> {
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
    // Dev build fallback
    dirs.push(Path::new(env!("CARGO_MANIFEST_DIR")).join("resources").join("bin"));
    for d in dirs {
        for name in ["overtcms", "overtcms.exe"] {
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

fn extract_cookies(headers: &reqwest::header::HeaderMap) -> String {
    headers
        .get_all(reqwest::header::SET_COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .filter_map(|raw| raw.split(';').next().map(str::trim))
        .filter(|pair| pair.contains('='))
        .collect::<Vec<_>>()
        .join("; ")
}

impl LocalCore {
    pub fn base_url(&self) -> Option<String> {
        self.base_url.read().ok().and_then(|g| g.clone())
    }

    pub fn cookie_header(&self) -> Option<String> {
        self.cookie.read().ok().map(|g| g.clone()).filter(|s| !s.is_empty())
    }

    /// Starts the bundled local OvertCMS Core, waits until healthy, and signs in automatically.
    pub async fn start(&self, config_dir: &Path, http: &reqwest::Client) -> Result<String, String> {
        if let Some(existing) = self.base_url() {
            return Ok(existing);
        }
        let Some(bin) = core_binary() else {
            return Err("Bundled OvertCMS Core binary not found.".into());
        };
        let core_dir = config_dir.join("core");
        let media_dir = core_dir.join("media");
        fs::create_dir_all(&media_dir).map_err(|e| format!("Could not create local Core data dir: {e}"))?;
        let creds = load_or_create_creds(&core_dir)?;
        let Some(port) = free_port(FIRST_CORE_PORT) else {
            return Err("No free localhost port for local OvertCMS Core.".into());
        };
        let bind = format!("127.0.0.1:{port}");
        let db_dsn = core_dir.join("overtcms.db").to_string_lossy().to_string();

        let mut cmd = tokio::process::Command::new(&bin);
        cmd.arg("serve")
            .current_dir(&core_dir)
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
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
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        #[cfg(unix)]
        cmd.process_group(0);

        let mut child = cmd.spawn().map_err(|e| format!("Could not start local OvertCMS Core: {e}"))?;
        let pid = child.id();
        if let Ok(mut g) = self.pid.lock() {
            *g = pid;
        }
        // Keep child reaped if it exits unexpectedly.
        tokio::spawn(async move {
            let _ = child.wait().await;
        });

        let base = format!("http://{bind}");
        let health_url = format!("{base}/healthz");
        let mut ready = false;
        for _ in 0..150 {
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
            return Err("Local OvertCMS Core did not become healthy in time.".into());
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
            let cookies = extract_cookies(setup_res.headers());
            if setup_res.status().is_success() && !cookies.is_empty() {
                if let Ok(mut g) = self.cookie.write() {
                    *g = cookies.clone();
                }
                return Ok(cookies);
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
        let cookies = extract_cookies(login_res.headers());
        if !login_res.status().is_success() || cookies.is_empty() {
            return Err(format!("Local Core authentication failed ({}).", login_res.status().as_u16()));
        }
        if let Ok(mut g) = self.cookie.write() {
            *g = cookies.clone();
        }
        Ok(cookies)
    }

    pub async fn refresh_auth(&self, http: &reqwest::Client) -> Option<String> {
        self.authenticate(http).await.ok()
    }

    /// Stops and restarts the bundled local OvertCMS Core engine and refreshes its session cookie.
    pub async fn restart(&self, config_dir: &Path, http: &reqwest::Client) -> Result<String, String> {
        self.stop_now();
        if let Ok(mut g) = self.base_url.write() {
            *g = None;
        }
        if let Ok(mut g) = self.cookie.write() {
            g.clear();
        }
        tokio::time::sleep(Duration::from_millis(180)).await;
        self.start(config_dir, http).await
    }

    pub fn stop_now(&self) {
        if let Ok(mut g) = self.pid.lock() {
            if let Some(pid) = g.take() {
                #[cfg(unix)]
                unsafe {
                    libc::kill(-(pid as i32), libc::SIGTERM);
                }
                #[cfg(not(unix))]
                let _ = pid;
            }
        }
    }
}
