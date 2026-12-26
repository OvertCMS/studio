//! What the app remembers between launches: its two ports (so the page's own storage, which is
//! kept per origin, survives a restart) and the connections, one of them active.
//!
//! Kept as JSON in the app's config folder. Secrets never go here: AI keys live in the keychain
//! (see `secrets.rs`) and Core and Cloud sessions are cookies held by the web view.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

pub const DEFAULT_PORT: u16 = 47821;
pub const DEFAULT_PREVIEW_PORT: u16 = 47822;
pub const CLOUD_API_URL: &str = "https://api.overtcms.com";
pub const CLOUD_APP_URL: &str = "https://app.overtcms.com";

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ConnectionKind {
    /// An OvertCMS Core at an address the person gives (their own server, or one on this Mac).
    Core,
    /// OvertCMS Cloud: the managed account, its projects and sites.
    Cloud,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Connection {
    pub id: String,
    pub kind: ConnectionKind,
    pub name: String,
    /// Core's origin, for `core` connections.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub core_url: Option<String>,
    /// The site's code on this computer (an Astro project), when there is one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_dir: Option<String>,
    /// The OvertCMS Cloud API, for `cloud` connections.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cloud_api_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cloud_app_url: Option<String>,
    /// Where this Core's admin is (the Canvas's Admin tab), once found or given.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub admin_url: Option<String>,
    /// True for Studio Desktop's built-in bundled OvertCMS Core engine.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub builtin: bool,
    /// Per-site code folders (`siteSlug -> folderPath`) for multi-site local Core workspaces.
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub site_folders: HashMap<String, String>,
    /// Currently open site slug inside this Core connection.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_site: Option<String>,
}

impl Connection {
    /// Built-in bundled local OvertCMS Core engine (zero setup, unlimited local sites).
    pub fn local(core_url: String) -> Self {
        Self {
            id: "local".into(),
            kind: ConnectionKind::Core,
            name: "Local Studio".into(),
            core_url: Some(core_url),
            workspace_dir: None,
            cloud_api_url: None,
            cloud_app_url: None,
            admin_url: None,
            builtin: true,
            site_folders: HashMap::new(),
            active_site: Some("default".into()),
        }
    }

    /// OvertCMS Cloud, at its usual addresses.
    pub fn cloud() -> Self {
        Self {
            id: new_id(),
            kind: ConnectionKind::Cloud,
            name: "OvertCMS Cloud".into(),
            core_url: None,
            workspace_dir: None,
            cloud_api_url: Some(CLOUD_API_URL.into()),
            cloud_app_url: Some(CLOUD_APP_URL.into()),
            admin_url: None,
            builtin: false,
            site_folders: HashMap::new(),
            active_site: None,
        }
    }

    pub fn active_site_slug(&self) -> String {
        self.active_site
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("default")
            .to_string()
    }

    /// The site code folder for the active site (per-site map first, then legacy single folder).
    pub fn active_workspace_dir(&self) -> Option<String> {
        let slug = self.active_site_slug();
        if let Some(dir) = self.site_folders.get(&slug).map(|s| s.trim()).filter(|s| !s.is_empty()) {
            return Some(dir.to_string());
        }
        self.workspace_dir.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string)
    }

    /// The OvertCMS Cloud API this connection talks to.
    pub fn cloud_api(&self) -> String {
        self.cloud_api_url.as_deref().unwrap_or(CLOUD_API_URL).trim().trim_end_matches('/').to_string()
    }

    /// The OvertCMS Cloud app origin this connection is associated with.
    pub fn cloud_app(&self) -> String {
        self.cloud_app_url.as_deref().unwrap_or(CLOUD_APP_URL).trim().trim_end_matches('/').to_string()
    }

    /// Prefix of the cookies this connection's server sets, so two Cores (or a Core and Cloud)
    /// never see, or sign out, each other's sessions on the shared 127.0.0.1 host.
    pub fn cookie_scope(&self) -> String {
        format!("ovd_{}__", self.id)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WindowBounds {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    #[serde(default)]
    pub maximized: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    #[serde(default = "default_port")]
    pub port: u16,
    #[serde(default = "default_preview_port")]
    pub preview_port: u16,
    #[serde(default)]
    pub connections: Vec<Connection>,
    #[serde(default)]
    pub active: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window: Option<WindowBounds>,
    /// True when `desktop.json` could not be read due to an IO error (not missing/corrupt).
    /// Prevents defaults from overwriting an unreadable settings file.
    #[serde(skip)]
    pub persistence_blocked: bool,
}

fn default_port() -> u16 {
    DEFAULT_PORT
}
fn default_preview_port() -> u16 {
    DEFAULT_PREVIEW_PORT
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            port: DEFAULT_PORT,
            preview_port: DEFAULT_PREVIEW_PORT,
            connections: vec![],
            active: None,
            window: None,
            persistence_blocked: false,
        }
    }
}

