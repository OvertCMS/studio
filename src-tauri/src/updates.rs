//! Built-in auto-updater powered by `tauri-plugin-updater` (called strictly from Rust).
//!
//! - Routes under `/desktop-api/v1/update`: `GET`, `POST /check`, `POST /download`, `POST /install`.
//! - Broadcasts `{"type": "update", ...}` onto `AppState::events` whenever state changes.
//! - Background checks run 15 seconds after launch and every 6 hours (errors stay silent).
//! - Stops agents, dev server, and local Core before installing, and records the target version
//!   in `<config_dir>/pending-update.json` so a failed swap is reported on next launch.

use crate::server::{error, json_response};
use crate::state::Shared;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode};
use axum::response::Response;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_updater::{Update, UpdaterExt};
use tokio::sync::Mutex as AsyncMutex;

pub const RELEASES_PAGE_URL: &str = "https://github.com/OvertCMS/studio/releases";

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateSnapshot {
    pub status: &'static str,
    pub current_version: String,
    pub version: Option<String>,
    pub notes: Option<String>,
    pub percent: Option<u8>,
    pub message: Option<String>,
    pub releases_url: &'static str,
}

impl UpdateSnapshot {
    pub fn idle(current_version: String) -> Self {
        Self {
            status: "idle",
            current_version,
            version: None,
            notes: None,
            percent: None,
            message: None,
            releases_url: RELEASES_PAGE_URL,
        }
    }
}

#[derive(Serialize, Deserialize)]
struct PendingUpdateMarker {
    target_version: String,
}

fn pending_marker_path(config_dir: &Path) -> PathBuf {
    config_dir.join("pending-update.json")
}

/// Checks if a previous install recorded a target version that did not take effect.
pub fn consume_pending_update_warning(config_dir: &Path, current_version: &str) -> Option<String> {
    let path = pending_marker_path(config_dir);
    let raw = std::fs::read_to_string(&path).ok()?;
    let _ = std::fs::remove_file(&path);
    let marker: PendingUpdateMarker = serde_json::from_str(&raw).ok()?;
    let target = marker.target_version.trim().trim_start_matches(['v', 'V']);
    let cur = current_version.trim().trim_start_matches(['v', 'V']);
    if !target.is_empty() && target != cur {
        Some(format!(
            "Update to v{target} was not applied (still on v{cur}). You can download it from the releases page."
        ))
    } else {
        None
    }
}

fn record_pending_update(config_dir: &Path, target_version: &str) {
    let _ = std::fs::create_dir_all(config_dir);
    let path = pending_marker_path(config_dir);
    if let Ok(bytes) = serde_json::to_vec(&PendingUpdateMarker {
        target_version: target_version.to_string(),
    }) {
        let _ = std::fs::write(path, bytes);
    }
}

/// Returns an explanatory error if the app is running from a mounted DMG or read-only folder.
pub fn check_writable_install_location(exe_path: Option<&Path>) -> Result<(), String> {
    let Some(exe) = exe_path else { return Ok(()) };
    let s = exe.to_string_lossy();
    #[cfg(target_os = "macos")]
    {
        if s.starts_with("/Volumes/") || s.contains("/AppTranslocation/") {
            return Err("Move OvertCMS Studio to your Applications folder to install updates.".into());
        }
        // Check writability of the enclosing `.app` bundle's parent directory.
        let mut cur = exe;
        while let Some(parent) = cur.parent() {
            if cur.extension().and_then(|e| e.to_str()) == Some("app") {
                if let Ok(meta) = std::fs::metadata(parent) {
                    if meta.permissions().readonly() {
                        return Err("Move OvertCMS Studio to your Applications folder to install updates.".into());
                    }
                }
                break;
            }
            cur = parent;
        }
    }
    Ok(())
}

