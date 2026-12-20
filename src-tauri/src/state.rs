//! What the servers share: the app, its settings, the launch's session token and the ports.

use crate::settings::{Connection, Settings};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::{Arc, RwLock};

pub type Shared = Arc<AppState>;

pub struct AppState {
    pub app: tauri::AppHandle,
    pub config_dir: PathBuf,
    pub settings: RwLock<Settings>,
    /// The window's session: random, new each launch, only ever sent in an HttpOnly cookie.
    pub token: String,
    pub http: reqwest::Client,
    /// One build at a time.
    pub build_lock: tokio::sync::Mutex<()>,
    pub version: String,
    /// What Studio is told as it happens: the dev server's state, the Canvas's pages, keys and picks.
    pub events: tokio::sync::broadcast::Sender<serde_json::Value>,
    /// The site on its dev server.
    pub dev: Arc<crate::server::devserver::DevServer>,
    /// The Canvas's browser views.
    pub canvas: Arc<crate::canvas::Canvas>,
    /// The AI agents a person is signed in to on this computer, and their sign-ins in progress.
    pub agents: crate::server::agents::Agents,
    /// A Google or GitHub sign-in to Cloud waiting for the person's browser to come back.
    pub cloud_auth: std::sync::Mutex<Option<crate::server::desktop::PendingAuth>>,
    port: AtomicU16,
    preview_port: AtomicU16,
}

impl AppState {
    pub fn new(app: tauri::AppHandle, config_dir: PathBuf, settings: Settings, version: String) -> Shared {
        let token = {
            use rand::RngCore;
            let mut b = [0u8; 32];
            rand::thread_rng().fill_bytes(&mut b);
            hex::encode(b)
        };
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(std::time::Duration::from_secs(10))
            .user_agent(format!("OvertCMS-Studio-Desktop/{version}"))
            .build()
            .expect("http client");
        let (port, preview_port) = (settings.port, settings.preview_port);
        let (events, _) = tokio::sync::broadcast::channel(512);
        Arc::new(Self {
            dev: Arc::new(crate::server::devserver::DevServer::new(events.clone())),
            canvas: Arc::new(crate::canvas::Canvas::new(events.clone())),
            cloud_auth: std::sync::Mutex::new(None),
            agents: Default::default(),
            events,
            app,
            config_dir,
            settings: RwLock::new(settings),
            token,
            http,
            build_lock: tokio::sync::Mutex::new(()),
            version,
            port: AtomicU16::new(port),
            preview_port: AtomicU16::new(preview_port),
        })
    }

    pub fn wanted_port(&self) -> u16 {
        self.settings.read().map(|s| s.port).unwrap_or(crate::settings::DEFAULT_PORT)
    }
    pub fn wanted_preview_port(&self) -> u16 {
        self.settings.read().map(|s| s.preview_port).unwrap_or(crate::settings::DEFAULT_PREVIEW_PORT)
    }

    /// Records the ports in use and remembers them for the next launch.
    pub fn set_ports(&self, port: u16, preview_port: u16) {
        self.port.store(port, Ordering::SeqCst);
        self.preview_port.store(preview_port, Ordering::SeqCst);
        self.update(|s| {
            s.port = port;
            s.preview_port = preview_port;
        });
    }

    pub fn port(&self) -> u16 {
        self.port.load(Ordering::SeqCst)
    }
    pub fn preview_port(&self) -> u16 {
        self.preview_port.load(Ordering::SeqCst)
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