impl Settings {
    fn file(dir: &Path) -> PathBuf {
        dir.join("desktop.json")
    }

    pub fn load(dir: &Path) -> Self {
        let path = Self::file(dir);
        match fs::read(&path) {
            Ok(raw) => match serde_json::from_slice::<Settings>(&raw) {
                Ok(s) => s,
                Err(_) => {
                    // Preserve a corrupt settings file before falling back so sites/connections are never silently lost.
                    let stamp = std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .map(|d| d.as_secs())
                        .unwrap_or(0);
                    let backup = dir.join(format!("desktop.json.corrupt.{stamp}"));
                    let _ = fs::copy(&path, &backup);
                    Self::default()
                }
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Self::default(),
            Err(e) => {
                eprintln!("OvertCMS Studio: settings could not be read, so changes to them are not saved: {e}");
                // Transient IO/permission error: keep defaults in memory without overwriting disk.
                let mut s = Self::default();
                s.persistence_blocked = true;
                s
            }
        }
    }

    pub fn save(&self, dir: &Path) -> std::io::Result<()> {
        if self.persistence_blocked {
            return Ok(());
        }
        fs::create_dir_all(dir)?;
        let tmp = dir.join("desktop.json.tmp");
        fs::write(&tmp, serde_json::to_vec_pretty(self).unwrap_or_default())?;
        crate::process_guard::rename_retry(&tmp, &Self::file(dir))
    }

    pub fn active_connection(&self) -> Option<&Connection> {
        let id = self.active.as_deref()?;
        self.connections.iter().find(|c| c.id == id)
    }

    /// The Cloud account Studio uses: the active connection when it is Cloud, else the saved Cloud
    /// connection (a site on this computer links, syncs and goes live through it, signed in once).
    pub fn cloud_connection(&self) -> Option<&Connection> {
        self.active_connection().filter(|c| c.kind == ConnectionKind::Cloud).or_else(|| self.connections.iter().find(|c| c.kind == ConnectionKind::Cloud))
    }
}

/// A short random id for a new connection.
pub fn new_id() -> String {
    use rand::Rng;
    let n: u32 = rand::thread_rng().gen();
    format!("{n:08x}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_file_that_is_not_text_is_set_aside_and_settings_save_again() {
        let dir = std::env::temp_dir().join(format!("studio-settings-bytes-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(Settings::file(&dir), [0x7b, 0xff, 0xfe]).unwrap();
        let s = Settings::load(&dir);
        assert!(!s.persistence_blocked);
        s.save(&dir).unwrap();
        assert!(serde_json::from_slice::<serde_json::Value>(&fs::read(Settings::file(&dir)).unwrap()).is_ok());
        assert!(fs::read_dir(&dir).unwrap().flatten().any(|f| f.file_name().to_string_lossy().contains("corrupt")));
        let _ = fs::remove_dir_all(&dir);
    }
}