/// Classifies updater check errors into plain, actionable messages (never a single generic message).
pub fn classify_check_error(err: &str) -> String {
    let low = err.to_ascii_lowercase();
    if low.contains("404") || low.contains("not found") || low.contains("valid release json") || low.contains("latest.json") {
        "No published update release is available yet.".into()
    } else if low.contains("403") || low.contains("429") || low.contains("rate limit") {
        "GitHub rate-limited the update check. Try again in a few minutes.".into()
    } else if low.contains("dns")
        || low.contains("connect")
        || low.contains("timed out")
        || low.contains("network")
        || low.contains("offline")
        || low.contains("error sending request")
    {
        "Could not reach GitHub to check for updates. Check your internet connection.".into()
    } else {
        format!("Update check failed: {err}")
    }
}

struct PendingRelease {
    update: Update,
    downloaded: Option<Vec<u8>>,
}

pub struct Updates {
    state: Mutex<UpdateSnapshot>,
    pending: AsyncMutex<Option<PendingRelease>>,
    op_lock: AsyncMutex<()>,
    events: tokio::sync::broadcast::Sender<Value>,
}

impl Updates {
    pub fn new(current_version: String, config_dir: &Path, events: tokio::sync::broadcast::Sender<Value>) -> Self {
        let mut init = UpdateSnapshot::idle(current_version.clone());
        if let Some(warn) = consume_pending_update_warning(config_dir, &current_version) {
            init.status = "error";
            init.message = Some(warn);
        }
        Self {
            state: Mutex::new(init),
            pending: AsyncMutex::new(None),
            op_lock: AsyncMutex::new(()),
            events,
        }
    }

    pub fn snapshot(&self) -> UpdateSnapshot {
        self.state
            .lock()
            .map(|s| s.clone())
            .unwrap_or_else(|_| UpdateSnapshot::idle(String::new()))
    }

    fn set(&self, f: impl FnOnce(&mut UpdateSnapshot)) {
        let next = self.state.lock().ok().map(|mut s| {
            f(&mut s);
            s.clone()
        });
        if let Some(snap) = next {
            let mut v = serde_json::to_value(&snap).unwrap_or_else(|_| json!({}));
            if let Some(obj) = v.as_object_mut() {
                obj.insert("type".into(), json!("update"));
            }
            let _ = self.events.send(v);
        }
    }
}

/// Starts the background check loop: 15 seconds after launch, then every 6 hours.
pub fn spawn_background_checks(st: Shared) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(15)).await;
        loop {
            let _ = check(&st, false).await;
            tokio::time::sleep(Duration::from_secs(6 * 60 * 60)).await;
        }
    });
}

/// Checks the configured GitHub `latest.json` endpoint via `tauri-plugin-updater`.
pub async fn check(st: &Shared, manual: bool) -> UpdateSnapshot {
    let _guard = st.updates.op_lock.lock().await;
    let cur = st.updates.snapshot();
    // Do not clobber an active download, already-downloaded update, or active install (N16).
    if matches!(cur.status, "downloading" | "installing") || (!manual && cur.status == "ready") {
        return cur;
    }
    let was_ready = cur.status == "ready";
    if manual && !was_ready {
        st.updates.set(|s| {
            s.status = "checking";
            s.message = None;
            s.percent = None;
        });
    }
    let updater = match st.app.updater() {
        Ok(u) => u,
        Err(e) => {
            if manual && !was_ready {
                let msg = classify_check_error(&e.to_string());
                st.updates.set(|s| {
                    s.status = "error";
                    s.message = Some(msg);
                });
            }
            return st.updates.snapshot();
        }
    };
    let checked = match tokio::time::timeout(Duration::from_secs(20), updater.check()).await {
        Ok(res) => res,
        Err(_) => {
            if manual && !was_ready {
                st.updates.set(|s| {
                    s.status = "error";
                    s.message = Some("Update check timed out after 20 seconds. Check your internet connection.".into());
                });
            }
            return st.updates.snapshot();
        }
    };
    match checked {
        Ok(Some(update)) => {
            let ver = update.version.clone();
            let notes = update.body.clone().filter(|b| !b.trim().is_empty());
            {
                let mut p = st.updates.pending.lock().await;
                let keep_downloaded = p
                    .as_ref()
                    .filter(|pr| pr.update.version == ver && pr.downloaded.is_some())
                    .and_then(|pr| pr.downloaded.clone());
                *p = Some(PendingRelease {
                    update,
                    downloaded: keep_downloaded.clone(),
                });
                let ready = keep_downloaded.is_some();
                st.updates.set(|s| {
                    s.status = if ready { "ready" } else { "available" };
                    s.version = Some(ver);
                    s.notes = notes;
                    s.percent = ready.then_some(100);
                    s.message = None;
                });
            }
        }
        Ok(None) => {
            *st.updates.pending.lock().await = None;
            if manual {
                st.updates.set(|s| {
                    s.status = "upToDate";
                    s.version = None;
                    s.notes = None;
                    s.percent = None;
                    s.message = Some(format!("OvertCMS Studio v{} is up to date.", s.current_version));
                });
            } else if cur.status == "available" {
                st.updates.set(|s| *s = UpdateSnapshot::idle(s.current_version.clone()));
            }
        }
        Err(e) => {
            if manual && !was_ready {
                let msg = classify_check_error(&e.to_string());
                st.updates.set(|s| {
                    s.status = "error";
                    s.message = Some(msg);
                });
            }
        }
    }
    st.updates.snapshot()
}

