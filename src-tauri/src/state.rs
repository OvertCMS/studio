//! What the servers share: the app, its settings, the launch's session token and the ports.

use crate::settings::{Connection, Settings};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::{Arc, RwLock};

pub type Shared = Arc<AppState>;

pub struct AppState {
    pub app: tauri::AppHandle,
    pub config_dir: PathBuf,
    pub settings: RwLock<Settings>,
    /// The window's session: random, new each launch, only ever sent in an HttpOnly cookie.
    pub token: String,
    /// The bundled local Admin UI session token: isolated from Studio's main session cookie.
    pub admin_token: String,
    /// Per-launch secret embedded in `/__site-draft/{secret}/{siteSlug}/delivery/...` so other local
    /// processes cannot read unpublished drafts from Studio's loopback proxy.
    pub draft_secret: String,
    pub http: reqwest::Client,
    /// One build at a time.
    pub build_lock: tokio::sync::Mutex<()>,
    pub version: String,
    /// What Studio is told as it happens: the dev server's state, the Canvas's pages, keys and picks.
    pub events: tokio::sync::broadcast::Sender<serde_json::Value>,
    /// The site on its dev server.
    pub dev: Arc<crate::server::devserver::DevServer>,
    /// The bundled local OvertCMS Core engine running on 127.0.0.1.
    pub local_core: Arc<crate::server::localcore::LocalCore>,
    /// The Canvas's browser views.
    pub canvas: Arc<crate::canvas::Canvas>,
    /// The AI agents a person is signed in to on this computer, and their sign-ins in progress.
    pub agents: crate::server::agents::Agents,
    /// Studio's loopback MCP server for local CLI coding agents (`/__agent-mcp`).
    pub agent_mcp: crate::server::agent_mcp::AgentMcp,
    /// SQLite-backed local chat history and disk attachment storage.
    pub chats: Arc<crate::server::chats::ChatStore>,
    /// Built-in app auto-updater state and background check scheduler (`updates.rs`).
    pub updates: Arc<crate::updates::Updates>,
    /// A Google or GitHub sign-in to Cloud waiting for the person's browser to come back.
    pub cloud_auth: std::sync::Mutex<Option<crate::server::desktop::PendingAuth>>,
    port: AtomicU16,
    preview_port: AtomicU16,
    admin_port: AtomicU16,
    /// True while an in-window API-key chat turn is actively running.
    frontend_busy: AtomicBool,
}

impl AppState {
    pub fn new(app: tauri::AppHandle, config_dir: PathBuf, settings: Settings, version: String) -> Shared {
        let rand_token = || {
            use rand::RngCore;
            let mut b = [0u8; 32];
            rand::thread_rng().fill_bytes(&mut b);
            hex::encode(b)
        };
        let token = rand_token();
        let admin_token = rand_token();
        let draft_secret = rand_token();
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(std::time::Duration::from_secs(10))
            .user_agent(format!("OvertCMS-Studio-Desktop/{version}"))
            .build()
            .expect("http client");
        let (port, preview_port) = (settings.port, settings.preview_port);
        let (events, _) = tokio::sync::broadcast::channel(512);
        let updates = Arc::new(crate::updates::Updates::new(version.clone(), &config_dir, events.clone()));
        let chats = Arc::new(crate::server::chats::ChatStore::new(&config_dir));
        Arc::new(Self {
            dev: Arc::new(crate::server::devserver::DevServer::new(events.clone())),
            local_core: Arc::new(crate::server::localcore::LocalCore::default()),
            canvas: Arc::new(crate::canvas::Canvas::new(events.clone())),
            cloud_auth: std::sync::Mutex::new(None),
            agents: Default::default(),
            agent_mcp: Default::default(),
            chats,
            updates,
            events,
            app,
            config_dir,
            settings: RwLock::new(settings),
            token,
            admin_token,
            draft_secret,
            http,
            build_lock: tokio::sync::Mutex::new(()),
            version,
            port: AtomicU16::new(port),
            preview_port: AtomicU16::new(preview_port),
            admin_port: AtomicU16::new(0),
            frontend_busy: AtomicBool::new(false),
        })
    }

    pub fn wanted_port(&self) -> u16 {
        self.settings.read().map(|s| s.port).unwrap_or(crate::settings::DEFAULT_PORT)
    }
    pub fn wanted_preview_port(&self) -> u16 {
        self.settings.read().map(|s| s.preview_port).unwrap_or(crate::settings::DEFAULT_PREVIEW_PORT)
    }

