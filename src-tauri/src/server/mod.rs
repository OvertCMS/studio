//! The app's own server on 127.0.0.1. The window loads Studio from it, and every request Studio
//! makes goes to it, exactly as on the web, where nginx serves Studio and passes paths to Core:
//!
//! - `/` and the assets: Studio's interface, built into the app.
//! - `/studio-config.json`: the runtime settings, from the active connection.
//! - `/admin-api`, `/agent`, `/delivery`, `/mcp`, `/oauth`, `/.well-known`: passed to the active
//!   connection's Core (WebSockets too).
//! - `/cloud-api/…`: passed to OvertCMS Cloud's API, for a Cloud connection.
//! - `/workspace-api/v1/…`: the site's code on this computer: files, search, snapshots, builds.
//! - `/desktop-api/v1/…`: what only the app can do: connections, folders, the keychain, the browser,
//!   the site's dev server (`devserver.rs`), the Canvas's browser views (`canvas_api.rs`) and the
//!   events stream.
//!
//! Only the app's own window can use it: it answers to its own Host name only (no DNS rebinding),
//! every API request must carry the cookie the window received at launch (HttpOnly, SameSite=Strict,
//! a fresh random value each launch), and changes must come from its own Origin.
//!
//! A second server, on the preview port, serves the site's latest build to the Canvas.

pub mod agent_mcp;
pub mod agent_protocols;
pub mod agents;
mod assets;
mod canvas_api;
pub mod chats;
pub mod desktop;
pub mod devserver;
pub mod diagnostics;
pub mod inspect_ref;
pub mod jsonrpc_stdio;
pub mod local_files;
pub mod localadmin;
pub mod localcore;
mod preview;
mod proxy;
pub mod site_env;
mod sitecheck;
mod snapshots;
pub mod speech;
mod sync;
pub mod templates;
mod turns;
mod webfetch;
mod workspace;

