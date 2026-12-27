//! `/studio-config.json` for the desktop, and `/desktop-api/v1/…`: what only the app can do.
//!
//! - `GET  /state`                      the connections and the active one
//! - `POST /connections`                add one (a Core and maybe a site folder, or OvertCMS Cloud) and use it
//! - `POST /connections/{id}/activate`  use another
//! - `DELETE /connections/{id}`         forget one (its folder and its Core are left as they are)
//! - `POST /pick-folder`                the system's folder picker
//! - `POST /open-external`              an address in the person's own browser
//! - `POST /save-download?name=…`       a file into Downloads, shown in the Finder
//! - `GET|PUT|DELETE /secrets/{name}`   the keychain (allow-listed names only)
//! - `GET  /events`                     what Studio is told as it happens (Server-Sent Events)
//! - `POST /cloud-auth/start`           Google or GitHub sign-in to Cloud, in the person's browser
//! - `GET  /cloud-auth/result`          …its one-time code, once the browser is back (`DELETE /cloud-auth` cancels)
//! - `GET|PUT|DELETE /cloud-link`       the Cloud site a site on this computer syncs with (sync.rs)
//! - `GET /published-sites`             which sites on this computer are online, and where (sync.rs)
//! - `/dev/…`                           the site's dev server (devserver.rs)
//! - `/canvas/…`                        the Canvas's browser views (canvas_api.rs)
//! - `/agents/…`                        AI agents signed in on this computer (agents.rs)

use super::{error, json_response};
use crate::secrets;
use crate::settings::{new_id, Connection, ConnectionKind, CLOUD_APP_URL};
use crate::state::Shared;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode};
use axum::response::Response;
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

pub fn studio_config(st: &Shared) -> Response {
    let conn = st.active();
    let mut cfg = json!({
        "desktop": {
            "version": st.version,
            "platform": std::env::consts::OS,
            "connection": conn.as_ref().map(public_conn),
        }
    });
    if conn.as_ref().is_none_or(|c| c.builtin) {
        if let Some(e) = st.local_core.start_error() {
            cfg["desktop"]["coreError"] = json!(e);
        }
    }
    if let Some(c) = &conn {
        match c.kind {
            ConnectionKind::Core => {
                // Cloud stays in reach (through the saved Cloud connection) to link this site and
                // put it live; the address is the same `/cloud-api` a Cloud connection uses.
                let cloud = st.snapshot().cloud_connection().cloned();
                cfg["desktop"]["cloud"] = json!({
                    "apiUrl": format!("{}/cloud-api", st.origin()),
                    "appUrl": cloud.as_ref().and_then(|c| c.cloud_app_url.clone()).unwrap_or_else(|| CLOUD_APP_URL.to_string()),
                    "connected": cloud.is_some(),
                });
                let active_dir = c.active_workspace_dir();
                let has_folder = active_dir.as_deref().is_some_and(|d| Path::new(d).join("package.json").is_file());
                cfg["desktop"]["localCore"] = json!(c.builtin);
                cfg["desktop"]["activeSite"] = json!(c.active_site_slug());
                if has_folder {
                    cfg["workspaceEnabled"] = json!(true);
                    cfg["previewUrl"] = json!(st.preview_url());
                    // The Canvas shows the site from its dev server: start it now, so it is warm
                    // by the time the Canvas opens.
                    cfg["desktop"]["devServer"] = json!(true);
                    let (st2, conn) = (st.clone(), c.clone());
                    tokio::spawn(async move {
                        st2.dev.ensure(&st2, &conn).await;
                    });
                }
            }
            ConnectionKind::Cloud => {
                cfg["cloudApiUrl"] = json!(format!("{}/cloud-api", st.origin()));
                cfg["cloudAppUrl"] = json!(c.cloud_app_url.clone().unwrap_or_else(|| CLOUD_APP_URL.to_string()));
            }
        }
    }
    json_response(StatusCode::OK, cfg)
}

/// The admin of the Core in use: for the bundled local Core, Studio's own embedded local Admin UI
/// (auto-authenticated, scoped to the active site); for an external Core, the saved address or
/// `/admin` beside Core. Null: Studio asks the person.
async fn admin_address(st: &Shared, query: Option<&str>) -> Response {
    let Some(c) = st.active() else { return error(StatusCode::CONFLICT, "no_connection", "No connection in use.") };
    let requested_site = query.and_then(|q| {
        url::form_urlencoded::parse(q.as_bytes())
            .find(|(k, _)| k == "site")
            .map(|(_, v)| v.trim().to_string())
            .filter(|s| !s.is_empty())
    });
    if c.builtin {
        let slug = requested_site.or_else(|| Some(c.active_site_slug()));
        if let Some(u) = super::localadmin::entry_url(st, slug.as_deref()) {
            return json_response(StatusCode::OK, json!({ "url": u, "saved": false }));
        }
    }
    if let Some(u) = &c.admin_url {
        return json_response(StatusCode::OK, json!({ "url": u, "saved": true }));
    }
    let Some(core) = c.core_url.as_deref().map(|u| u.trim_end_matches('/').to_string()) else {
        return json_response(StatusCode::OK, json!({ "url": null }));
    };
    for candidate in [format!("{core}/admin/"), format!("{core}/admin")] {
        let ok = st
            .http
            .get(&candidate)
            .timeout(std::time::Duration::from_secs(3))
            .send()
            .await
            .ok()
            .filter(|r| r.status().is_success())
            .is_some_and(|r| r.headers().get("content-type").and_then(|v| v.to_str().ok()).is_some_and(|t| t.starts_with("text/html")));
        if ok {
            return json_response(StatusCode::OK, json!({ "url": candidate, "saved": false }));
        }
    }
    json_response(StatusCode::OK, json!({ "url": null }))
}