    /// Records the active runtime ports without overwriting saved defaults on a one-time port conflict.
    /// Persisting a fallback port permanently shifts Studio's origin and strands localStorage chats/skills.
    pub fn set_ports(&self, port: u16, preview_port: u16) {
        self.port.store(port, Ordering::SeqCst);
        self.preview_port.store(preview_port, Ordering::SeqCst);
    }

    pub fn port(&self) -> u16 {
        self.port.load(Ordering::SeqCst)
    }
    pub fn preview_port(&self) -> u16 {
        self.preview_port.load(Ordering::SeqCst)
    }
    pub fn set_admin_port(&self, port: u16) {
        self.admin_port.store(port, Ordering::SeqCst);
    }
    pub fn admin_port(&self) -> u16 {
        self.admin_port.load(Ordering::SeqCst)
    }
    pub fn origin(&self) -> String {
        format!("http://127.0.0.1:{}", self.port())
    }
    pub fn preview_url(&self) -> String {
        format!("http://127.0.0.1:{}", self.preview_port())
    }

    pub fn active(&self) -> Option<Connection> {
        self.settings.read().ok().and_then(|s| s.active_connection().cloned())
    }

    pub fn set_frontend_busy(&self, busy: bool) {
        self.frontend_busy.store(busy, Ordering::SeqCst);
    }

    /// True when any chat turn (CLI or API-key), CLI install, or site build is currently running.
    pub fn has_active_work(&self) -> bool {
        self.frontend_busy.load(Ordering::SeqCst) || self.agents.has_active_work() || self.build_lock.try_lock().is_err()
    }

    /// Default directory where local Studio sites live (`~/OvertCMS Studio`).
    pub fn sites_root_dir(&self) -> PathBuf {
        std::env::var_os("HOME")
            .or_else(|| std::env::var_os("USERPROFILE"))
            .map(PathBuf::from)
            .unwrap_or_else(|| self.config_dir.clone())
            .join("OvertCMS Studio")
    }

    /// Ensures the built-in local Core connection exists, points at the live local Core URL,
    /// has a starter folder for the default site if empty, and is active by default (zero sign-in wall).
    pub fn ensure_local_connection(&self, core_url: String) {
        let default_dir = self.sites_root_dir().join("default");
        let mut need_default_unpack = false;
        self.update(|s| {
            let local_id = if let Some(c) = s.connections.iter_mut().find(|c| c.builtin || c.id == "local") {
                c.builtin = true;
                c.core_url = Some(core_url.clone());
                if c.active_site.is_none() {
                    c.active_site = Some("default".into());
                }
                if c.site_folders.is_empty() && c.workspace_dir.is_none() {
                    c.site_folders.insert("default".into(), default_dir.to_string_lossy().to_string());
                    need_default_unpack = true;
                }
                c.id.clone()
            } else {
                let mut c = Connection::local(core_url.clone());
                c.site_folders.insert("default".into(), default_dir.to_string_lossy().to_string());
                need_default_unpack = true;
                let id = c.id.clone();
                s.connections.insert(0, c);
                id
            };
            // Always open straight into Local Studio if no connection is active, the active one
            // is missing, or the previous config was pointing at Cloud-only mode.
            let active_is_usable_core = s
                .active_connection()
                .is_some_and(|c| c.kind == crate::settings::ConnectionKind::Core);
            if !active_is_usable_core {
                s.active = Some(local_id);
            }
        });
        if need_default_unpack && !default_dir.join("package.json").is_file() {
            let _ = crate::server::templates::unpack_template("blank", &default_dir);
        }
    }

    /// The Cloud connection for Cloud's API, made (and saved, not made active) when there is none,
    /// so a site on this computer can sign in to Cloud without leaving its own connection.
    pub fn cloud_connection(&self) -> Connection {
        if let Some(c) = self.settings.read().ok().and_then(|s| s.cloud_connection().cloned()) {
            return c;
        }
        let c = Connection::cloud();
        let made = c.clone();
        self.update(|s| {
            if s.cloud_connection().is_none() {
                s.connections.push(made);
            }
        });
        self.settings.read().ok().and_then(|s| s.cloud_connection().cloned()).unwrap_or(c)
    }

    pub fn snapshot(&self) -> Settings {
        self.settings.read().map(|s| s.clone()).unwrap_or_default()
    }

    /// Changes the settings and saves them.
    pub fn update<F: FnOnce(&mut Settings)>(&self, f: F) {
        if let Ok(mut s) = self.settings.write() {
            f(&mut s);
            let _ = s.save(&self.config_dir);
        }
    }
}