use crate::state::Shared;
use axum::body::Body;
use axum::extract::{FromRequestParts, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, Request, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Router;
use serde_json::json;
use std::net::SocketAddr;
use tokio::net::TcpListener;

pub const TOKEN_COOKIE: &str = "ovd_session";
const CORE_PREFIXES: &[&str] = &["/admin-api", "/agent", "/delivery", "/mcp", "/oauth", "/.well-known"];

/// Binds both servers (on the remembered ports when they are free) and starts them.
/// Returns the two ports actually used.
pub async fn start(st: Shared) -> std::io::Result<(u16, u16)> {
    let (main, port) = bind_near(st.wanted_port()).await?;
    let (prev, preview_port) = bind_near(st.wanted_preview_port()).await?;
    st.set_ports(port, preview_port);

    // Boot the bundled local OvertCMS Core engine so Studio opens straight into local sites
    // with zero sign-in wall. When it can't start, Studio shows the reason (`coreError` in
    // /studio-config.json) and "Try again" restarts it.
    if let Ok(core_url) = st.local_core.start(&st.config_dir, &st.http).await {
        st.ensure_local_connection(core_url);
    }
    tauri::async_runtime::spawn(supervise_core(st.clone()));

    let app = Router::new().fallback(dispatch).with_state(st.clone());
    tauri::async_runtime::spawn(async move {
        let _ = axum::serve(main, app.into_make_service_with_connect_info::<SocketAddr>()).await;
    });
    let preview_app = Router::new().fallback(preview::serve).with_state(st.clone());
    tauri::async_runtime::spawn(async move {
        let _ = axum::serve(prev, preview_app).await;
    });
    if localadmin::available() {
        if let Ok((admin_listener, admin_port)) = bind_near(localadmin::FIRST_ADMIN_PORT).await {
            st.set_admin_port(admin_port);
            let admin_app = Router::new().fallback(localadmin::serve).with_state(st.clone());
            tauri::async_runtime::spawn(async move {
                let _ = axum::serve(admin_listener, admin_app).await;
            });
        }
    }
    Ok((port, preview_port))
}

/// Starts the local Core again when it exits on its own. A Core that keeps exiting is left stopped,
/// with its reason on screen, rather than started forever.
async fn supervise_core(st: Shared) {
    let mut recent: Vec<std::time::Instant> = Vec::new();
    loop {
        st.local_core.wait_for_crash().await;
        if !may_restart(&mut recent, std::time::Instant::now()) {
            continue;
        }
        if let Ok(core_url) = st.local_core.start(&st.config_dir, &st.http).await {
            st.ensure_local_connection(core_url);
        }
    }
}

/// At most three automatic restarts in five minutes.
fn may_restart(recent: &mut Vec<std::time::Instant>, now: std::time::Instant) -> bool {
    recent.retain(|t| now.duration_since(*t) < std::time::Duration::from_secs(300));
    if recent.len() >= 3 {
        return false;
    }
    recent.push(now);
    true
}

/// The port asked for, or the next free one after it.
async fn bind_near(port: u16) -> std::io::Result<(TcpListener, u16)> {
    let mut last = None;
    for p in port..port.saturating_add(40) {
        match TcpListener::bind(("127.0.0.1", p)).await {
            Ok(l) => return Ok((l, p)),
            Err(e) => last = Some(e),
        }
    }
    Err(last.unwrap_or_else(|| std::io::Error::other("no free port")))
}

async fn dispatch(State(st): State<Shared>, req: Request<Body>) -> Response {
    if !host_ok(&st, req.headers()) {
        return error(StatusCode::MISDIRECTED_REQUEST, "wrong_host", "This server only answers to OvertCMS Studio.");
    }
    let path = req.uri().path().to_string();
    if path == "/__desktop/enter" {
        return enter(&st, &req);
    }
    // The person's browser, back from signing in to Cloud with Google or GitHub (no session: it is
    // their browser, not Studio's window; the one-time state proves it is this sign-in).
    if path == "/__desktop/oauth" {
        return desktop::oauth_return(&st, &req);
    }
    // The Canvas's pages post keys and picks here, with the launch's canvas key (not the session).
    if path == "/__canvas/msg" {
        return canvas_api::message(&st, req).await;
    }
    // Studio's loopback MCP server for local CLI coding agents (authenticated by per-run bearer token).
    if path == "/__agent-mcp" {
        return agent_mcp::handle(&st, req).await;
    }
    if path == "/__agent-mcp/core" {
        return agent_mcp::handle_core(&st, req).await;
    }
    // Site-scoped loopback Draft Preview Delivery proxy for local Canvas dev & preview builds:
    // `/__site-draft/{secret}/{siteSlug}/delivery/v1/...` -> bundled local Core with read-only draft preview key.
    if let Some(rest) = path.strip_prefix("/__site-draft/") {
        if let Some((secret, after_secret)) = rest.split_once('/') {
            if !constant_eq(secret.as_bytes(), st.draft_secret.as_bytes()) {
                return error(StatusCode::FORBIDDEN, "invalid_draft_secret", "Draft preview token is invalid.");
            }
            if let Some((site_slug, tail)) = after_secret.split_once('/') {
                let target_path = format!("/{tail}");
                if !has_traversal(&target_path) && target_path.starts_with("/delivery/") {
                    let conn = st.active();
                    if let Some(c) = conn.as_ref().filter(|c| c.builtin) {
                        if let Some(up) = proxy::Upstream::core(c) {
                            return proxy::delivery_draft_for_site(&st, req, up, site_slug, &target_path).await;
                        }
                    }
                }
            }
        }
        return error(StatusCode::NOT_FOUND, "not_found", "Unknown site draft delivery route.");
    }
    // Site-scoped loopback Delivery API proxy for multi-site local Astro dev & builds:
    // `/__site-delivery/{siteSlug}/delivery/v1/...` -> active Core `/delivery/v1/...` with `X-OvertCMS-Site`.
    if let Some(rest) = path.strip_prefix("/__site-delivery/") {
        if let Some((site_slug, tail)) = rest.split_once('/') {
            let target_path = format!("/{tail}");
            if !has_traversal(&target_path) && target_path.starts_with("/delivery/") {
                let conn = st.active();
                if let Some(up) = conn.as_ref().and_then(proxy::Upstream::core) {
                    return proxy::delivery_for_site(&st, req, up, site_slug, &target_path).await;
                }
            }
        }
        return error(StatusCode::NOT_FOUND, "not_found", "Unknown site delivery route.");
    }

    let api = path == "/studio-config.json"
        || path.starts_with("/desktop-api/")
        || path.starts_with("/workspace-api/")
        || path == "/cloud-api"
        || path.starts_with("/cloud-api/")
        || CORE_PREFIXES.iter().any(|p| path == *p || path.starts_with(&format!("{p}/")));
    if !api {
        return assets::serve(&path, req.method());
    }
    if !has_session(&st, req.headers()) {
        return error(StatusCode::UNAUTHORIZED, "desktop_session", "Open Studio from its own window.");
    }
    let upgrade = is_websocket(req.headers());
    if (upgrade || !matches!(*req.method(), Method::GET | Method::HEAD | Method::OPTIONS)) && !origin_ok(&st, req.headers()) {
        return error(StatusCode::FORBIDDEN, "origin_not_allowed", "Requests must come from Studio's own window.");
    }

    if path == "/studio-config.json" {
        return desktop::studio_config(&st);
    }
    if let Some(rest) = path.strip_prefix("/desktop-api/v1") {
        return desktop::handle(&st, rest.to_string(), req).await;
    }
    if let Some(rest) = path.strip_prefix("/workspace-api/v1") {
        return workspace::handle(&st, rest.to_string(), req).await;
    }

    if path == "/cloud-api" || path.starts_with("/cloud-api/") {
        // The Cloud connection: the active one, or (for a site on this computer) the saved one.
        let Some(up) = proxy::Upstream::cloud(&st.cloud_connection()) else {
            return error(StatusCode::NOT_FOUND, "no_cloud", "Studio is not connected to OvertCMS Cloud.");
        };
        return forward(&st, req, up, upgrade).await;
    }
    let conn = st.active();
    let Some(up) = conn.as_ref().and_then(proxy::Upstream::core) else {
        return error(StatusCode::NOT_FOUND, "no_core", "Studio is not connected to a Core.");
    };
    forward(&st, req, up, upgrade).await
}

async fn forward(st: &Shared, req: Request<Body>, up: proxy::Upstream, upgrade: bool) -> Response {
    if upgrade {
        let (mut parts, _body) = req.into_parts();
        match axum::extract::ws::WebSocketUpgrade::from_request_parts(&mut parts, &()).await {
            Ok(ws) => proxy::websocket(st, ws, parts, up).await,
            Err(e) => e.into_response(),
        }
    } else {
        proxy::http(st, req, up).await
    }
}

/// `/__desktop/enter?t=…`: the window's first address. Hands it the session cookie, then Studio.
fn enter(st: &Shared, req: &Request<Body>) -> Response {
    let given = req.uri().query().and_then(|q| q.split('&').find_map(|kv| kv.strip_prefix("t=")));
    if given != Some(st.token.as_str()) {
        return error(StatusCode::FORBIDDEN, "desktop_session", "Open Studio from its own window.");
    }
    let mut res = Response::new(Body::empty());
    *res.status_mut() = StatusCode::FOUND;
    let h = res.headers_mut();
    h.insert(header::LOCATION, HeaderValue::from_static("/"));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    if let Ok(v) = HeaderValue::from_str(&format!("{TOKEN_COOKIE}={}; Path=/; HttpOnly; SameSite=Strict", st.token)) {
        h.insert(header::SET_COOKIE, v);
    }
    res
}

fn host_ok(st: &Shared, headers: &HeaderMap) -> bool {
    let host = headers.get(header::HOST).and_then(|v| v.to_str().ok()).unwrap_or("");
    let port = st.port();
    host == format!("127.0.0.1:{port}") || host == format!("localhost:{port}")
}

fn origin_ok(st: &Shared, headers: &HeaderMap) -> bool {
    match headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) {
        None => !matches!(headers.get("sec-fetch-site").and_then(|v| v.to_str().ok()), Some("cross-site") | Some("same-site")),
        Some(o) => {
            let port = st.port();
            o == format!("http://127.0.0.1:{port}") || o == format!("http://localhost:{port}")
        }
    }
}