fn public_conn(c: &Connection) -> Value {
    let dir = c.active_workspace_dir();
    json!({
        "id": c.id,
        "kind": c.kind,
        "name": c.name,
        "builtin": c.builtin,
        "coreUrl": c.core_url,
        "workspaceDir": dir,
        "adminUrl": c.admin_url,
        "activeSite": c.active_site_slug(),
        "folderName": dir.as_deref().and_then(|d| Path::new(d).file_name()).map(|n| n.to_string_lossy().to_string()),
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NewConnection {
    kind: ConnectionKind,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    core_url: Option<String>,
    #[serde(default)]
    workspace_dir: Option<String>,
}

/// The path a chat asks to read, once it is inside the site folder or allowed by the person (`approved`,
/// `fullAccess`). Refused with the real path, for the card that asks them.
fn allowed_local_path(st: &Shared, body: &Value) -> Result<PathBuf, Response> {
    let raw = body.get("path").and_then(Value::as_str).unwrap_or("");
    let approved: Vec<String> = body.get("approved").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect();
    let full_access = body.get("fullAccess").and_then(Value::as_bool).unwrap_or(false);
    let site = st.active().and_then(|c| c.active_workspace_dir()).map(PathBuf::from);
    super::local_files::resolve_allowed_local_path(raw, site.as_deref(), &approved, full_access).map_err(|((status, code, msg), real)| {
        json_response(status, json!({ "error": { "code": code, "message": msg, "path": real.map(|p| p.to_string_lossy().to_string()) } }))
    })
}

pub async fn handle(st: &Shared, path: String, req: Request<Body>) -> Response {
    let method = req.method().clone();
    let segs: Vec<&str> = path.trim_matches('/').split('/').filter(|s| !s.is_empty()).collect();
    match (method.clone(), segs.as_slice()) {
        (Method::GET, ["events"]) => super::canvas_api::events(st),
        // A debug build only: test scripts run JavaScript in Studio's own page (never in a release).
        #[cfg(debug_assertions)]
        (Method::POST, ["debug", "eval"]) => {
            use tauri::Manager;
            let body: Value = match read_json(req).await {
                Ok(b) => b,
                Err(r) => return r,
            };
            let Some(main) = st.app.get_webview("main") else { return json_response(StatusCode::OK, json!({ "error": "no window" })) };
            let expr = body.get("expr").and_then(Value::as_str).unwrap_or("null").to_string();
            match crate::canvas::eval_in(&main, &expr, std::time::Duration::from_secs(20)).await {
                Ok(v) => json_response(StatusCode::OK, json!({ "value": v })),
                Err(e) => json_response(StatusCode::OK, json!({ "error": e })),
            }
        }
        // Studio's own view takes the keyboard back from the Canvas's page.
        (Method::POST, ["focus"]) => {
            use tauri::Manager;
            if let Some(w) = st.app.get_webview("main") {
                let _ = w.set_focus();
            }
            json_response(StatusCode::OK, json!({ "ok": true }))
        }
        // Brings Studio's window to the front even if minimized or behind another app.
        (Method::POST, ["reveal"]) => {
            crate::reveal_main_window(&st.app);
            json_response(StatusCode::OK, json!({ "ok": true }))
        }
        // Sets or clears the macOS Dock icon badge (ignored while window is already focused).
        (Method::POST, ["badge"]) => {
            let body: Value = match read_json(req).await {
                Ok(b) => b,
                Err(r) => return r,
            };
            let count = body.get("count").and_then(Value::as_u64).unwrap_or(0);
            let label = body
                .get("label")
                .and_then(Value::as_str)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .or_else(|| (count > 0).then(|| count.to_string()));
            crate::set_dock_badge(&st.app, label.as_deref());
            json_response(StatusCode::OK, json!({ "ok": true }))
        }
        // Gently bounces the Dock icon when background work finishes while Studio is unfocused.
        (Method::POST, ["attention"]) => {
            crate::request_attention(&st.app);
            json_response(StatusCode::OK, json!({ "ok": true }))
        }
        (Method::GET, ["resources"]) => super::diagnostics::resources(st),
        (Method::POST, ["diagnostics", "export"]) => super::diagnostics::export_bundle(st).await,
        (_, ["chats", rest @ ..]) => super::chats::handle_chats(st, method, rest, req).await,
        (_, ["attachments", rest @ ..]) => super::chats::handle_attachments(st, method, rest, req).await,
        (_, ["speech", rest @ ..]) => super::speech::handle(method, rest, req).await,
        (Method::POST, ["busy"]) => {
            let body: Value = match read_json(req).await {
                Ok(b) => b,
                Err(r) => return r,
            };
            let busy = body.get("busy").and_then(Value::as_bool).unwrap_or(false);
            st.set_frontend_busy(busy);
            json_response(StatusCode::OK, json!({ "ok": true, "busy": busy }))
        }
        (Method::POST, ["local-file", "read"]) => {
            let body: Value = match read_json(req).await {
                Ok(b) => b,
                Err(r) => return r,
            };
            let path = match allowed_local_path(st, &body) {
                Ok(p) => p,
                Err(r) => return r,
            };
            let start_line = body.get("startLine").and_then(Value::as_u64).map(|v| v as usize);
            let end_line = body.get("endLine").and_then(Value::as_u64).map(|v| v as usize);
            match super::local_files::read_local_file(&path.to_string_lossy(), start_line, end_line).await {
                Ok(v) => json_response(StatusCode::OK, v),
                Err((status, code, msg)) => error(status, code, &msg),
            }
        }
        (Method::POST, ["local-file", "list"]) => {
            let body: Value = match read_json(req).await {
                Ok(b) => b,
                Err(r) => return r,
            };
            let path = match allowed_local_path(st, &body) {
                Ok(p) => p,
                Err(r) => return r,
            };
            let limit = body.get("limit").and_then(Value::as_u64).map(|v| v as usize);
            match super::local_files::list_local_dir(&path.to_string_lossy(), limit) {
                Ok(v) => json_response(StatusCode::OK, v),
                Err((status, code, msg)) => error(status, code, &msg),
            }
        }
        (Method::POST, ["pick-files"]) => {
            #[cfg(target_os = "macos")]
            let picked_paths: Vec<std::path::PathBuf> = {
                let (tx, rx) = tokio::sync::oneshot::channel::<Vec<std::path::PathBuf>>();
                let tx = std::sync::Mutex::new(Some(tx));
                let scheduled = st.app.run_on_main_thread(move || {
                    crate::webkit::pick_paths(
                        "Add files, images, or folders",
                        Box::new(move |paths| {
                            if let Ok(mut g) = tx.lock() {
                                if let Some(sender) = g.take() {
                                    let _ = sender.send(paths);
                                }
                            }
                        }),
                    );
                });
                if scheduled.is_ok() {
                    rx.await.unwrap_or_default()
                } else {
                    Vec::new()
                }
            };
            #[cfg(not(target_os = "macos"))]
            let picked_paths: Vec<std::path::PathBuf> = {
                let app = st.app.clone();
                tokio::task::spawn_blocking(move || {
                    app.dialog()
                        .file()
                        .set_title("Add files or images")
                        .blocking_pick_files()
                })
                .await
                .ok()
                .flatten()
                .unwrap_or_default()
                .into_iter()
                .filter_map(|item| item.into_path().ok())
                .collect()
            };
            let mut files: Vec<Value> = Vec::new();
            let mut skipped_secrets: usize = 0;
            const MAX_INLINE_IMAGE_BYTES: u64 = 15 * 1024 * 1024;
            for path in picked_paths {
                if super::local_files::is_denied_secret_path(&path) {
                    skipped_secrets += 1;
                    continue;
                }
                let Ok(canon) = crate::process_guard::canonicalize_clean(&path) else { continue };
                if super::local_files::is_denied_secret_path(&canon) {
                    skipped_secrets += 1;
                    continue;
                }
                let meta = std::fs::metadata(&canon).ok();
                let is_dir = meta.as_ref().is_some_and(|m| m.is_dir());
                let name = canon
                    .file_name()
                    .map(|n| n.to_string_lossy().to_string())
                    .unwrap_or_else(|| if is_dir { "folder".into() } else { "file".into() });
                if is_dir {
                    files.push(json!({
                        "kind": "folder",
                        "path": canon.to_string_lossy(),
                        "name": name,
                        "bytes": 0,
                        "mimeType": "inode/directory",
                    }));
                    continue;
                }
                let bytes = meta.as_ref().map(|m| m.len()).unwrap_or(0);
                let ext = canon
                    .extension()
                    .and_then(|e| e.to_str())
                    .unwrap_or("")
                    .to_ascii_lowercase();
                let mime = match ext.as_str() {
                    "pdf" => "application/pdf",
                    "md" | "markdown" => "text/markdown",
                    "txt" => "text/plain",
                    "json" => "application/json",
                    "csv" => "text/csv",
                    "png" => "image/png",
                    "jpg" | "jpeg" => "image/jpeg",
                    "webp" => "image/webp",
                    "gif" => "image/gif",
                    "svg" => "image/svg+xml",
                    _ => "text/plain",
                };
                let is_raster_image = matches!(ext.as_str(), "png" | "jpg" | "jpeg" | "webp" | "gif");
                if is_raster_image && bytes > 0 && bytes <= MAX_INLINE_IMAGE_BYTES {
                    if let Ok(raw) = std::fs::read(&canon) {
                        use base64::Engine as _;
                        let encoded = base64::engine::general_purpose::STANDARD.encode(&raw);
                        files.push(json!({
                            "kind": "image",
                            "path": canon.to_string_lossy(),
                            "name": name,
                            "bytes": bytes,
                            "mimeType": mime,
                            "dataUrl": format!("data:{mime};base64,{encoded}"),
                        }));
                        continue;
                    }
                }
                files.push(json!({
                    "kind": "file",
                    "path": canon.to_string_lossy(),
                    "name": name,
                    "bytes": bytes,
                    "mimeType": mime,
                }));
            }
            json_response(StatusCode::OK, json!({ "files": files, "skippedSecrets": skipped_secrets }))
        }
        (_, ["canvas", rest @ ..]) => super::canvas_api::handle(st, &method, rest, req).await,
        (m, ["agents", rest @ ..]) => super::agents::handle(st, &m, rest, req).await,
        (m, ["site-env", rest @ ..]) => super::site_env::handle(st, &m, rest, req).await,
        (m, ["update", rest @ ..]) => crate::updates::handle(st, &m, rest, req).await,
        (m, ["dev", rest @ ..]) => {
            let q = req.uri().query().map(str::to_string);
            match super::devserver::handle(st, &m, rest, q.as_deref()).await {
                Some((status, v)) => json_response(status, v),
                None => error(StatusCode::NOT_FOUND, "not_found", "Unknown dev server route"),
            }
        }
        (Method::GET, ["state"]) => state(st),
        // "Try again" when the local Core did not start or stopped.
        (Method::POST, ["core", "restart"]) => match st.local_core.restart(&st.config_dir, &st.http).await {
            Ok(core_url) => {
                st.ensure_local_connection(core_url);
                json_response(StatusCode::OK, json!({ "ok": true }))
            }
            Err(e) => error(StatusCode::SERVICE_UNAVAILABLE, "core_start_failed", &e),
        },

        (Method::POST, ["cloud-auth", "start"]) => {
            let body: Value = match read_json(req).await {
                Ok(b) => b,
                Err(r) => return r,
            };
            let provider = body.get("provider").and_then(Value::as_str).unwrap_or("");
            if !matches!(provider, "google" | "github") {
                return error(StatusCode::BAD_REQUEST, "invalid_provider", "Sign in with Google or GitHub.");
            }
            cloud_auth_start(st, provider)
        }
        (Method::GET, ["cloud-auth", "result"]) => cloud_auth_result(st),
        (Method::DELETE, ["cloud-auth"]) => {
            if let Ok(mut p) = st.cloud_auth.lock() {
                *p = None;
            }
            json_response(StatusCode::OK, json!({ "ok": true }))
        }
        (m, ["cloud-link"]) => super::sync::link(st, &m, req).await,
        (Method::GET, ["published-sites"]) => super::sync::published(st),
        (Method::POST, ["clone-site"]) => clone_site(st, req).await,
        (Method::DELETE, ["clone-site", slug]) => discard_clone(st, slug).await,
        (Method::GET, ["templates"]) => json_response(StatusCode::OK, json!({ "templates": super::templates::list_live(&st.http).await })),
        (Method::POST, ["active-site"]) => set_active_site(st, req).await,
        (Method::POST, ["local-sites"]) => create_local_site(st, req).await,
        (Method::POST, ["local-sites", slug, "trash"]) => trash_local_site(st, slug).await,
        (Method::POST, ["local-sites", slug, "restore"]) => restore_local_site(st, slug).await,
        (Method::DELETE, ["local-sites", slug]) => purge_local_site(st, slug).await,

        (Method::POST, ["connections"]) => {
            let body: NewConnection = match read_json(req).await {
                Ok(b) => b,
                Err(r) => return r,
            };
            add_connection(st, body).await
        }

        (Method::POST, ["connections", id, "activate"]) => {
            let id = id.to_string();
            let mut found = false;
            st.update(|s| {
                if s.connections.iter().any(|c| c.id == id) {
                    s.active = Some(id.clone());
                    found = true;
                }
            });
            if found {
                switched(st);
                state(st)
            } else {
                error(StatusCode::NOT_FOUND, "not_found", "No such connection.")
            }
        }

        // The Admin tab of a Core connection: built-in local Admin, its saved address, else one found next to Core.
        (Method::GET, ["admin"]) => {
            let query = req.uri().query().map(str::to_string);
            admin_address(st, query.as_deref()).await
        }
        (Method::PUT, ["admin"]) => {
            #[derive(Deserialize)]
            struct Body {
                url: Option<String>,
            }
            let body: Body = match read_json(req).await {
                Ok(b) => b,
                Err(r) => return r,
            };
            let url = match body.url.as_deref().map(str::trim).filter(|u| !u.is_empty()) {
                Some(u) => match url::Url::parse(u) {
                    Ok(p) if matches!(p.scheme(), "http" | "https") => Some(p.to_string()),
                    _ => return error(StatusCode::BAD_REQUEST, "bad_url", "Give an address that starts with http:// or https://."),
                },
                None => None,
            };
            let Some(id) = st.snapshot().active.clone() else { return error(StatusCode::CONFLICT, "no_connection", "No connection in use.") };
            st.update(|s| {
                if let Some(c) = s.connections.iter_mut().find(|c| c.id == id) {
                    c.admin_url = url.clone();
                }
            });
            json_response(StatusCode::OK, json!({ "url": url }))
        }

        (Method::DELETE, ["connections", id]) => {
            let id = id.to_string();
            if st.snapshot().connections.iter().any(|c| c.id == id && c.builtin) {
                return error(StatusCode::BAD_REQUEST, "builtin_connection", "Local Studio cannot be removed.");
            }
            super::sync::forget_link(st, &id);
            if st.snapshot().active.as_deref() == Some(id.as_str()) {
                switched(st);
            }
            st.update(|s| {
                s.connections.retain(|c| c.id != id);
                if s.active.as_deref() == Some(id.as_str()) {
                    s.active = s.connections.first().map(|c| c.id.clone());
                }
            });
            state(st)
        }

        (Method::POST, ["pick-folder"]) => {
            let app = st.app.clone();
            let picked = tokio::task::spawn_blocking(move || app.dialog().file().set_title("Choose your site's folder").blocking_pick_folder()).await.ok().flatten();
            let path = picked.and_then(|p| p.into_path().ok()).map(|p| p.to_string_lossy().to_string());
            let info = path.as_deref().map(folder_info);
            json_response(StatusCode::OK, json!({ "path": path, "folder": info }))
        }

        (Method::POST, ["pick-local-folder"]) => {
            let app = st.app.clone();
            let picked = tokio::task::spawn_blocking(move || {
                app.dialog()
                    .file()
                    .set_title("Share a folder with OvertCMS Studio")
                    .blocking_pick_folder()
            })
            .await
            .ok()
            .flatten();
            let Some(item) = picked else {
                return json_response(StatusCode::OK, json!({ "folder": null }));
            };
            let Ok(path) = item.into_path() else {
                return json_response(StatusCode::OK, json!({ "folder": null }));
            };
            if super::local_files::is_denied_secret_path(&path) {
                return json_response(StatusCode::OK, json!({ "folder": null, "skippedSecret": true }));
            }
            let Ok(canon) = crate::process_guard::canonicalize_clean(&path) else {
                return json_response(StatusCode::OK, json!({ "folder": null }));
            };
            if super::local_files::is_denied_secret_path(&canon) {
                return json_response(StatusCode::OK, json!({ "folder": null, "skippedSecret": true }));
            }
            let name = canon
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_else(|| "folder".into());
            json_response(
                StatusCode::OK,
                json!({ "folder": { "path": canon.to_string_lossy().to_string(), "name": name } }),
            )
        }

        (Method::POST, ["open-external"]) => {
            let body: Value = match read_json(req).await {
                Ok(b) => b,
                Err(r) => return r,
            };
            let url = body.get("url").and_then(Value::as_str).unwrap_or("").trim().to_string();
            let ok = url::Url::parse(&url).map(|u| matches!(u.scheme(), "http" | "https" | "mailto")).unwrap_or(false);
            if !ok {
                return error(StatusCode::BAD_REQUEST, "invalid_url", "Only web and mail addresses open outside Studio.");
            }
            match st.app.opener().open_url(&url, None::<&str>) {
                Ok(()) => json_response(StatusCode::OK, json!({ "ok": true })),
                Err(e) => error(StatusCode::INTERNAL_SERVER_ERROR, "open_failed", &e.to_string()),
            }
        }

        (Method::POST, ["inspect-reference"]) => {
            let body: super::inspect_ref::InspectRefRequest = match read_json(req).await {
                Ok(b) => b,
                Err(r) => return r,
            };
            match super::inspect_ref::inspect_reference(&st.app, st, body).await {
                Ok(res) => json_response(StatusCode::OK, json!(res)),
                Err((status, msg)) => error(status, "inspect_reference_failed", &msg),
            }
        }

        (Method::POST, ["save-download"]) => {
            let name = req
                .uri()
                .query()
                .and_then(|q| url::form_urlencoded::parse(q.as_bytes()).find(|(k, _)| k == "name").map(|(_, v)| v.to_string()))
                .unwrap_or_else(|| "download".into());
            let bytes = match axum::body::to_bytes(req.into_body(), 512 * 1024 * 1024).await {
                Ok(b) => b,
                Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "too_large", "The file is too large."),
            };
            match save_download(st, &name, &bytes) {
                Ok(path) => json_response(StatusCode::OK, json!({ "path": path.to_string_lossy(), "filename": path.file_name().map(|n| n.to_string_lossy().to_string()) })),
                Err(e) => error(StatusCode::INTERNAL_SERVER_ERROR, "save_failed", &e),
            }
        }

        (m, ["secrets", name]) if secrets::allowed(name) => {
            let name = name.to_string();
            let result = match m {
                Method::GET => tokio::task::spawn_blocking(move || secrets::get(&name).map(|v| json!({ "value": v }))).await,
                Method::PUT => {
                    let body: Value = match read_json(req).await {
                        Ok(b) => b,
                        Err(r) => return r,
                    };
                    let value = body.get("value").and_then(Value::as_str).unwrap_or("").to_string();
                    tokio::task::spawn_blocking(move || secrets::set(&name, &value).map(|_| json!({ "ok": true }))).await
                }
                Method::DELETE => tokio::task::spawn_blocking(move || secrets::delete(&name).map(|_| json!({ "ok": true }))).await,
                _ => return error(StatusCode::METHOD_NOT_ALLOWED, "method", "Method not allowed"),
            };
            match result {
                Ok(Ok(v)) => json_response(StatusCode::OK, v),
                Ok(Err(e)) => error(StatusCode::INTERNAL_SERVER_ERROR, "keychain", &format!("The keychain refused: {e}")),
                Err(e) => error(StatusCode::INTERNAL_SERVER_ERROR, "keychain", &e.to_string()),
            }
        }

        _ => error(StatusCode::NOT_FOUND, "not_found", "Unknown desktop route"),
    }
}

/// Studio moves to another connection (and reloads): the old site's dev server and pages go.
fn switched(st: &Shared) {
    st.canvas.close_all();
    let st = st.clone();
    tokio::spawn(async move { st.dev.stop().await });
}

fn state(st: &Shared) -> Response {
    let s = st.snapshot();
    json_response(
        StatusCode::OK,
        json!({
            "version": st.version,
            "platform": std::env::consts::OS,
            "active": s.active,
            "connections": s.connections.iter().map(public_conn).collect::<Vec<_>>(),
            "node": super::workspace::node_binary().is_some(),
        }),
    )
}

/// What Studio can tell about a folder before connecting it.
fn folder_info(path: &str) -> Value {
    let p = Path::new(path);
    let pkg = p.join("package.json");
    let name = std::fs::read_to_string(&pkg).ok().and_then(|raw| serde_json::from_str::<Value>(&raw).ok()).and_then(|v| v.get("name").and_then(Value::as_str).map(str::to_string));
    json!({
        "name": p.file_name().map(|n| n.to_string_lossy().to_string()),
        "isSite": pkg.is_file() && (p.join("astro.config.mjs").is_file() || p.join("astro.config.ts").is_file() || p.join("astro.config.js").is_file()),
        "packageName": name,
        "installed": p.join("node_modules").join("astro").is_dir(),
    })
}

async fn add_connection(st: &Shared, body: NewConnection) -> Response {
    let mut conn = Connection {
        id: new_id(),
        kind: body.kind.clone(),
        name: String::new(),
        core_url: None,
        workspace_dir: None,
        cloud_api_url: None,
        cloud_app_url: None,
        admin_url: None,
        builtin: false,
        site_folders: std::collections::HashMap::new(),
        active_site: None,
    };
    match body.kind {
        ConnectionKind::Core => {
            let raw = body.core_url.unwrap_or_default();
            let raw = raw.trim().trim_end_matches('/');
            let with_scheme = if raw.contains("://") { raw.to_string() } else { format!("http://{raw}") };
            let Ok(u) = url::Url::parse(&with_scheme) else {
                return error(StatusCode::BAD_REQUEST, "invalid_url", "Enter the Core's address, like https://cms.example.com.");
            };
            if !matches!(u.scheme(), "http" | "https") || u.host_str().is_none() {
                return error(StatusCode::BAD_REQUEST, "invalid_url", "Enter the Core's address, like https://cms.example.com.");
            }
            let core = with_scheme.trim_end_matches('/').to_string();
            // Is a Core there? Its health check answers without signing in.
            let probe = st.http.get(format!("{core}/healthz")).timeout(std::time::Duration::from_secs(8)).send().await;
            match probe {
                Ok(r) if r.status().is_success() => {}
                Ok(r) => return error(StatusCode::BAD_GATEWAY, "not_core", &format!("{core} answered, but not as an OvertCMS Core ({}).", r.status().as_u16())),
                Err(_) => return error(StatusCode::BAD_GATEWAY, "unreachable", &format!("No Core answered at {core}.")),
            }
            if let Some(dir) = body.workspace_dir.map(|d| d.trim().to_string()).filter(|d| !d.is_empty()) {
                let p = PathBuf::from(&dir);
                if !p.is_dir() {
                    return error(StatusCode::BAD_REQUEST, "no_folder", "That folder is not there.");
                }
                if !p.join("package.json").is_file() {
                    return error(StatusCode::BAD_REQUEST, "not_site", "That folder has no package.json: choose the folder of your site's code.");
                }
                conn.workspace_dir = Some(dir);
            }
            conn.name = body
                .name
                .map(|n| n.trim().to_string())
                .filter(|n| !n.is_empty())
                .or_else(|| conn.workspace_dir.as_deref().and_then(|d| Path::new(d).file_name()).map(|n| n.to_string_lossy().to_string()))
                .unwrap_or_else(|| u.host_str().unwrap_or("Core").to_string());
            conn.core_url = Some(core);
        }
        ConnectionKind::Cloud => {
            conn = Connection { id: conn.id, ..Connection::cloud() };
        }
    }
    let id = conn.id.clone();
    switched(st);
    st.update(|s| {
        // One Cloud connection is enough; a Core with the same address and folder is the same one.
        let same = s.connections.iter().find(|c| c.kind == conn.kind && c.core_url == conn.core_url && c.workspace_dir == conn.workspace_dir).map(|c| c.id.clone());
        match same {
            Some(existing) => s.active = Some(existing),
            None => {
                s.connections.push(conn);
                s.active = Some(id);
            }
        }
    });
    state(st)
}

/// An import that has not finished: what to put back when it fails (`DELETE /clone-site/{slug}`).
struct Import {
    dest: PathBuf,
    /// The folder was already there, empty: it stays when the import is taken back.
    dest_existed: bool,
    active: Option<String>,
    active_site: Option<String>,
}
static IMPORTS: std::sync::Mutex<Vec<(String, Import)>> = std::sync::Mutex::new(Vec::new());

fn is_empty_dir(p: &Path) -> bool {
    std::fs::read_dir(p).map(|mut rd| rd.next().is_none()).unwrap_or(false)
}

/// Where an import's code goes: the chosen folder when it is empty, else a new one inside it.
fn import_folder(parent: &Path, name: &str) -> PathBuf {
    if is_empty_dir(parent) {
        return parent.to_path_buf();
    }
    let mut dest = parent.join(name);
    let mut n = 2usize;
    while dest.exists() && !is_empty_dir(&dest) {
        dest = parent.join(format!("{name}-{n}"));
        n += 1;
    }
    dest
}

/// Removes what an import wrote. The folder was new or empty, so nothing of the person's is in it.
fn clear_import_folder(dest: &Path, existed: bool) {
    if !existed {
        let _ = crate::process_guard::remove_dir_all_retry(dest);
        return;
    }
    for ent in std::fs::read_dir(dest).into_iter().flatten().flatten() {
        let p = ent.path();
        let _ = if ent.file_type().is_ok_and(|t| t.is_dir()) {
            crate::process_guard::remove_dir_all_retry(&p)
        } else {
            crate::process_guard::remove_file_retry(&p)
        };
    }
}

/// One request to the built-in Core as the app's own local session.
async fn local_core_send(st: &Shared, build: impl Fn() -> reqwest::RequestBuilder) -> Result<reqwest::Response, String> {
    let cookie = st.local_core.ensure_fresh_auth(&st.http).await;
    let send = |ck: Option<&str>| {
        let rb = build().timeout(std::time::Duration::from_secs(20));
        match ck {
            Some(c) => rb.header("Cookie", c),
            None => rb,
        }
        .send()
    };
    let res = send(cookie.as_deref()).await.map_err(|e| e.to_string())?;
    if res.status() == reqwest::StatusCode::UNAUTHORIZED {
        if let Some(fresh) = st.local_core.refresh_auth_if_stale(&st.http, cookie.as_deref()).await {
            return send(Some(&fresh)).await.map_err(|e| e.to_string());
        }
    }
    Ok(res)
}

/// The first half of importing a published site: its code in a folder, and a new, empty site for it
/// in the built-in Core, opened. Studio then brings the content and the media, and saves the link to
/// Cloud last (`importCloudSite` in `src/lib/sync/engine.ts`): until then nothing here can publish.
async fn clone_site(st: &Shared, req: Request<Body>) -> Response {
    let q: std::collections::HashMap<String, String> = req
        .uri()
        .query()
        .map(|qs| url::form_urlencoded::parse(qs.as_bytes()).into_owned().collect())
        .unwrap_or_default();
    let param = |k: &str| q.get(k).map(|v| v.trim().to_string()).unwrap_or_default();
    let (parent_raw, site_slug, mut site_name) = (param("dir"), param("siteSlug"), param("siteName"));

    if parent_raw.is_empty() {
        return error(StatusCode::BAD_REQUEST, "no_folder", "Choose a folder on this computer first.");
    }
    let parent = PathBuf::from(parent_raw);
    if !parent.is_dir() {
        return error(StatusCode::BAD_REQUEST, "no_folder", "That folder does not exist.");
    }
    let settings = st.snapshot();
    let Some((conn, core)) = settings.connections.iter().find(|c| c.builtin).and_then(|c| Some((c.clone(), c.core_url.clone()?.trim_end_matches('/').to_string()))) else {
        return error(StatusCode::SERVICE_UNAVAILABLE, "core_unavailable", "Studio's built-in Core is not running. Restart Studio and try again.");
    };
    let bytes = match axum::body::to_bytes(req.into_body(), super::sync::MAX_REMOTE_ZIP).await {
        Ok(b) => b,
        Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "too_large", "The Cloud site archive is too large."),
    };

    // Every project's first site is "default" on Cloud; here that is another site already.
    let base_slug = local_slug(if site_slug == "default" { &site_name } else { &site_slug }).unwrap_or_else(|| format!("site-{}", &new_id()[..4]));
    if site_name.is_empty() {
        site_name = base_slug.clone();
    }
    let dest = import_folder(&parent, &base_slug);
    let dest_existed = dest.is_dir();
    if let Err(e) = std::fs::create_dir_all(&dest) {
        return error(StatusCode::INTERNAL_SERVER_ERROR, "mkdir_failed", &format!("Could not create folder: {e}"));
    }
    let (zip, d) = (bytes.to_vec(), dest.clone());
    let unpacked = tokio::task::spawn_blocking(move || super::sync::unpack(&zip, &d)).await.map_err(|e| e.to_string()).and_then(|r| r);
    if let Err(e) = unpacked {
        clear_import_folder(&dest, dest_existed);
        return error(StatusCode::UNPROCESSABLE_ENTITY, "unpack_failed", &e);
    }
    if !dest.join("package.json").is_file() {
        clear_import_folder(&dest, dest_existed);
        return error(StatusCode::UNPROCESSABLE_ENTITY, "not_site", "The downloaded Cloud site did not contain a package.json.");
    }

    // A site of its own, whatever is here already: the first free name.
    let mut created: Result<String, String> = Err("Every name for this site is taken here.".into());
    for n in 1..=50usize {
        let slug = if n == 1 { base_slug.clone() } else { format!("{base_slug}-{n}") };
        if conn.site_folders.contains_key(&slug) {
            continue;
        }
        let res = local_core_send(st, || st.http.post(format!("{core}/admin-api/v1/sites")).header("Origin", &core).json(&json!({ "name": site_name, "slug": slug }))).await;
        match res {
            Ok(r) if r.status().is_success() => {
                let v: Value = r.json().await.unwrap_or(Value::Null);
                created = Ok(v["site"]["slug"].as_str().unwrap_or(&slug).to_string());
                break;
            }
            Ok(r) if r.status() == reqwest::StatusCode::CONFLICT => continue,
            Ok(r) => {
                let v: Value = r.json().await.unwrap_or(Value::Null);
                created = Err(v["error"]["message"].as_str().unwrap_or("Could not create the site in Studio's built-in Core.").to_string());
                break;
            }
            Err(e) => {
                created = Err(format!("Studio's built-in Core did not answer: {e}"));
                break;
            }
        }
    }
    let slug = match created {
        Ok(s) => s,
        Err(msg) => {
            clear_import_folder(&dest, dest_existed);
            return error(StatusCode::BAD_GATEWAY, "create_site_failed", &msg);
        }
    };

    let dest_str = dest.to_string_lossy().to_string();
    if let Ok(mut open) = IMPORTS.lock() {
        open.retain(|(s, _)| *s != slug);
        open.push((slug.clone(), Import { dest: dest.clone(), dest_existed, active: settings.active.clone(), active_site: conn.active_site.clone() }));
    }
    switched(st);
    st.update(|s| {
        s.active = Some(conn.id.clone());
        if let Some(c) = s.connections.iter_mut().find(|c| c.id == conn.id) {
            c.site_folders.insert(slug.clone(), dest_str.clone());
            c.active_site = Some(slug.clone());
        }
    });
    if let Ok(canon) = crate::process_guard::canonicalize_clean(&dest) {
        super::snapshots::Snapshots::of(st, &canon).ensure();
    }
    json_response(StatusCode::OK, json!({ "ok": true, "folder": dest_str, "slug": slug }))
}

/// The link is an import's last step: from then on the site is the person's, and cannot be taken back.
pub fn import_finished(slug: &str) {
    if let Ok(mut open) = IMPORTS.lock() {
        open.retain(|(s, _)| s != slug);
    }
}

fn cleanup_import_files(config_dir: &Path, dest: &Path, dest_existed: bool) {
    let folder = crate::process_guard::canonicalize_clean(dest).unwrap_or_else(|_| dest.to_path_buf());
    let _ = super::snapshots::forget(config_dir, &folder);
    clear_import_folder(dest, dest_existed);
}

/// Takes back an import that did not finish. Only those are known here, so no other site can be
/// removed this way.
async fn discard_clone(st: &Shared, slug: &str) -> Response {
    let found = IMPORTS.lock().ok().and_then(|mut open| open.iter().position(|(s, _)| s == slug).map(|i| open.remove(i).1));
    let Some(import) = found else {
        return error(StatusCode::NOT_FOUND, "no_import", "There is no unfinished import of that site.");
    };
    let builtin = st.snapshot().connections.into_iter().find(|c| c.builtin);
    if let Some(core) = builtin.as_ref().and_then(|c| c.core_url.as_deref()).map(|u| u.trim_end_matches('/').to_string()) {
        for query in ["", "?permanent=true"] {
            let _ = local_core_send(st, || st.http.delete(format!("{core}/admin-api/v1/sites/{slug}{query}")).header("Origin", &core)).await;
        }
    }
    switched(st);
    st.update(|s| {
        if let Some(c) = s.connections.iter_mut().find(|c| c.builtin) {
            c.site_folders.remove(slug);
            c.active_site = import.active_site.clone();
        }
        s.active = import.active.clone();
    });
    if let Some(c) = builtin {
        let _ = super::sync::forget_site_link(&st.config_dir, &c.id, slug);
    }
    cleanup_import_files(&st.config_dir, &import.dest, import.dest_existed);
    json_response(StatusCode::OK, json!({ "ok": true }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ActiveSiteBody {
    slug: String,
}

async fn set_active_site(st: &Shared, req: Request<Body>) -> Response {
    let body: ActiveSiteBody = match read_json(req).await {
        Ok(b) => b,
        Err(r) => return r,
    };
    let slug = body.slug.trim().to_string();
    if !valid_local_slug(&slug) {
        return error(StatusCode::BAD_REQUEST, "invalid_slug", "Invalid site slug.");
    }
    let mut ensure_dir: Option<PathBuf> = None;
    let mut updated_conn: Option<Connection> = None;
    let default_site_dir = st.sites_root_dir().join(&slug);
    st.update(|s| {
        let Some(active_id) = s.active.clone() else { return };
        if let Some(c) = s.connections.iter_mut().find(|c| c.id == active_id) {
            c.active_site = Some(slug.clone());
            if c.builtin && !c.site_folders.contains_key(&slug) {
                c.site_folders.insert(slug.clone(), default_site_dir.to_string_lossy().to_string());
                ensure_dir = Some(default_site_dir.clone());
            }
            updated_conn = Some(c.clone());
        }
    });
    if let Some(dir) = ensure_dir {
        if !dir.join("package.json").is_file() {
            let _ = super::templates::unpack_template("blank", &dir);
        }
    }
    let Some(conn) = updated_conn else {
        return error(StatusCode::CONFLICT, "no_connection", "No active connection.");
    };
    let folder = conn.active_workspace_dir();
    let has_folder = folder.as_deref().is_some_and(|d| Path::new(d).join("package.json").is_file());
    if has_folder {
        let (st2, c2) = (st.clone(), conn.clone());
        tokio::spawn(async move {
            st2.dev.ensure(&st2, &c2).await;
        });
    }
    json_response(StatusCode::OK, json!({ "ok": true, "slug": slug, "hasFolder": has_folder, "folder": folder }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateLocalSiteBody {
    name: String,
    #[serde(default)]
    slug: Option<String>,
    #[serde(default)]
    template: Option<String>,
    #[serde(default)]
    dir: Option<String>,
}

async fn create_local_site(st: &Shared, req: Request<Body>) -> Response {
    let body: CreateLocalSiteBody = match read_json(req).await {
        Ok(b) => b,
        Err(r) => return r,
    };
    let name = body.name.trim().to_string();
    if name.is_empty() {
        return error(StatusCode::BAD_REQUEST, "invalid_name", "Enter a site name.");
    }
    let raw_slug = body.slug.as_deref().map(str::trim).filter(|s| !s.is_empty()).unwrap_or(&name);
    let slug = local_slug(raw_slug).unwrap_or_else(|| format!("site-{}", &new_id()[..4]));
    let template = body.template.as_deref().map(str::trim).filter(|s| !s.is_empty()).unwrap_or("blank").to_string();

    // A failed creation removes the folder again, so it is only ever a new or empty one.
    let has_files = |d: &std::path::Path| std::fs::read_dir(d).map(|mut rd| rd.next().is_some()).unwrap_or(false);
    let custom_dir = body.dir.as_deref().map(str::trim).filter(|d| !d.is_empty()).map(PathBuf::from);
    if custom_dir.as_deref().is_some_and(|d| d.exists() && (!d.is_dir() || has_files(d))) {
        return error(StatusCode::CONFLICT, "folder_not_empty", "That folder already has files in it. Choose a new or empty folder.");
    }

    let Some(conn) = st.active() else {
        return error(StatusCode::CONFLICT, "no_connection", "No active local Core.");
    };
    let Some(core_url) = conn.core_url.clone() else {
        return error(StatusCode::CONFLICT, "no_core", "Active connection is not a Core.");
    };

    // 1. Create the site inside the local Core engine (unlimited local sites).
    let cookie = if conn.builtin {
        st.local_core.ensure_fresh_auth(&st.http).await
    } else {
        None
    };
    let send_create = |ck: Option<&str>| {
        let mut req = st
            .http
            .post(format!("{core_url}/admin-api/v1/sites"))
            .header("Origin", &core_url)
            .json(&json!({ "name": name, "slug": slug }))
            .timeout(std::time::Duration::from_secs(15));
        if let Some(c) = ck {
            req = req.header("Cookie", c);
        }
        req.send()
    };
    let mut create_res = match send_create(cookie.as_deref()).await {
        Ok(r) => r,
        Err(e) => return error(StatusCode::BAD_GATEWAY, "core_unreachable", &format!("Could not create site in local Core: {e}")),
    };
    if conn.builtin && create_res.status() == reqwest::StatusCode::UNAUTHORIZED {
        if let Some(fresh) = st.local_core.refresh_auth_if_stale(&st.http, cookie.as_deref()).await {
            if let Ok(retry) = send_create(Some(&fresh)).await {
                create_res = retry;
            }
        }
    }
    let created_slug = if create_res.status().is_success() {
        let v: Value = create_res.json().await.unwrap_or(Value::Null);
        v.get("site")
            .and_then(|s| s.get("slug"))
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| slug.clone())
    } else {
        let status = create_res.status();
        let err_json: Value = create_res.json().await.unwrap_or(Value::Null);
        let msg = err_json
            .get("error")
            .and_then(|e| e.get("message"))
            .and_then(Value::as_str)
            .unwrap_or("Could not create that site.");
        return error(StatusCode::from_u16(status.as_u16()).unwrap_or(StatusCode::BAD_REQUEST), "create_site_failed", msg);
    };

    // 2. Unpack starter Astro site code into the chosen folder (default: ~/OvertCMS Studio/<slug>).
    let dest = match custom_dir {
        Some(custom) => custom,
        None => {
            let root = st.sites_root_dir();
            let mut candidate = root.join(&created_slug);
            let mut n = 2usize;
            while has_files(&candidate) || candidate.is_file() {
                candidate = root.join(format!("{created_slug}-{n}"));
                n += 1;
            }
            candidate
        }
    };
    // Rollback helper so a failed template/schema/seed import never leaves an orphaned Core site or folder.
    let rollback_created = |core_url: String, slug: String, dest: std::path::PathBuf, builtin: bool| {
        let http = st.http.clone();
        let st2 = st.clone();
        async move {
            let _ = crate::process_guard::remove_dir_all_retry(&dest);
            let cookie = if builtin { st2.local_core.ensure_fresh_auth(&http).await } else { None };
            let mut del = http
                .delete(format!("{core_url}/admin-api/v1/sites/{slug}"))
                .header("Origin", &core_url)
                .timeout(std::time::Duration::from_secs(10));
            if let Some(c) = &cookie {
                del = del.header("Cookie", c);
            }
            let _ = del.send().await;
            let mut purge = http
                .delete(format!("{core_url}/admin-api/v1/sites/{slug}?permanent=true"))
                .header("Origin", &core_url)
                .timeout(std::time::Duration::from_secs(10));
            if let Some(c) = &cookie {
                purge = purge.header("Cookie", c);
            }
            let _ = purge.send().await;
        }
    };

    let unpacked = match super::templates::unpack_template_live(&st.http, &template, &dest).await {
        Ok(u) => u,
        Err(e) => {
            rollback_created(core_url, created_slug, dest, conn.builtin).await;
            return error(StatusCode::INTERNAL_SERVER_ERROR, "template_failed", &e);
        }
    };

    // 3. Apply starter schema (`schema/schema.json`) FIRST, then import `schema/seed.ndjson`.
    // Check every Core response so a broken template never silently creates an empty site.
    if unpacked.schema_json.is_some() || unpacked.seed_ndjson.is_some() {
        let fresh_cookie = if conn.builtin { st.local_core.ensure_fresh_auth(&st.http).await } else { None };
        if let Some(schema_bytes) = unpacked.schema_json {
            if let Err(msg) = apply_starter_schema(&st.http, &core_url, &created_slug, fresh_cookie.as_deref(), &schema_bytes).await {
                rollback_created(core_url, created_slug, dest, conn.builtin).await;
                return error(StatusCode::BAD_GATEWAY, "starter_schema_failed", &msg);
            }
        }
        if let Some(seed) = unpacked.seed_ndjson {
            // Entry ids are unique across a whole Core: a second site from the same starter needs its own.
            let seed = super::templates::with_fresh_ids(&seed);
            let _ = std::fs::write(dest.join("schema").join("seed.ndjson"), &seed);
            let mut import_req = st
                .http
                .post(format!("{core_url}/admin-api/v1/sites/{created_slug}/import"))
                .header("Origin", &core_url)
                .header("Content-Type", "application/x-ndjson")
                .body(seed)
                .timeout(std::time::Duration::from_secs(30));
            if let Some(c) = &fresh_cookie {
                import_req = import_req.header("Cookie", c);
            }
            match import_req.send().await {
                Ok(resp) if resp.status().is_success() => {
                    let body: Value = resp.json().await.unwrap_or(Value::Null);
                    if body.get("valid").and_then(Value::as_bool) == Some(false) {
                        let errs = body
                            .get("summary")
                            .and_then(|s| s.get("errors"))
                            .and_then(Value::as_array)
                            .map(|a| a.iter().filter_map(Value::as_str).collect::<Vec<_>>().join("; "))
                            .filter(|s| !s.is_empty())
                            .unwrap_or_else(|| "Starter seed import validation failed.".into());
                        rollback_created(core_url, created_slug, dest, conn.builtin).await;
                        return error(StatusCode::BAD_GATEWAY, "starter_seed_failed", &errs);
                    }
                }
                Ok(resp) => {
                    let status = resp.status();
                    let body = resp.text().await.unwrap_or_default();
                    rollback_created(core_url, created_slug, dest, conn.builtin).await;
                    return error(
                        StatusCode::BAD_GATEWAY,
                        "starter_seed_failed",
                        &format!("Could not import starter content (Core returned {status}): {}", body.chars().take(240).collect::<String>()),
                    );
                }
                Err(e) => {
                    rollback_created(core_url, created_slug, dest, conn.builtin).await;
                    return error(StatusCode::BAD_GATEWAY, "starter_seed_failed", &format!("Could not import starter content: {e}"));
                }
            }
        }
    }

    if let Ok(canon) = crate::process_guard::canonicalize_clean(&dest) {
        super::snapshots::Snapshots::of(st, &canon).ensure();
    }
    let dest_str = dest.to_string_lossy().to_string();
    let mut updated_conn: Option<Connection> = None;
    st.update(|s| {
        let Some(active_id) = s.active.clone() else { return };
        if let Some(c) = s.connections.iter_mut().find(|c| c.id == active_id) {
            c.site_folders.insert(created_slug.clone(), dest_str.clone());
            c.active_site = Some(created_slug.clone());
            updated_conn = Some(c.clone());
        }
    });
    if let Some(c) = updated_conn {
        let st2 = st.clone();
        tokio::spawn(async move {
            st2.dev.ensure(&st2, &c).await;
        });
    }
    json_response(StatusCode::OK, json!({ "ok": true, "slug": created_slug, "name": name, "folder": dest_str }))
}

/// Applies an `overtcms-schema` v1 document (`components` in dependency order, then `postTypes`)
/// to a newly created site before importing its starter `seed.ndjson`.
async fn apply_starter_schema(
    http: &reqwest::Client,
    core_url: &str,
    site_slug: &str,
    cookie: Option<&str>,
    schema_bytes: &[u8],
) -> Result<(), String> {
    let doc: Value = serde_json::from_slice(schema_bytes).map_err(|e| format!("Invalid starter schema.json: {e}"))?;
    let components = doc.get("components").and_then(Value::as_array).cloned().unwrap_or_default();
    let post_types = doc.get("postTypes").and_then(Value::as_array).cloned().unwrap_or_default();

    // Components can reference other components declared later in the array; retry unresolved
    // components across passes until all succeed or no progress is made.
    let mut pending = components;
    while !pending.is_empty() {
        let mut next_pending = Vec::new();
        let mut progressed = false;
        let mut last_err = String::new();
        for comp in pending {
            let mut rb = http
                .post(format!("{core_url}/admin-api/v1/sites/{site_slug}/components"))
                .header("Origin", core_url)
                .json(&comp)
                .timeout(std::time::Duration::from_secs(15));
            if let Some(c) = cookie {
                rb = rb.header("Cookie", c);
            }
            match rb.send().await {
                Ok(r) if r.status().is_success() || r.status() == reqwest::StatusCode::CONFLICT => {
                    progressed = true;
                }
                Ok(r) => {
                    let st_code = r.status();
                    let body = r.text().await.unwrap_or_default();
                    let slug = comp.get("slug").and_then(Value::as_str).unwrap_or("?");
                    last_err = format!("component \"{slug}\" ({st_code}): {}", body.chars().take(200).collect::<String>());
                    next_pending.push(comp);
                }
                Err(e) => return Err(format!("Could not create starter component: {e}")),
            }
        }
        if !next_pending.is_empty() && !progressed {
            return Err(format!("Could not apply starter schema components: {last_err}"));
        }
        pending = next_pending;
    }

    for pt in post_types {
        let mut rb = http
            .post(format!("{core_url}/admin-api/v1/sites/{site_slug}/post-types"))
            .header("Origin", core_url)
            .json(&pt)
            .timeout(std::time::Duration::from_secs(15));
        if let Some(c) = cookie {
            rb = rb.header("Cookie", c);
        }
        let resp = rb.send().await.map_err(|e| format!("Could not create starter post type: {e}"))?;
        if !resp.status().is_success() && resp.status() != reqwest::StatusCode::CONFLICT {
            let st_code = resp.status();
            let body = resp.text().await.unwrap_or_default();
            let slug = pt.get("slug").and_then(Value::as_str).unwrap_or("?");
            return Err(format!("Could not create starter post type \"{slug}\" ({st_code}): {}", body.chars().take(200).collect::<String>()));
        }
    }
    Ok(())
}

/// A site's slug from its name: lowercase words joined by single hyphens, at most 48 characters and
/// never ending in a hyphen (Core refuses one). None when too little of the name is left.
fn local_slug(raw: &str) -> Option<String> {
    let lower = raw.to_ascii_lowercase();
    let words: Vec<&str> = lower.split(|c: char| !c.is_ascii_alphanumeric()).filter(|w| !w.is_empty()).collect();
    let slug: String = words.join("-").chars().take(48).collect();
    let slug = slug.trim_end_matches('-');
    (slug.len() >= 2).then(|| slug.to_string())
}

fn valid_local_slug(slug: &str) -> bool {
    !slug.is_empty() && slug.len() <= 64 && slug.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

/// Moves a local site to Trash: soft-deletes in local Core (preserving DB content forever until
/// restored or purged) and moves its code folder into `~/OvertCMS Studio/.trash/<slug>`.
async fn trash_local_site(st: &Shared, slug: &str) -> Response {
    let slug = slug.trim();
    if !valid_local_slug(slug) || slug == "default" {
        return error(StatusCode::BAD_REQUEST, "invalid_slug", "The default site cannot be moved to trash.");
    }
    let Some(conn) = st.active().filter(|c| c.kind == ConnectionKind::Core && c.builtin) else {
        return error(StatusCode::CONFLICT, "not_local_core", "Local Studio engine is not active.");
    };
    let Some(core_url) = conn.core_url.as_deref().map(|u| u.trim_end_matches('/').to_string()) else {
        return error(StatusCode::SERVICE_UNAVAILABLE, "core_unavailable", "Local Core is not running.");
    };
    let cookie = st.local_core.ensure_fresh_auth(&st.http).await;
    let send_del = |ck: Option<&str>| {
        let mut req = st
            .http
            .delete(format!("{core_url}/admin-api/v1/sites/{slug}"))
            .header("Origin", &core_url)
            .timeout(std::time::Duration::from_secs(15));
        if let Some(c) = ck {
            req = req.header("Cookie", c);
        }
        req.send()
    };
    let mut del_res = match send_del(cookie.as_deref()).await {
        Ok(r) => r,
        Err(e) => return error(StatusCode::BAD_GATEWAY, "core_unreachable", &format!("Local Core did not respond: {e}")),
    };
    if del_res.status() == reqwest::StatusCode::UNAUTHORIZED {
        if let Some(fresh) = st.local_core.refresh_auth_if_stale(&st.http, cookie.as_deref()).await {
            if let Ok(retry) = send_del(Some(&fresh)).await {
                del_res = retry;
            }
        }
    }
    if !del_res.status().is_success() {
        let txt = del_res.text().await.unwrap_or_default();
        return error(StatusCode::BAD_REQUEST, "trash_failed", &format!("Could not move site to trash: {txt}"));
    }

    if conn.active_site_slug() == slug {
        st.dev.stop().await;
    }

    if let Some(src) = conn.site_folders.get(slug) {
        park_folder(&st.sites_root_dir().join(".trash"), slug, Path::new(src));
    }

    let mut next_conn: Option<Connection> = None;
    st.update(|s| {
        if let Some(c) = s.connections.iter_mut().find(|c| c.id == conn.id) {
            c.site_folders.remove(slug);
            if c.active_site.as_deref() == Some(slug) {
                let fallback = if c.site_folders.contains_key("default") {
                    "default".to_string()
                } else {
                    c.site_folders.keys().next().cloned().unwrap_or_else(|| "default".to_string())
                };
                c.active_site = Some(fallback);
            }
            next_conn = Some(c.clone());
        }
    });
    if let Some(c) = next_conn {
        let st2 = st.clone();
        tokio::spawn(async move {
            st2.dev.ensure(&st2, &c).await;
        });
    }
    json_response(StatusCode::OK, json!({ "ok": true, "slug": slug }))
}

/// Restores a locally trashed site from local Core and moves its code folder back out of `.trash/`.
async fn restore_local_site(st: &Shared, slug: &str) -> Response {
    let slug = slug.trim();
    if !valid_local_slug(slug) {
        return error(StatusCode::BAD_REQUEST, "invalid_slug", "Invalid site slug.");
    }
    let Some(conn) = st.active().filter(|c| c.kind == ConnectionKind::Core && c.builtin) else {
        return error(StatusCode::CONFLICT, "not_local_core", "Local Studio engine is not active.");
    };
    let Some(core_url) = conn.core_url.as_deref().map(|u| u.trim_end_matches('/').to_string()) else {
        return error(StatusCode::SERVICE_UNAVAILABLE, "core_unavailable", "Local Core is not running.");
    };
    let cookie = st.local_core.ensure_fresh_auth(&st.http).await;
    let send_restore = |ck: Option<&str>| {
        let mut req = st
            .http
            .post(format!("{core_url}/admin-api/v1/sites/{slug}/restore"))
            .header("Origin", &core_url)
            .timeout(std::time::Duration::from_secs(15));
        if let Some(c) = ck {
            req = req.header("Cookie", c);
        }
        req.send()
    };
    let mut restore_res = match send_restore(cookie.as_deref()).await {
        Ok(r) => r,
        Err(e) => return error(StatusCode::BAD_GATEWAY, "core_unreachable", &format!("Local Core did not respond: {e}")),
    };
    if restore_res.status() == reqwest::StatusCode::UNAUTHORIZED {
        if let Some(fresh) = st.local_core.refresh_auth_if_stale(&st.http, cookie.as_deref()).await {
            if let Ok(retry) = send_restore(Some(&fresh)).await {
                restore_res = retry;
            }
        }
    }
    if !restore_res.status().is_success() {
        let txt = restore_res.text().await.unwrap_or_default();
        return error(StatusCode::BAD_REQUEST, "restore_failed", &format!("Could not restore site: {txt}"));
    }

    if let Some(dest) = unpark_folder(&st.sites_root_dir(), slug) {
        let dest_str = dest.to_string_lossy().to_string();
        st.update(|s| {
            if let Some(c) = s.connections.iter_mut().find(|c| c.id == conn.id) {
                c.site_folders.insert(slug.to_string(), dest_str.clone());
            }
        });
    }
    json_response(StatusCode::OK, json!({ "ok": true, "slug": slug }))
}

/// Permanently deletes a locally trashed site from local Core and removes its folder from `.trash/`.
async fn purge_local_site(st: &Shared, slug: &str) -> Response {
    let slug = slug.trim();
    if !valid_local_slug(slug) || slug == "default" {
        return error(StatusCode::BAD_REQUEST, "invalid_slug", "Invalid site slug.");
    }
    let Some(conn) = st.active().filter(|c| c.kind == ConnectionKind::Core && c.builtin) else {
        return error(StatusCode::CONFLICT, "not_local_core", "Local Studio engine is not active.");
    };
    let Some(core_url) = conn.core_url.as_deref().map(|u| u.trim_end_matches('/').to_string()) else {
        return error(StatusCode::SERVICE_UNAVAILABLE, "core_unavailable", "Local Core is not running.");
    };
    let cookie = st.local_core.ensure_fresh_auth(&st.http).await;
    let send_purge = |ck: Option<&str>| {
        let mut req = st
            .http
            .delete(format!("{core_url}/admin-api/v1/sites/{slug}?permanent=true"))
            .header("Origin", &core_url)
            .timeout(std::time::Duration::from_secs(20));
        if let Some(c) = ck {
            req = req.header("Cookie", c);
        }
        req.send()
    };
    let mut purge_res = match send_purge(cookie.as_deref()).await {
        Ok(r) => r,
        Err(e) => return error(StatusCode::BAD_GATEWAY, "core_unreachable", &format!("Local Core did not respond: {e}")),
    };
    if purge_res.status() == reqwest::StatusCode::UNAUTHORIZED {
        if let Some(fresh) = st.local_core.refresh_auth_if_stale(&st.http, cookie.as_deref()).await {
            if let Ok(retry) = send_purge(Some(&fresh)).await {
                purge_res = retry;
            }
        }
    }
    if !(purge_res.status().is_success() || purge_res.status() == reqwest::StatusCode::NOT_FOUND) {
        let txt = purge_res.text().await.unwrap_or_default();
        return error(StatusCode::BAD_REQUEST, "purge_failed", &format!("Could not permanently delete site: {txt}"));
    }

    st.update(|s| {
        if let Some(c) = s.connections.iter_mut().find(|c| c.id == conn.id) {
            c.site_folders.remove(slug);
        }
    });
    // Everything else kept for the site goes with it, so a new site with this name starts clean and
    // can never publish over this one's place online. Trash keeps all of it, for Restore.
    let trash = st.sites_root_dir().join(".trash");
    let mut left: Vec<String> = Vec::new();
    let mut note = |what: &str, r: Result<(), String>| {
        if let Err(e) = r {
            left.push(format!("{what} ({e})"));
        }
    };
    note("its publishing link", super::sync::forget_site_link(&st.config_dir, &conn.id, slug));
    note("its environment variables", super::site_env::forget(&st.config_dir, &conn.id, slug));
    // Another site may be in that folder by now: the history there is its own.
    if let Some(folder) = parked_from(&trash, slug).filter(|f| !in_use(&st.snapshot().connections, f)) {
        note("its undo history", super::snapshots::forget(&st.config_dir, &folder));
    }
    // After the history: where the site was kept is read from beside its code.
    note("its code", remove_parked(&trash, slug));
    let chats = st.chats.delete_site("local", slug).unwrap_or_else(|e| {
        note("its chats", Err(e));
        Vec::new()
    });
    if !left.is_empty() {
        return error(StatusCode::INTERNAL_SERVER_ERROR, "purge_incomplete", &format!("The site was deleted, but some of its files could not be removed: {}.", left.join(", ")));
    }
    json_response(StatusCode::OK, json!({ "ok": true, "purged": true, "slug": slug, "chats": chats }))
}

// A trashed site's code is `.trash/<slug>`, beside `.trash/<slug>.path`: the folder it came from.

fn parked_from(trash: &Path, slug: &str) -> Option<PathBuf> {
    std::fs::read_to_string(trash.join(format!("{slug}.path"))).ok().map(PathBuf::from)
}

/// Whether a site of any connection has its code in this folder.
fn in_use(connections: &[Connection], folder: &Path) -> bool {
    let real = |p: &Path| {
        crate::process_guard::canonicalize_clean(p)
            .unwrap_or_else(|_| crate::process_guard::strip_windows_verbatim_prefix(p.to_path_buf()))
    };
    let folder = real(folder);
    connections
        .iter()
        .flat_map(|c| c.site_folders.values().chain(&c.workspace_dir))
        .any(|dir| crate::process_guard::path_eq(&real(Path::new(dir.trim())), &folder))
}

fn park_folder(trash: &Path, slug: &str, src: &Path) {
    let _ = std::fs::create_dir_all(trash);
    // The real path (no symlinks): the undo history is kept under it.
    let from = crate::process_guard::canonicalize_clean(src).unwrap_or_else(|_| src.to_path_buf());
    let _ = std::fs::write(trash.join(format!("{slug}.path")), from.to_string_lossy().as_bytes());
    if src.exists() {
        let dst = trash.join(slug);
        let _ = crate::process_guard::remove_dir_all_retry(&dst);
        // On another disk it can't be moved: it stays where it is, and Restore finds it there.
        let _ = crate::process_guard::rename_retry(src, &dst);
    }
}

/// Puts a trashed site's code back where it was (its undo history and links go by that folder), or
/// in a free folder when something else is there now. Returns where it is.
fn unpark_folder(sites_root: &Path, slug: &str) -> Option<PathBuf> {
    let trash = sites_root.join(".trash");
    let parked = trash.join(slug);
    let original = parked_from(&trash, slug);
    let dest = if parked.exists() {
        let first = original.unwrap_or_else(|| sites_root.join(slug));
        let more = (1u32..).map(|n| sites_root.join(if n == 1 { format!("{slug}-restored") } else { format!("{slug}-restored-{n}") }));
        let dest = std::iter::once(first).chain(more).find(|p| !p.exists())?;
        let _ = dest.parent().map(std::fs::create_dir_all);
        crate::process_guard::rename_retry(&parked, &dest).ok()?;
        dest
    } else {
        original.filter(|p| p.is_dir())?
    };
    let _ = crate::process_guard::remove_file_retry(&trash.join(format!("{slug}.path")));
    Some(dest)
}

fn remove_parked(trash: &Path, slug: &str) -> Result<(), String> {
    let dir = trash.join(slug);
    if dir.exists() {
        crate::process_guard::remove_dir_all_retry(&dir).map_err(|e| e.to_string())?;
    }
    let _ = crate::process_guard::remove_file_retry(&trash.join(format!("{slug}.path")));
    Ok(())
}

fn sanitize_download_filename(name: &str) -> String {
    let replaced: String = name
        .chars()
        .map(|c| {
            if matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') || (c as u32) < 0x20 {
                '-'
            } else {
                c
            }
        })
        .collect();
    let trimmed = replaced.trim().trim_start_matches('.').trim_end_matches(['.', ' ']).trim();
    let base = if trimmed.is_empty() { "download" } else { trimmed };
    let stem_reserved = base
        .split('.')
        .next()
        .is_some_and(|stem| crate::process_guard::is_windows_reserved_name(stem.trim_end_matches(' ')));
    if crate::process_guard::is_windows_reserved_name(base) || stem_reserved {
        format!("_{base}")
    } else {
        base.to_string()
    }
}

fn save_download_to_dir(dir: &Path, name: &str, bytes: &[u8]) -> Result<PathBuf, String> {
    let clean = sanitize_download_filename(name);
    let (stem, ext) = match clean.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() && !e.is_empty() => (s.trim_end_matches(['.', ' ']).to_string(), format!(".{e}")),
        _ => (clean.clone(), String::new()),
    };
    let mut path = dir.join(&clean);
    let mut n = 2;
    while path.exists() {
        path = dir.join(format!("{stem} ({n}){ext}"));
        n += 1;
    }
    std::fs::write(&path, bytes).map_err(|e| e.to_string())?;
    Ok(path)
}

fn save_download(st: &Shared, name: &str, bytes: &[u8]) -> Result<PathBuf, String> {
    use tauri::Manager;
    let dir = st.app.path().download_dir().map_err(|e| e.to_string())?;
    let path = save_download_to_dir(&dir, name, bytes)?;
    let _ = st.app.opener().reveal_item_in_dir(&path);
    Ok(path)
}

async fn read_json<T: serde::de::DeserializeOwned>(req: Request<Body>) -> Result<T, Response> {
    let bytes = axum::body::to_bytes(req.into_body(), 1024 * 1024).await.map_err(|_| error(StatusCode::PAYLOAD_TOO_LARGE, "too_large", "Request body too large"))?;
    serde_json::from_slice(&bytes).map_err(|e| error(StatusCode::BAD_REQUEST, "invalid_json", &e.to_string()))
}

// Signing in to Cloud with Google or GitHub ------------------------------------------------------
//
// The app is a native app, so the sign-in happens in the person's own browser (where they are
// already signed in to Google or GitHub) and comes back to an address on this computer, the app's
// own server (RFC 8252). The state ties the return to this sign-in; PKCE keeps the code useless to
// anyone but this app. Cloud's side (the `desktop` client, the loopback return and the exchange) is
// Local desktop project workspace metadata and persistence.

const AUTH_TTL: std::time::Duration = std::time::Duration::from_secs(10 * 60);

pub struct PendingAuth {
    state: String,
    verifier: String,
    redirect_uri: String,
    started: std::time::Instant,
    result: Option<Result<String, String>>,
}

fn random_b64(n: usize) -> String {
    use base64::Engine;
    use rand::RngCore;
    let mut b = vec![0u8; n];
    rand::thread_rng().fill_bytes(&mut b);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(b)
}

fn cloud_auth_start(st: &Shared, provider: &str) -> Response {
    use base64::Engine;
    let cloud = st.cloud_connection();
    let state = random_b64(24);
    let verifier = random_b64(32);
    let challenge = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(ring::digest::digest(&ring::digest::SHA256, verifier.as_bytes()));
    let redirect_uri = format!("{}/__desktop/oauth", st.origin());
    let Ok(mut url) = url::Url::parse(&format!("{}/v1/auth/oauth/{provider}/start", cloud.cloud_api())) else {
        return error(StatusCode::INTERNAL_SERVER_ERROR, "invalid_url", "OvertCMS Cloud's address is not valid.");
    };
    url.query_pairs_mut()
        .append_pair("mode", "redirect")
        .append_pair("client", "desktop")
        .append_pair("redirect_uri", &redirect_uri)
        .append_pair("state", &state)
        .append_pair("code_challenge", &challenge)
        .append_pair("code_challenge_method", "S256");
    if let Ok(mut p) = st.cloud_auth.lock() {
        *p = Some(PendingAuth { state, verifier, redirect_uri: redirect_uri.clone(), started: std::time::Instant::now(), result: None });
    }
    // A debug build under test: the test follows the address itself (no browser opens).
    #[cfg(debug_assertions)]
    if std::env::var_os("OVERTCMS_STUDIO_TEST_NO_BROWSER").is_some() {
        return json_response(StatusCode::OK, json!({ "ok": true, "redirectUri": redirect_uri, "authUrl": url.as_str() }));
    }
    match st.app.opener().open_url(url.as_str(), None::<&str>) {
        Ok(()) => json_response(StatusCode::OK, json!({ "ok": true, "redirectUri": redirect_uri })),
        Err(e) => error(StatusCode::INTERNAL_SERVER_ERROR, "open_failed", &format!("Could not open your browser: {e}")),
    }
}

fn cloud_auth_result(st: &Shared) -> Response {
    let Ok(mut guard) = st.cloud_auth.lock() else { return json_response(StatusCode::OK, json!({ "status": "idle" })) };
    let Some(p) = guard.as_ref() else { return json_response(StatusCode::OK, json!({ "status": "idle" })) };
    if p.started.elapsed() > AUTH_TTL {
        *guard = None;
        return json_response(StatusCode::OK, json!({ "status": "expired" }));
    }
    let Some(res) = p.result.as_ref() else {
        return json_response(StatusCode::OK, json!({ "status": "pending" }));
    };
    // Kept until the client clears it (`DELETE /cloud-auth`) or starts a new sign-in, so a React
    // re-render during polling can never discard the one-time code before the exchange runs.
    match res {
        Ok(code) => json_response(StatusCode::OK, json!({ "status": "done", "code": code, "codeVerifier": p.verifier, "redirectUri": p.redirect_uri })),
        Err(msg) => json_response(StatusCode::OK, json!({ "status": "error", "message": msg })),
    }
}

/// `GET /__desktop/oauth?state=…&code=…` (or `error=…`): the browser is back from Cloud.
pub fn oauth_return(st: &Shared, req: &Request<Body>) -> Response {
    let q: std::collections::HashMap<String, String> = req.uri().query().map(|q| url::form_urlencoded::parse(q.as_bytes()).into_owned().collect()).unwrap_or_default();
    let given = q.get("state").map(String::as_str).unwrap_or("");
    let outcome = {
        let Ok(mut guard) = st.cloud_auth.lock() else { return oauth_page(false, "Studio could not take this sign-in. Go back to it and try again.") };
        match guard.as_mut() {
            Some(p) if p.result.is_none() && p.started.elapsed() <= AUTH_TTL && !given.is_empty() && super::constant_eq(given.as_bytes(), p.state.as_bytes()) => {
                let code = q.get("code").map(|c| c.trim().to_string()).filter(|c| !c.is_empty() && c.len() <= 4096);
                let err = q.get("error_description").or_else(|| q.get("error")).map(|e| e.chars().take(300).collect::<String>());
                p.result = Some(match (code, err) {
                    (Some(c), None) => Ok(c),
                    (_, Some(e)) => Err(format!("Signing in did not finish: {e}")),
                    (None, None) => Err("Signing in did not finish.".into()),
                });
                p.result.as_ref().map(|r| r.is_ok())
            }
            _ => None,
        }
    };
    let _ = st.events.send(json!({ "type": "cloud-auth" }));
    crate::reveal_main_window(&st.app);
    match outcome {
        Some(true) => oauth_page(true, "You are signed in. Go back to OvertCMS Studio; you can close this tab."),
        Some(false) => oauth_page(false, "Signing in did not finish. Go back to OvertCMS Studio and try again."),
        None => oauth_page(false, "This sign-in is not for this app, or it has expired. Go back to OvertCMS Studio and start again."),
    }
}

fn oauth_page(ok: bool, text: &str) -> Response {
    let title = if ok { "Signed in" } else { "Not signed in" };
    let html = format!(
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>{title} · OvertCMS Studio</title>\
<style>:root{{color-scheme:light dark}}body{{margin:0;min-height:100vh;display:grid;place-items:center;font:15px/1.5 -apple-system,BlinkMacSystemFont,\"Segoe UI\",sans-serif;background:Canvas;color:CanvasText}}main{{max-width:360px;padding:24px;text-align:center}}h1{{margin:0 0 8px;font-size:22px;font-weight:500;letter-spacing:-.02em}}p{{margin:0;opacity:.7}}</style>\
</head><body><main><h1>{title}</h1><p>{}</p></main></body></html>",
        text.replace('&', "&amp;").replace('<', "&lt;")
    );
    let mut res = Response::new(Body::from(html));
    *res.status_mut() = if ok { StatusCode::OK } else { StatusCode::BAD_REQUEST };
    let h = res.headers_mut();
    h.insert(axum::http::header::CONTENT_TYPE, axum::http::HeaderValue::from_static("text/html; charset=utf-8"));
    h.insert(axum::http::header::CACHE_CONTROL, axum::http::HeaderValue::from_static("no-store"));
    h.insert(axum::http::header::REFERRER_POLICY, axum::http::HeaderValue::from_static("no-referrer"));
    h.insert(axum::http::header::CONTENT_SECURITY_POLICY, axum::http::HeaderValue::from_static("default-src 'none'; style-src 'unsafe-inline'"));
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_long_name_makes_a_slug_core_accepts() {
        // 48 characters end right after "best", where a hyphen used to be left behind.
        let slug = local_slug("The quarterly review of the very best new pizzas in town").unwrap();
        assert!(slug.len() <= 48 && !slug.ends_with('-') && !slug.contains("--"), "{slug}");
        let cut = local_slug(&format!("{} tail", "a".repeat(47))).unwrap();
        assert_eq!(cut, "a".repeat(47));
        assert_eq!(local_slug("  Café & Bar!  ").as_deref(), Some("caf-bar"));
        assert_eq!(local_slug("日本"), None);
        assert_eq!(local_slug("x"), None);
    }

    #[test]
    fn an_import_never_writes_over_a_folder_and_takes_only_its_own_files_back() {
        let root = std::env::temp_dir().join(format!("studio-import-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        // An empty folder is used as it is, and stays when the import is taken back.
        assert_eq!(import_folder(&root, "shop"), root);
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::write(root.join("package.json"), "{}").unwrap();
        clear_import_folder(&root, true);
        assert!(is_empty_dir(&root));
        // Anything in it: a new folder inside, never one that has files.
        std::fs::create_dir_all(root.join("shop")).unwrap();
        std::fs::write(root.join("shop/mine.txt"), "mine").unwrap();
        let dest = import_folder(&root, "shop");
        assert_eq!(dest, root.join("shop-2"));
        std::fs::create_dir_all(&dest).unwrap();
        clear_import_folder(&dest, false);
        assert!(!dest.exists() && root.join("shop/mine.txt").is_file());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_trashed_site_goes_back_where_it_was_and_a_deleted_one_leaves_nothing() {
        let root = std::env::temp_dir().join(format!("studio-trash-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let root = crate::process_guard::canonicalize_clean(&root).unwrap();
        let sites = root.join("sites");
        let trash = sites.join(".trash");
        let src = root.join("work/my-site");
        std::fs::create_dir_all(&src).unwrap();
        std::fs::write(src.join("package.json"), "{}").unwrap();

        park_folder(&trash, "shop", &src);
        assert!(!src.exists() && trash.join("shop/package.json").is_file());
        assert_eq!(parked_from(&trash, "shop").as_deref(), Some(src.as_path()));
        assert_eq!(unpark_folder(&sites, "shop").as_deref(), Some(src.as_path()));
        assert!(src.join("package.json").is_file() && parked_from(&trash, "shop").is_none());

        // Something else is there now: it is left alone.
        park_folder(&trash, "shop", &src);
        std::fs::create_dir_all(&src).unwrap();
        assert_eq!(unpark_folder(&sites, "shop"), Some(sites.join("shop-restored")));

        park_folder(&trash, "shop", &sites.join("shop-restored"));
        remove_parked(&trash, "shop").unwrap();
        assert_eq!(std::fs::read_dir(&trash).unwrap().count(), 0);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_folder_another_site_uses_keeps_its_history() {
        let root = std::env::temp_dir().join(format!("studio-in-use-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("shop")).unwrap();
        let shop = crate::process_guard::canonicalize_clean(root.join("shop")).unwrap();
        let mut a = Connection::local("http://127.0.0.1:1".into());
        let b = a.clone();
        assert!(!in_use(&[a.clone(), b.clone()], &shop));
        // By its real path, however it was written down, in any connection.
        a.site_folders.insert("shop-2".into(), root.join("./shop/").to_string_lossy().into_owned());
        assert!(in_use(&[b.clone(), a], &shop));
        let mut single = b;
        single.workspace_dir = Some(shop.to_string_lossy().into_owned());
        assert!(in_use(&[single.clone()], &shop) && !in_use(&[single], &root.join("gone")));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn cleanup_import_files_forgets_snapshots_before_clearing_folder() {
        let root = std::env::temp_dir().join(format!("studio-discard-clone-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let config_dir = root.join("config");
        let dest = root.join("sites/shop");
        std::fs::create_dir_all(dest.join("src")).unwrap();
        std::fs::write(dest.join("src/index.astro"), "hi").unwrap();
        let canon = crate::process_guard::canonicalize_clean(&dest).unwrap();
        let repo = super::super::snapshots::Snapshots::at(&config_dir, &canon, super::super::turns::Turns::default());
        repo.ensure();
        assert!(!repo.head().is_empty());

        cleanup_import_files(&config_dir, &dest, false);
        assert!(!dest.exists());
        assert_eq!(std::fs::read_dir(config_dir.join("snapshots")).unwrap().count(), 0);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn save_download_sanitizes_reserved_names_and_ntfs_chars() {
        let dir = std::env::temp_dir().join(format!("studio-download-sanitize-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let p1 = save_download_to_dir(&dir, "CON", b"a").unwrap();
        assert_eq!(p1.file_name().unwrap().to_string_lossy(), "_CON");
        let p2 = save_download_to_dir(&dir, "nul.txt", b"b").unwrap();
        assert_eq!(p2.file_name().unwrap().to_string_lossy(), "_nul.txt");
        let p3 = save_download_to_dir(&dir, "COM1 .tar.gz", b"c").unwrap();
        assert_eq!(p3.file_name().unwrap().to_string_lossy(), "_COM1 .tar.gz");
        let p4 = save_download_to_dir(&dir, "a<b>c:d\"e/f\\g|h?i*j.. ", b"d").unwrap();
        let name4 = p4.file_name().unwrap().to_string_lossy().to_string();
        assert_eq!(name4, "a-b-c-d-e-f-g-h-i-j");
        assert!(!crate::process_guard::has_invalid_ntfs_chars(&name4));
        let p5 = save_download_to_dir(&dir, "...", b"e").unwrap();
        assert_eq!(p5.file_name().unwrap().to_string_lossy(), "download");
        let p6 = save_download_to_dir(&dir, "...", b"f").unwrap();
        assert_eq!(p6.file_name().unwrap().to_string_lossy(), "download (2)");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn in_use_matches_nonexistent_paths_and_windows_case_insensitively() {
        let mut conn = Connection::local("http://127.0.0.1:1".into());
        #[cfg(windows)]
        {
            conn.site_folders.insert("shop".into(), r"C:\Users\Dev\Sites\MyShop\".into());
            assert!(in_use(&[conn.clone()], Path::new(r"c:\users\dev\sites\myshop")));
            assert!(in_use(&[conn], Path::new(r"\\?\C:\Users\Dev\Sites\MYSHOP")));
        }
        #[cfg(not(windows))]
        {
            conn.site_folders.insert("shop".into(), "/tmp/overtcms-nonexistent/MyShop/".into());
            assert!(in_use(&[conn.clone()], Path::new("/tmp/overtcms-nonexistent/MyShop")));
            assert!(!in_use(&[conn], Path::new("/tmp/overtcms-nonexistent/myshop")));
        }
    }
}