/// Downloads and verifies the pending update signature into memory.
pub async fn download(st: &Shared) -> Result<UpdateSnapshot, String> {
    let _guard = st.updates.op_lock.lock().await;
    if let Err(msg) = check_writable_install_location(std::env::current_exe().ok().as_deref()) {
        st.updates.set(|s| {
            s.status = "error";
            s.message = Some(msg.clone());
        });
        return Err(msg);
    }
    let mut p = st.updates.pending.lock().await;
    let Some(rel) = p.as_mut() else {
        return Err("No update is waiting to be downloaded. Check for updates first.".into());
    };
    if rel.downloaded.is_some() {
        st.updates.set(|s| {
            s.status = "ready";
            s.percent = Some(100);
            s.message = None;
        });
        return Ok(st.updates.snapshot());
    }
    let ver = rel.update.version.clone();
    st.updates.set(|s| {
        s.status = "downloading";
        s.version = Some(ver.clone());
        s.percent = Some(0);
        s.message = None;
    });
    let st_prog = st.clone();
    let downloaded_acc = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
    let last_pct = std::sync::Arc::new(std::sync::atomic::AtomicU8::new(0));
    let dl_acc = downloaded_acc.clone();
    let lp = last_pct.clone();
    let res = rel
        .update
        .download(
            move |chunk_len, content_len| {
                let total = dl_acc.fetch_add(chunk_len as u64, std::sync::atomic::Ordering::Relaxed) + chunk_len as u64;
                if let Some(expected) = content_len.filter(|c| *c > 0) {
                    let pct = ((total.saturating_mul(100)) / expected).min(99) as u8;
                    let prev = lp.load(std::sync::atomic::Ordering::Relaxed);
                    if pct >= prev.saturating_add(2) || pct == 99 {
                        lp.store(pct, std::sync::atomic::Ordering::Relaxed);
                        st_prog.updates.set(|s| {
                            s.status = "downloading";
                            s.percent = Some(pct);
                        });
                    }
                }
            },
            || {},
        )
        .await;
    match res {
        Ok(bytes) => {
            rel.downloaded = Some(bytes);
            st.updates.set(|s| {
                s.status = "ready";
                s.percent = Some(100);
                s.message = None;
            });
            Ok(st.updates.snapshot())
        }
        Err(e) => {
            let msg = format!("Could not download update v{ver}: {e}");
            st.updates.set(|s| {
                s.status = "available";
                s.percent = None;
                s.message = Some(msg.clone());
            });
            Err(msg)
        }
    }
}