fn has_session(st: &Shared, headers: &HeaderMap) -> bool {
    cookie(headers, TOKEN_COOKIE).is_some_and(|v| constant_eq(v.as_bytes(), st.token.as_bytes()))
}

fn is_websocket(headers: &HeaderMap) -> bool {
    headers.get(header::UPGRADE).and_then(|v| v.to_str().ok()).is_some_and(|v| v.eq_ignore_ascii_case("websocket"))
}

pub fn cookie(headers: &HeaderMap, name: &str) -> Option<String> {
    headers.get_all(header::COOKIE).iter().filter_map(|v| v.to_str().ok()).flat_map(|v| v.split(';')).find_map(|pair| {
        let (k, v) = pair.trim().split_once('=')?;
        (k == name).then(|| v.to_string())
    })
}

pub(crate) fn constant_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

pub fn json_response(status: StatusCode, body: serde_json::Value) -> Response {
    let mut res = (status, axum::Json(body)).into_response();
    res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    res
}

pub fn error(status: StatusCode, code: &str, message: &str) -> Response {
    json_response(status, json!({ "error": { "code": code, "message": message } }))
}

/// Rejects path-traversal segments (`..`, `%2e%2e`, `.%2e`, `%2e.`, backslashes, NUL) across delivery proxies.
fn has_traversal(path: &str) -> bool {
    if path.contains('\\') || path.contains('\0') {
        return true;
    }
    let decoded = percent_decode_path(path);
    for candidate in [path, decoded.as_str()] {
        if candidate.split('/').any(|s| s == "..") {
            return true;
        }
    }
    false
}

fn percent_decode_path(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let h1 = (bytes[i + 1] as char).to_digit(16);
            let h2 = (bytes[i + 2] as char).to_digit(16);
            if let (Some(a), Some(b)) = (h1, h2) {
                out.push(((a << 4) | b) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_core_that_keeps_crashing_is_not_restarted_forever() {
        let t0 = std::time::Instant::now();
        let mut recent = Vec::new();
        assert!((0..3).all(|_| may_restart(&mut recent, t0)));
        assert!(!may_restart(&mut recent, t0));
        assert!(may_restart(&mut recent, t0 + std::time::Duration::from_secs(301)));
    }

    #[test]
    fn delivery_proxy_blocks_all_dotdot_variants() {
        assert!(has_traversal("/delivery/v1/../admin-api/v1/sites"));
        assert!(has_traversal("/delivery/v1/%2e%2e/admin-api/v1/sites"));
        assert!(has_traversal("/delivery/v1/.%2e/admin-api/v1/sites"));
        assert!(has_traversal("/delivery/v1/%2e./admin-api/v1/sites"));
        assert!(has_traversal("/delivery/v1/%2E./admin-api/v1/sites"));
        assert!(has_traversal("/delivery/v1\\..\\admin-api"));
        assert!(!has_traversal("/delivery/v1/pages/home"));
        assert!(!has_traversal("/delivery/v1/entries/my..slug"));
    }
}
