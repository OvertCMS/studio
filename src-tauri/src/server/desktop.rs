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
        (_, ["canvas", rest @ ..]) => super::canvas_api::handle(st, &method, rest, req).await,
        (m, ["agents", rest @ ..]) => super::agents::handle(st, &m, rest, req).await,
        (m, ["dev", rest @ ..]) => {
            let q = req.uri().query().map(str::to_string);
            match super::devserver::handle(st, &m, rest, q.as_deref()).await {
                Some((status, v)) => json_response(status, v),
                None => error(StatusCode::NOT_FOUND, "not_found", "Unknown dev server route"),
            }
        }
        (Method::GET, ["state"]) => state(st),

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
        (Method::POST, ["clone-site"]) => clone_site(st, req).await,
        (Method::GET, ["templates"]) => json_response(StatusCode::OK, json!({ "templates": super::templates::list() })),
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

async fn clone_site(st: &Shared, req: Request<Body>) -> Response {
    let q: std::collections::HashMap<String, String> = req
        .uri()
        .query()
        .map(|qs| url::form_urlencoded::parse(qs.as_bytes()).into_owned().collect())
        .unwrap_or_default();
    let parent_raw = q.get("dir").map(String::as_str).unwrap_or("").trim();
    let core_raw = q.get("coreUrl").map(String::as_str).unwrap_or("").trim().trim_end_matches('/');
    let project_id = q.get("projectId").map(String::as_str).unwrap_or("").trim().to_string();
    let project_name = q.get("projectName").map(String::as_str).unwrap_or("").trim().to_string();
    let site_slug = q.get("siteSlug").map(String::as_str).unwrap_or("site").trim().to_string();
    let site_name = q.get("siteName").map(String::as_str).unwrap_or(&site_slug).trim().to_string();
    let live_url = q.get("liveUrl").map(String::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    let delivery_url = q.get("deliveryUrl").map(String::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    let org_id = q.get("orgId").map(String::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);

    if parent_raw.is_empty() {
        return error(StatusCode::BAD_REQUEST, "no_folder", "Choose a folder on this computer first.");
    }
    let parent = PathBuf::from(parent_raw);
    if !parent.is_dir() {
        return error(StatusCode::BAD_REQUEST, "no_folder", "That folder does not exist.");
    }
    let with_scheme = if core_raw.contains("://") { core_raw.to_string() } else { format!("http://{core_raw}") };
    let Ok(u) = url::Url::parse(&with_scheme) else {
        return error(StatusCode::BAD_REQUEST, "invalid_url", "Enter a valid local Core address, like http://127.0.0.1:8080.");
    };
    if !matches!(u.scheme(), "http" | "https") || u.host_str().is_none() {
        return error(StatusCode::BAD_REQUEST, "invalid_url", "Enter a valid local Core address, like http://127.0.0.1:8080.");
    }
    let core = with_scheme.trim_end_matches('/').to_string();
    match st.http.get(format!("{core}/healthz")).timeout(std::time::Duration::from_secs(8)).send().await {
        Ok(r) if r.status().is_success() => {}
        Ok(r) => return error(StatusCode::BAD_GATEWAY, "not_core", &format!("{core} answered, but not as an OvertCMS Core ({}).", r.status().as_u16())),
        Err(_) => return error(StatusCode::BAD_GATEWAY, "unreachable", &format!("No Core answered at {core}.")),
    }

    let bytes = match axum::body::to_bytes(req.into_body(), super::sync::MAX_REMOTE_ZIP).await {
        Ok(b) => b,
        Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "too_large", "The Cloud site archive is too large."),
    };
    let clean_slug: String = site_slug
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '-' })
        .collect::<String>()
        .trim_matches('-')
        .to_string();
    let folder_name = if clean_slug.is_empty() { "site".to_string() } else { clean_slug };
    let is_empty_dir = |p: &Path| std::fs::read_dir(p).map(|mut rd| rd.next().is_none()).unwrap_or(false);
    let dest = if is_empty_dir(&parent) {
        parent.clone()
    } else {
        let mut candidate = parent.join(&folder_name);
        let mut n = 2usize;
        while candidate.exists() && !is_empty_dir(&candidate) {
            candidate = parent.join(format!("{folder_name}-{n}"));
            n += 1;
        }
        candidate
    };
    if let Err(e) = std::fs::create_dir_all(&dest) {
        return error(StatusCode::INTERNAL_SERVER_ERROR, "mkdir_failed", &format!("Could not create folder: {e}"));
    }
    let (zip, d) = (bytes.to_vec(), dest.clone());
    match tokio::task::spawn_blocking(move || super::sync::unpack(&zip, &d)).await {
        Ok(Ok(())) => {}
        Ok(Err(e)) => return error(StatusCode::UNPROCESSABLE_ENTITY, "unpack_failed", &e),
        Err(e) => return error(StatusCode::INTERNAL_SERVER_ERROR, "unpack_failed", &e.to_string()),
    }
    if !dest.join("package.json").is_file() {
        return error(StatusCode::UNPROCESSABLE_ENTITY, "not_site", "The downloaded Cloud site did not contain a package.json.");
    }
    let dest_str = dest.to_string_lossy().to_string();
    let conn = Connection {
        id: new_id(),
        kind: ConnectionKind::Core,
        name: site_name.clone(),
        core_url: Some(core),
        workspace_dir: Some(dest_str.clone()),
        cloud_api_url: None,
        cloud_app_url: None,
        admin_url: None,
        builtin: false,
        site_folders: std::collections::HashMap::new(),
        active_site: Some("default".into()),
    };
    let mut final_id = conn.id.clone();
    switched(st);
    st.update(|s| {
        let same = s.connections.iter().find(|c| c.kind == conn.kind && c.core_url == conn.core_url && c.workspace_dir == conn.workspace_dir).map(|c| c.id.clone());
        match same {
            Some(existing) => {
                final_id = existing.clone();
                s.active = Some(existing);
            }
            None => {
                s.connections.push(conn);
                s.active = Some(final_id.clone());
            }
        }
    });
    if let Ok(canon) = std::fs::canonicalize(&dest) {
        super::workspace::Snapshots::of(st, &canon).ensure();
    }
    if !project_id.is_empty() && !site_slug.is_empty() {
        let now = chrono_like_now();
        let mut link = json!({
            "version": 1,
            "projectId": project_id,
            "projectName": project_name,
            "siteSlug": site_slug,
            "siteName": site_name,
            "linkedAt": now,
            "base": {},
        });
        if let Some(oid) = org_id {
            link["orgId"] = json!(oid);
        }
        if let Some(u) = live_url {
            link["liveUrl"] = json!(u);
        }
        if let Some(u) = delivery_url {
            link["deliveryUrl"] = json!(u);
        }
        let _ = super::sync::save_link_for(st, &final_id, "default", &link);
    }
    json_response(StatusCode::OK, json!({ "ok": true, "folder": dest_str, "connectionId": final_id }))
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
    if slug.is_empty() {
        return error(StatusCode::BAD_REQUEST, "invalid_slug", "Site slug is required.");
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
    let clean_slug: String = raw_slug
        .to_ascii_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect::<String>()
        .split('-')
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    let slug = if clean_slug.len() < 2 { format!("site-{}", &new_id()[..4]) } else { clean_slug.chars().take(48).collect() };
    let template = body.template.as_deref().map(str::trim).filter(|s| !s.is_empty()).unwrap_or("blank").to_string();

    let Some(conn) = st.active() else {
        return error(StatusCode::CONFLICT, "no_connection", "No active local Core.");
    };
    let Some(core_url) = conn.core_url.clone() else {
        return error(StatusCode::CONFLICT, "no_core", "Active connection is not a Core.");
    };

    // 1. Create the site inside the local Core engine (unlimited local sites).
    let cookie = if conn.builtin {
        match st.local_core.cookie_header() {
            Some(c) => Some(c),
            None => st.local_core.refresh_auth(&st.http).await,
        }
    } else {
        None
    };
    let mut create_req = st
        .http
        .post(format!("{core_url}/admin-api/v1/sites"))
        .header("Origin", &core_url)
        .json(&json!({ "name": name, "slug": slug }))
        .timeout(std::time::Duration::from_secs(15));
    if let Some(c) = &cookie {
        create_req = create_req.header("Cookie", c);
    }
    let create_res = match create_req.send().await {
        Ok(r) => r,
        Err(e) => return error(StatusCode::BAD_GATEWAY, "core_unreachable", &format!("Could not create site in local Core: {e}")),
    };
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
    let dest = match body.dir.as_deref().map(str::trim).filter(|d| !d.is_empty()) {
        Some(custom) => PathBuf::from(custom),
        None => {
            let root = st.sites_root_dir();
            let mut candidate = root.join(&created_slug);
            let mut n = 2usize;
            while candidate.exists() && std::fs::read_dir(&candidate).map(|mut rd| rd.next().is_some()).unwrap_or(false) {
                candidate = root.join(format!("{created_slug}-{n}"));
                n += 1;
            }
            candidate
        }
    };
    let (tpl, d_clone) = (template.clone(), dest.clone());
    let seed_bytes = match tokio::task::spawn_blocking(move || super::templates::unpack_template(&tpl, &d_clone)).await {
        Ok(Ok(seed)) => seed,
        Ok(Err(e)) => return error(StatusCode::INTERNAL_SERVER_ERROR, "template_failed", &e),
        Err(e) => return error(StatusCode::INTERNAL_SERVER_ERROR, "template_failed", &e.to_string()),
    };

    // 3. Seed starter schema & content into the new local Core site if the template provides seed.ndjson.
    if let Some(seed) = seed_bytes {
        let mut import_req = st
            .http
            .post(format!("{core_url}/admin-api/v1/sites/{created_slug}/import"))
            .header("Origin", &core_url)
            .header("Content-Type", "application/x-ndjson")
            .body(seed)
            .timeout(std::time::Duration::from_secs(30));
        if let Some(c) = &cookie {
            import_req = import_req.header("Cookie", c);
        }
        let _ = import_req.send().await;
    }

    if let Ok(canon) = std::fs::canonicalize(&dest) {
        super::workspace::Snapshots::of(st, &canon).ensure();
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
    let cookie = st.local_core.cookie_header();
    let mut del_req = st
        .http
        .delete(format!("{core_url}/admin-api/v1/sites/{slug}"))
        .header("Origin", &core_url)
        .timeout(std::time::Duration::from_secs(15));
    if let Some(c) = &cookie {
        del_req = del_req.header("Cookie", c);
    }
    match del_req.send().await {
        Ok(r) if r.status().is_success() => {}
        Ok(r) => {
            let txt = r.text().await.unwrap_or_default();
            return error(StatusCode::BAD_REQUEST, "trash_failed", &format!("Could not move site to trash: {txt}"));
        }
        Err(e) => return error(StatusCode::BAD_GATEWAY, "core_unreachable", &format!("Local Core did not respond: {e}")),
    }

    if conn.active_site_slug() == slug {
        st.dev.stop().await;
    }

    let folder_opt = conn.site_folders.get(slug).cloned();
    let trash_dir = st.sites_root_dir().join(".trash");
    let _ = std::fs::create_dir_all(&trash_dir);
    if let Some(src_str) = &folder_opt {
        let src = PathBuf::from(src_str);
        if src.exists() {
            let dst = trash_dir.join(slug);
            let _ = std::fs::remove_dir_all(&dst);
            let _ = std::fs::rename(&src, &dst);
        }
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
    let cookie = st.local_core.cookie_header();
    let mut restore_req = st
        .http
        .post(format!("{core_url}/admin-api/v1/sites/{slug}/restore"))
        .header("Origin", &core_url)
        .timeout(std::time::Duration::from_secs(15));
    if let Some(c) = &cookie {
        restore_req = restore_req.header("Cookie", c);
    }
    match restore_req.send().await {
        Ok(r) if r.status().is_success() => {}
        Ok(r) => {
            let txt = r.text().await.unwrap_or_default();
            return error(StatusCode::BAD_REQUEST, "restore_failed", &format!("Could not restore site: {txt}"));
        }
        Err(e) => return error(StatusCode::BAD_GATEWAY, "core_unreachable", &format!("Local Core did not respond: {e}")),
    }

    let trash_src = st.sites_root_dir().join(".trash").join(slug);
    let dest = st.sites_root_dir().join(slug);
    if trash_src.exists() && !dest.exists() {
        let _ = std::fs::rename(&trash_src, &dest);
    }
    if dest.exists() {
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
    let cookie = st.local_core.cookie_header();
    let mut purge_req = st
        .http
        .delete(format!("{core_url}/admin-api/v1/sites/{slug}?permanent=true"))
        .header("Origin", &core_url)
        .timeout(std::time::Duration::from_secs(20));
    if let Some(c) = &cookie {
        purge_req = purge_req.header("Cookie", c);
    }
    match purge_req.send().await {
        Ok(r) if r.status().is_success() || r.status() == reqwest::StatusCode::NOT_FOUND => {}
        Ok(r) => {
            let txt = r.text().await.unwrap_or_default();
            return error(StatusCode::BAD_REQUEST, "purge_failed", &format!("Could not permanently delete site: {txt}"));
        }
        Err(e) => return error(StatusCode::BAD_GATEWAY, "core_unreachable", &format!("Local Core did not respond: {e}")),
    }

    let trash_dir = st.sites_root_dir().join(".trash").join(slug);
    if trash_dir.exists() {
        let _ = std::fs::remove_dir_all(&trash_dir);
    }
    st.update(|s| {
        if let Some(c) = s.connections.iter_mut().find(|c| c.id == conn.id) {
            c.site_folders.remove(slug);
        }
    });
    json_response(StatusCode::OK, json!({ "ok": true, "purged": true, "slug": slug }))
}

fn chrono_like_now() -> String {
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    format!("{secs}")
}

fn save_download(st: &Shared, name: &str, bytes: &[u8]) -> Result<PathBuf, String> {
    use tauri::Manager;
    let dir = st.app.path().download_dir().map_err(|e| e.to_string())?;
    let clean: String = name.chars().map(|c| if matches!(c, '/' | '\\' | ':' | '\0') { '-' } else { c }).collect();
    let clean = clean.trim_start_matches('.').trim();
    let clean = if clean.is_empty() { "download" } else { clean };
    let (stem, ext) = match clean.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() => (s.to_string(), format!(".{e}")),
        _ => (clean.to_string(), String::new()),
    };
    let mut path = dir.join(clean);
    let mut n = 2;
    while path.exists() {
        path = dir.join(format!("{stem} ({n}){ext}"));
        n += 1;
    }
    std::fs::write(&path, bytes).map_err(|e| e.to_string())?;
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
// described in DESKTOP.md.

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
    {
        use tauri::Manager;
        if let Some(w) = st.app.get_window("main") {
            let _ = w.unminimize();
            let _ = w.show();
            let _ = w.set_focus();
        }
    }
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