/// Stops agents/dev/Core, installs the downloaded update, and restarts Studio.
pub async fn install_and_restart(st: &Shared, force: bool) -> Result<UpdateSnapshot, (StatusCode, &'static str, String)> {
    let _guard = st.updates.op_lock.lock().await;
    if let Err(msg) = check_writable_install_location(std::env::current_exe().ok().as_deref()) {
        st.updates.set(|s| {
            s.status = "error";
            s.message = Some(msg.clone());
        });
        return Err((StatusCode::BAD_REQUEST, "update_location_readonly", msg));
    }
    if !force && st.has_active_work() {
        return Err((
            StatusCode::CONFLICT,
            "update_busy",
            "Work is still in progress (an agent or site build is running). Restarting stops it immediately.".into(),
        ));
    }
    let mut p = st.updates.pending.lock().await;
    let Some(rel) = p.as_ref() else {
        return Err((StatusCode::CONFLICT, "update_not_ready", "No downloaded update is ready to install.".into()));
    };
    let Some(bytes) = rel.downloaded.clone() else {
        return Err((StatusCode::CONFLICT, "update_not_ready", "Download the update before installing.".into()));
    };
    let target_ver = rel.update.version.clone();
    st.updates.set(|s| {
        s.status = "installing";
        s.message = Some(format!("Installing v{target_ver}…"));
    });
    record_pending_update(&st.config_dir, &target_ver);

    // Stop child services cleanly before replacing the bundle (P1-15 + Section 5).
    st.agents.stop_all();
    st.dev.stop_now();
    st.local_core.stop_now();

    if let Err(e) = rel.update.install(bytes) {
        let _ = std::fs::remove_file(pending_marker_path(&st.config_dir));
        // Bring BOTH local Core (full restart clearing cached base_url/cookies) AND the active
        // site's dev server back so local sites remain usable after a failed update (N8).
        if let Ok(core_url) = st.local_core.restart(&st.config_dir, &st.http).await {
            st.ensure_local_connection(core_url);
        }
        if let Some(conn) = st.active() {
            let st_dev = st.clone();
            tokio::spawn(async move {
                st_dev.dev.restart(&st_dev, &conn).await;
            });
        }
        let msg = format!("Could not install update v{target_ver}: {e}");
        st.updates.set(|s| {
            s.status = "ready";
            s.message = Some(msg.clone());
        });
        return Err((StatusCode::INTERNAL_SERVER_ERROR, "update_install_failed", msg));
    }
    *p = None;
    crate::allow_force_quit();
    st.app.restart();
}

/// Called from the native macOS/desktop menu bar "Check for Updates…".
pub async fn check_from_menu(st: Shared) {
    let snap = check(&st, true).await;
    match snap.status {
        "available" => {
            let ver = snap.version.clone().unwrap_or_default();
            let st_dl = st.clone();
            st.app
                .dialog()
                .message(format!(
                    "OvertCMS Studio v{ver} is available (you are on v{}).\n\nDownload it now?",
                    snap.current_version
                ))
                .title("Update Available")
                .kind(MessageDialogKind::Info)
                .buttons(MessageDialogButtons::OkCancelCustom(
                    "Download Update".to_string(),
                    "Later".to_string(),
                ))
                .show(move |ok| {
                    if ok {
                        tauri::async_runtime::spawn(async move {
                            let _ = download(&st_dl).await;
                        });
                    }
                });
        }
        "ready" => {
            let ver = snap.version.clone().unwrap_or_default();
            let st_inst = st.clone();
            let busy_warn = if st.has_active_work() {
                "\n\nAn agent or build is currently running. Restarting now will stop it."
            } else {
                ""
            };
            st.app
                .dialog()
                .message(format!(
                    "OvertCMS Studio v{ver} is downloaded and ready.{busy_warn}\n\nRestart Studio to apply the update?"
                ))
                .title("Restart to Update")
                .kind(if busy_warn.is_empty() { MessageDialogKind::Info } else { MessageDialogKind::Warning })
                .buttons(MessageDialogButtons::OkCancelCustom(
                    "Restart Now".to_string(),
                    "Later".to_string(),
                ))
                .show(move |ok| {
                    if ok {
                        tauri::async_runtime::spawn(async move {
                            let _ = install_and_restart(&st_inst, true).await;
                        });
                    }
                });
        }
        "upToDate" => {
            st.app
                .dialog()
                .message(format!("OvertCMS Studio v{} is up to date.", snap.current_version))
                .title("No Updates Available")
                .kind(MessageDialogKind::Info)
                .show(|_| {});
        }
        _ => {
            let msg = snap
                .message
                .unwrap_or_else(|| format!("You are running OvertCMS Studio v{}.", snap.current_version));
            let app_open = st.app.clone();
            st.app
                .dialog()
                .message(msg)
                .title("Check for Updates")
                .kind(MessageDialogKind::Info)
                .buttons(MessageDialogButtons::OkCancelCustom(
                    "Open Releases Page".to_string(),
                    "Close".to_string(),
                ))
                .show(move |open| {
                    if open {
                        let _ = app_open.opener().open_url(RELEASES_PAGE_URL, None::<&str>);
                    }
                });
        }
    }
}

pub async fn handle(st: &Shared, method: &Method, rest: &[&str], req: Request<Body>) -> Response {
    match (method.clone(), rest) {
        (Method::GET, []) => json_response(StatusCode::OK, serde_json::to_value(st.updates.snapshot()).unwrap_or(Value::Null)),
        (Method::POST, ["check"]) => {
            let snap = check(st, true).await;
            json_response(StatusCode::OK, serde_json::to_value(snap).unwrap_or(Value::Null))
        }
        (Method::POST, ["download"]) => match download(st).await {
            Ok(snap) => json_response(StatusCode::OK, serde_json::to_value(snap).unwrap_or(Value::Null)),
            Err(msg) => error(StatusCode::BAD_GATEWAY, "update_download_failed", &msg),
        },
        (Method::POST, ["install"]) => {
            let force = axum::body::to_bytes(req.into_body(), 4 * 1024)
                .await
                .ok()
                .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
                .and_then(|v| v.get("force").and_then(Value::as_bool))
                .unwrap_or(false);
            match install_and_restart(st, force).await {
                Ok(snap) => json_response(StatusCode::OK, serde_json::to_value(snap).unwrap_or(Value::Null)),
                Err((status, code, msg)) => error(status, code, &msg),
            }
        }
        _ => error(StatusCode::NOT_FOUND, "not_found", "Unknown update route"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_update_check_errors_clearly() {
        assert!(classify_check_error("HTTP 404 Not Found fetching latest.json").contains("No published update"));
        assert!(classify_check_error("HTTP 429 rate limit exceeded").contains("rate-limited"));
        assert!(classify_check_error("dns error: failed to lookup host").contains("internet connection"));
    }

    #[test]
    fn detects_pending_update_mismatch_and_clears_marker() {
        let dir = std::env::temp_dir().join(format!("overtcms-update-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        record_pending_update(&dir, "0.4.2");

        // Mismatch warns once and deletes the marker.
        let warn = consume_pending_update_warning(&dir, "0.4.1").expect("should warn on mismatch");
        assert!(warn.contains("0.4.2"));
        assert!(warn.contains("0.4.1"));
        assert!(consume_pending_update_warning(&dir, "0.4.1").is_none());

        // Matching version does not warn.
        record_pending_update(&dir, "0.4.2");
        assert!(consume_pending_update_warning(&dir, "0.4.2").is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn state_machine_broadcasts_transitions() {
        let dir = std::env::temp_dir().join(format!("overtcms-update-sm-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let (tx, mut rx) = tokio::sync::broadcast::channel(8);
        let u = Updates::new("0.4.0".into(), &dir, tx);
        assert_eq!(u.snapshot().status, "idle");

        u.set(|s| {
            s.status = "available";
            s.version = Some("0.4.1".into());
        });
        let ev = rx.try_recv().expect("broadcast event");
        assert_eq!(ev["type"], "update");
        assert_eq!(ev["status"], "available");
        assert_eq!(ev["version"], "0.4.1");

        u.set(|s| {
            s.status = "downloading";
            s.percent = Some(42);
        });
        let ev2 = rx.try_recv().expect("progress event");
        assert_eq!(ev2["status"], "downloading");
        assert_eq!(ev2["percent"], 42);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn rejects_dmg_volume_install_location() {
        let err = check_writable_install_location(Some(Path::new("/Volumes/OvertCMS Studio/OvertCMS Studio.app/Contents/MacOS/overtcms-studio")))
            .expect_err("DMG volume must be rejected");
        assert!(err.contains("Applications"));
    }
}
