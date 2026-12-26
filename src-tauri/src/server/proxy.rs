//! Passing Studio's requests on to Core or to OvertCMS Cloud, the way nginx does on the web.
//!
//! Requests arrive from Studio's own origin (checked in `mod.rs`); upstream they are presented
//! from the upstream's own origin (Core) or Studio's web origin (Cloud), which is what each one's
//! same-origin and CSRF checks expect. Cookies are kept apart per connection: a cookie a server
//! sets is stored by the window under the connection's prefix, without `Domain` or `Secure` (the
//! window is on plain http://127.0.0.1), and only that connection's cookies go back to it.

use crate::settings::{Connection, ConnectionKind, CLOUD_APP_URL};
use crate::state::Shared;
use axum::body::Body;
use axum::extract::ws::{CloseFrame as AxClose, Message as AxMsg, WebSocket, WebSocketUpgrade};
use axum::http::request::Parts;
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Method, Request, StatusCode};
use axum::response::{IntoResponse, Response};
use futures_util::{SinkExt, StreamExt};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::CloseFrame as TgClose;
use tokio_tungstenite::tungstenite::Message as TgMsg;

pub struct Upstream {
    /// Scheme, host and any base path, without a trailing slash.
    base: String,
    /// The upstream's origin (scheme://host[:port]), for rewriting its redirects.
    origin: String,
    /// The part of Studio's path that names this upstream (`/cloud-api`), removed before passing on.
    strip: &'static str,
    /// The Origin the upstream is shown.
    present_origin: String,
    scope: String,
    /// True when proxying to the app's own bundled local OvertCMS Core (auto-injects local session cookie).
    builtin_core: bool,
}

impl Upstream {
    pub fn core(c: &Connection) -> Option<Self> {
        if c.kind != ConnectionKind::Core {
            return None;
        }
        let base = c.core_url.as_deref()?.trim().trim_end_matches('/').to_string();
        let origin = origin_of(&base)?;
        Some(Self { present_origin: origin.clone(), origin, base, strip: "", scope: c.cookie_scope(), builtin_core: c.builtin })
    }

    pub fn cloud(c: &Connection) -> Option<Self> {
        if c.kind != ConnectionKind::Cloud {
            return None;
        }
        let base = c.cloud_api();
        let origin = origin_of(&base)?;
        let present_origin = origin_of(&c.cloud_app()).unwrap_or_else(|| CLOUD_APP_URL.to_string());
        Some(Self { origin, base, strip: "/cloud-api", present_origin, scope: c.cookie_scope(), builtin_core: false })
    }

    fn target(&self, path_and_query: &str) -> String {
        let rest = path_and_query.strip_prefix(self.strip).unwrap_or(path_and_query);
        let rest = if rest.is_empty() || rest.starts_with('?') { format!("/{rest}") } else { rest.to_string() };
        format!("{}{}", self.base, rest)
    }
}

fn origin_of(base: &str) -> Option<String> {
    let u = url::Url::parse(base).ok()?;
    if !matches!(u.scheme(), "http" | "https") {
        return None;
    }
    Some(u.origin().ascii_serialization())
}

const HOP: &[&str] = &[
    "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer",
    "transfer-encoding", "upgrade", "host", "content-length", "cookie", "origin", "referer", "forwarded",
    "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip",
];

/// The cookies of this connection, under their own names again.
fn upstream_cookies(headers: &HeaderMap, scope: &str) -> Option<String> {
    let pairs: Vec<String> = headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .filter_map(|p| p.trim().strip_prefix(scope).map(str::to_string))
        .collect();
    (!pairs.is_empty()).then(|| pairs.join("; "))
}

const CLOUD_LOGOUT: &str = "/cloud-api/v1/auth/logout";

/// Forgets this connection's cookies in the window. Signing out must work when Cloud cannot be
/// reached too, and Studio's page cannot delete them itself (HttpOnly). A cookie sent to this path
/// has one of its parents as its own path, so one expiry for each reaches it.
fn expire_cookies(headers: &HeaderMap, scope: &str, path: &str) -> Vec<String> {
    let mut paths = vec!["/".to_string()];
    for (i, _) in path.match_indices('/').skip(1) {
        paths.push(path[..i].to_string());
        paths.push(path[..=i].to_string());
    }
    paths.push(path.to_string());
    let cookies = upstream_cookies(headers, scope).unwrap_or_default();
    let names: Vec<&str> = cookies.split("; ").filter_map(|p| p.split('=').next()).filter(|n| !n.is_empty()).collect();
    names.iter().flat_map(|n| paths.iter().map(move |p| format!("{scope}{n}=; Path={p}; Max-Age=0; HttpOnly; SameSite=Lax"))).collect()
}

fn forget_session(sent: &HeaderMap, scope: &str, answer: &mut HeaderMap) {
    for c in expire_cookies(sent, scope, CLOUD_LOGOUT) {
        if let Ok(v) = HeaderValue::from_str(&c) {
            answer.append(header::SET_COOKIE, v);
        }
    }
}

/// A request that brings its own key (an agent key's prompt) is answered as that key: the person's
/// session is never added to it.
fn uses_session(headers: &HeaderMap) -> bool {
    !headers.contains_key(header::AUTHORIZATION)
}

/// A cookie the upstream sets, as the window keeps it: under the connection's prefix, without
/// `Domain` or `Secure`, and (for Cloud) on the path Studio uses for it.
fn rewrite_set_cookie(v: &str, scope: &str, path_prefix: &str) -> String {
    let mut parts = v.split(';');
    let first = parts.next().unwrap_or("").trim();
    let (name, value) = first.split_once('=').unwrap_or((first, ""));
    let mut out = format!("{scope}{}={}", name.trim(), value);
    for a in parts {
        let a = a.trim();
        let lower = a.to_ascii_lowercase();
        if a.is_empty() || lower.starts_with("domain=") || lower == "secure" || lower == "partitioned" {
            continue;
        }
        if lower.starts_with("samesite=none") {
            out.push_str("; SameSite=Lax");
        } else if let Some(p) = a.get(5..).filter(|_| lower.starts_with("path=")) {
            let p = if p.starts_with('/') { p } else { "/" };
            out.push_str(&format!("; Path={path_prefix}{p}"));
        } else {
            out.push_str("; ");
            out.push_str(a);
        }
    }
    out
}

pub async fn http(st: &Shared, req: Request<Body>, up: Upstream) -> Response {
    let pq = req.uri().path_and_query().map(|p| p.as_str().to_string()).unwrap_or_else(|| "/".into());
    let target = up.target(&pq);
    let (parts, body) = req.into_parts();
    let method = reqwest::Method::from_bytes(parts.method.as_str().as_bytes()).unwrap_or(reqwest::Method::GET);

    let mut out = reqwest::header::HeaderMap::new();
    for (k, v) in parts.headers.iter() {
        if HOP.contains(&k.as_str()) || k.as_str().starts_with("sec-websocket") {
            continue;
        }
        if let (Ok(name), Ok(val)) = (reqwest::header::HeaderName::from_bytes(k.as_str().as_bytes()), reqwest::header::HeaderValue::from_bytes(v.as_bytes())) {
            out.append(name, val);
        }
    }
    let mut used_builtin_cookie: Option<String> = None;
    let sign_in = uses_session(&parts.headers);
    if up.builtin_core && sign_in {
        let cookie = st.local_core.ensure_fresh_auth(&st.http).await;
        if let Some(c) = cookie {
            if let Ok(v) = reqwest::header::HeaderValue::from_str(&c) {
                out.insert(reqwest::header::COOKIE, v);
                used_builtin_cookie = Some(c);
            }
        }
    } else if let Some(c) = upstream_cookies(&parts.headers, &up.scope).filter(|_| sign_in) {
        if let Ok(v) = reqwest::header::HeaderValue::from_str(&c) {
            out.insert(reqwest::header::COOKIE, v);
        }
    }
    if parts.headers.contains_key(header::ORIGIN) {
        if let Ok(v) = reqwest::header::HeaderValue::from_str(&up.present_origin) {
            out.insert(reqwest::header::ORIGIN, v);
        }
    }
    if parts.headers.contains_key(header::REFERER) {
        if let Ok(v) = reqwest::header::HeaderValue::from_str(&format!("{}/", up.present_origin)) {
            out.insert(reqwest::header::REFERER, v);
        }
    }

    let no_body = matches!(parts.method, Method::GET | Method::HEAD | Method::OPTIONS | Method::DELETE)
        && !parts.headers.contains_key(header::CONTENT_LENGTH)
        && !parts.headers.contains_key(header::TRANSFER_ENCODING);
    const MAX_RETRY_BUFFER: usize = 4 * 1024 * 1024;
    let content_len = parts
        .headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<usize>().ok());
    let should_buffer = up.builtin_core && !no_body && content_len.is_none_or(|n| n <= MAX_RETRY_BUFFER);

    let (buffered_body, stream_body): (Option<axum::body::Bytes>, Option<Body>) = if should_buffer {
        match axum::body::to_bytes(body, MAX_RETRY_BUFFER).await {
            Ok(b) => (Some(b), None),
            Err(_) => return super::error(StatusCode::PAYLOAD_TOO_LARGE, "too_large", "Request body is too large."),
        }
    } else if no_body {
        (None, None)
    } else {
        (None, Some(body))
    };

    let build_req = |headers: reqwest::header::HeaderMap, body_bytes: Option<axum::body::Bytes>, stream_b: Option<Body>| {
        let mut rb = st.http.request(method.clone(), &target).headers(headers);
        if let Some(bytes) = body_bytes {
            rb = rb.header(reqwest::header::CONTENT_LENGTH, bytes.len()).body(bytes);
        } else if let Some(b) = stream_b {
            if let Some(len) = parts.headers.get(header::CONTENT_LENGTH) {
                if let Ok(v) = reqwest::header::HeaderValue::from_bytes(len.as_bytes()) {
                    rb = rb.header(reqwest::header::CONTENT_LENGTH, v);
                }
            }
            rb = rb.body(reqwest::Body::wrap_stream(b.into_data_stream()));
        }
        rb
    };

    let can_retry = up.builtin_core && sign_in && (no_body || buffered_body.is_some());
    let signing_out = parts.uri.path() == CLOUD_LOGOUT;
    let first_rb = build_req(out.clone(), buffered_body.clone(), stream_body);

    let mut res = match first_rb.send().await {
        Ok(r) => r,
        Err(_) => {
            let msg = if up.strip.is_empty() {
                "Local site service is not responding."
            } else {
                "Can't reach OvertCMS Cloud right now."
            };
            let mut resp = super::error(StatusCode::BAD_GATEWAY, "upstream_unreachable", msg);
            if signing_out {
                forget_session(&parts.headers, &up.scope, resp.headers_mut());
            }
            return resp;
        }
    };

    // Transparently re-authenticate local Core on 401 and replay once so local Admin & Studio
    // never bounce to a login wall after Core's 15-minute access cookie expires.
    if can_retry && res.status() == reqwest::StatusCode::UNAUTHORIZED {
        if let Some(fresh_cookie) = st.local_core.refresh_auth_if_stale(&st.http, used_builtin_cookie.as_deref()).await {
            let mut retry_headers = out;
            if let Ok(v) = reqwest::header::HeaderValue::from_str(&fresh_cookie) {
                retry_headers.insert(reqwest::header::COOKIE, v);
            }
            if let Ok(retry_res) = build_req(retry_headers, buffered_body, None).send().await {
                res = retry_res;
            }
        }
    }

    if up.builtin_core {
        st.local_core.merge_set_cookies(res.headers());
    }

    let mut resp = Response::new(Body::empty());
    *resp.status_mut() = StatusCode::from_u16(res.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let h = resp.headers_mut();
    for (k, v) in res.headers().iter() {
        let name = k.as_str();
        if matches!(name, "connection" | "keep-alive" | "transfer-encoding" | "te" | "trailer" | "upgrade" | "proxy-authenticate" | "proxy-connection") {
            continue;
        }
        if up.builtin_core && name == "set-cookie" {
            // Session cookies for the bundled local Core are owned by `st.local_core` above.
            continue;
        }
        let Ok(hn) = HeaderName::from_bytes(name.as_bytes()) else { continue };
        let value = if name == "set-cookie" {
            let raw = String::from_utf8_lossy(v.as_bytes()).to_string();
            HeaderValue::from_str(&rewrite_set_cookie(&raw, &up.scope, up.strip)).ok()
        } else if name == "location" {
            let raw = String::from_utf8_lossy(v.as_bytes()).to_string();
            let local = raw.strip_prefix(&up.origin).map(|rest| format!("{}{}", up.strip, if rest.is_empty() { "/" } else { rest }));
            HeaderValue::from_str(&local.unwrap_or(raw)).ok()
        } else {
            HeaderValue::from_bytes(v.as_bytes()).ok()
        };
        if let Some(val) = value {
            h.append(hn, val);
        }
    }
    if signing_out {
        forget_session(&parts.headers, &up.scope, h);
    }
    *resp.body_mut() = Body::from_stream(res.bytes_stream());
    resp
}

/// Site-scoped loopback Delivery API proxy for multi-site local Astro dev & builds.
pub async fn delivery_for_site(st: &Shared, req: Request<Body>, up: Upstream, site_slug: &str, target_path: &str) -> Response {
    delivery_for_site_inner(st, req, up, site_slug, target_path, false).await
}

/// Site-scoped loopback Draft Preview Delivery proxy for local Canvas dev & preview builds.
/// Injects Studio's read-only loopback draft-preview key + `X-OvertCMS-Preview: draft` on GET/HEAD
/// so draft entries and singletons appear immediately in the Canvas without publishing.
pub async fn delivery_draft_for_site(st: &Shared, req: Request<Body>, up: Upstream, site_slug: &str, target_path: &str) -> Response {
    delivery_for_site_inner(st, req, up, site_slug, target_path, true).await
}

async fn delivery_for_site_inner(st: &Shared, req: Request<Body>, up: Upstream, site_slug: &str, target_path: &str, inject_draft: bool) -> Response {
    let qs = req.uri().query().map(|q| format!("?{q}")).unwrap_or_default();
    let target = format!("{}{}{}", up.base, target_path, qs);
    let (parts, body) = req.into_parts();
    let method = reqwest::Method::from_bytes(parts.method.as_str().as_bytes()).unwrap_or(reqwest::Method::GET);
    let attach_draft = inject_draft && matches!(parts.method, Method::GET | Method::HEAD);
    let mut rb = st.http.request(method, &target).header("X-OvertCMS-Site", site_slug);
    for name in [
        "accept",
        "content-type",
        "if-none-match",
        "if-modified-since",
        "range",
        "authorization",
        "idempotency-key",
        "origin",
        "referer",
        "user-agent",
        "x-overtcms-visitor-ip",
        "access-control-request-method",
        "access-control-request-headers",
    ] {
        if attach_draft && (name == "authorization" || name == "if-none-match" || name == "if-modified-since") {
            continue;
        }
        if let Some(v) = parts.headers.get(name) {
            if let (Ok(hn), Ok(hv)) = (reqwest::header::HeaderName::from_bytes(name.as_bytes()), reqwest::header::HeaderValue::from_bytes(v.as_bytes())) {
                rb = rb.header(hn, hv);
            }
        }
    }
    if attach_draft {
        let Some(key) = st.local_core.ensure_draft_preview_api_key(&st.http, site_slug).await else {
            return super::error(
                StatusCode::BAD_GATEWAY,
                "draft_preview_unavailable",
                "Could not obtain a local Core draft preview key. Drafts cannot be previewed until local Core is ready.",
            );
        };
        rb = rb
            .header("Authorization", format!("Bearer {key}"))
            .header("X-OvertCMS-Preview", "draft");
    }
    let has_body = !matches!(parts.method, Method::GET | Method::HEAD | Method::OPTIONS)
        || parts.headers.contains_key(header::CONTENT_LENGTH)
        || parts.headers.contains_key(header::TRANSFER_ENCODING);
    if has_body {
        const MAX_DELIVERY_BODY: usize = 256 * 1024;
        match axum::body::to_bytes(body, MAX_DELIVERY_BODY).await {
            Ok(bytes) => {
                if !bytes.is_empty() {
                    rb = rb.body(bytes);
                }
            }
            Err(_) => {
                return super::error(StatusCode::PAYLOAD_TOO_LARGE, "payload_too_large", "Request body exceeds maximum allowed size.");
            }
        }
    }
    let res = match rb.send().await {
        Ok(r) => r,
        Err(e) => return super::error(StatusCode::BAD_GATEWAY, "upstream_unreachable", &format!("Local Core delivery error: {e}")),
    };
    // Verify Core actually honored authenticated draft preview on content reads rather than
    // silently falling back to published-only data.
    if attach_draft && res.status().is_success() && is_draft_preview_content_path(target_path) {
        let echoed = res
            .headers()
            .get("x-overtcms-preview")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.eq_ignore_ascii_case("draft"));
        if !echoed {
            return super::error(
                StatusCode::BAD_GATEWAY,
                "draft_preview_unsupported",
                "Local OvertCMS Core ignored X-OvertCMS-Preview: draft (requires Core v0.4.1 or newer).",
            );
        }
    }
    let mut resp = Response::new(Body::empty());
    *resp.status_mut() = StatusCode::from_u16(res.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let h = resp.headers_mut();
    for (k, v) in res.headers().iter() {
        let name = k.as_str();
        if matches!(name, "connection" | "keep-alive" | "transfer-encoding" | "te" | "trailer" | "upgrade") {
            continue;
        }
        if let (Ok(hn), Ok(hv)) = (HeaderName::from_bytes(name.as_bytes()), HeaderValue::from_bytes(v.as_bytes())) {
            h.append(hn, hv);
        }
    }
    *resp.body_mut() = Body::from_stream(res.bytes_stream());
    resp
}

fn is_draft_preview_content_path(path: &str) -> bool {
    path.starts_with("/delivery/v1/content")
        || path.starts_with("/delivery/v1/entries")
        || path.starts_with("/delivery/v1/singletons")
        || path.starts_with("/delivery/v1/collections")
        || path.starts_with("/delivery/v1/pages")
}

/// A WebSocket (Core's live presence, Cloud's): opened upstream first, so the window is answered
/// with the subprotocol the upstream chose, then relayed both ways.
pub async fn websocket(st: &Shared, ws: WebSocketUpgrade, parts: Parts, up: Upstream) -> Response {
    let pq = parts.uri.path_and_query().map(|p| p.as_str().to_string()).unwrap_or_else(|| "/".into());
    let target = up.target(&pq).replacen("http://", "ws://", 1).replacen("https://", "wss://", 1);
    let build_ws_req = |cookie_override: Option<&str>| {
        let mut request = target.clone().into_client_request().ok()?;
        let h = request.headers_mut();
        if let Ok(v) = HeaderValue::from_str(&up.present_origin) {
            h.insert(header::ORIGIN, v);
        }
        if let Some(c) = cookie_override.and_then(|c| HeaderValue::from_str(c).ok()) {
            h.insert(header::COOKIE, c);
        } else if !up.builtin_core {
            if let Some(c) = upstream_cookies(&parts.headers, &up.scope).and_then(|c| HeaderValue::from_str(&c).ok()) {
                h.insert(header::COOKIE, c);
            }
        }
        if let Some(p) = parts.headers.get(header::SEC_WEBSOCKET_PROTOCOL) {
            h.insert(header::SEC_WEBSOCKET_PROTOCOL, p.clone());
        }
        if let Some(a) = parts.headers.get(header::AUTHORIZATION) {
            h.insert(header::AUTHORIZATION, a.clone());
        }
        Some(request)
    };

    let used_cookie = if up.builtin_core {
        st.local_core.ensure_fresh_auth(&st.http).await
    } else {
        None
    };
    let Some(request) = build_ws_req(used_cookie.as_deref()) else {
        return super::error(StatusCode::BAD_REQUEST, "bad_websocket", "Invalid WebSocket address.");
    };
    let (upstream, response) = match tokio_tungstenite::connect_async(request).await {
        Ok(x) => x,
        Err(tokio_tungstenite::tungstenite::Error::Http(resp)) if up.builtin_core && resp.status() == StatusCode::UNAUTHORIZED => {
            let fresh = st.local_core.refresh_auth_if_stale(&st.http, used_cookie.as_deref()).await;
            let Some(retry_req) = build_ws_req(fresh.as_deref()) else {
                return super::error(StatusCode::BAD_REQUEST, "bad_websocket", "Invalid WebSocket address.");
            };
            match tokio_tungstenite::connect_async(retry_req).await {
                Ok(x) => x,
                Err(e) => return super::error(StatusCode::BAD_GATEWAY, "upstream_unreachable", &format!("Could not open the live connection: {e}")),
            }
        }
        Err(e) => return super::error(StatusCode::BAD_GATEWAY, "upstream_unreachable", &format!("Could not open the live connection: {e}")),
    };
    let chosen = response.headers().get(header::SEC_WEBSOCKET_PROTOCOL).and_then(|v| v.to_str().ok()).map(str::to_string);
    let ws = match chosen {
        Some(p) => ws.protocols([p]),
        None => ws,
    };
    ws.on_upgrade(move |client| relay(client, upstream)).into_response()
}

async fn relay(client: WebSocket, upstream: tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>) {
    let (mut c_tx, mut c_rx) = client.split();
    let (mut u_tx, mut u_rx) = upstream.split();
    let to_upstream = async {
        while let Some(Ok(m)) = c_rx.next().await {
            let out = match m {
                AxMsg::Text(t) => TgMsg::text(t.as_str()),
                AxMsg::Binary(b) => TgMsg::binary(b),
                AxMsg::Ping(b) => TgMsg::Ping(b),
                AxMsg::Pong(b) => TgMsg::Pong(b),
                AxMsg::Close(f) => {
                    let _ = u_tx.send(TgMsg::Close(f.map(|f| TgClose { code: CloseCode::from(f.code), reason: f.reason.as_str().to_string().into() }))).await;
                    break;
                }
            };
            if u_tx.send(out).await.is_err() {
                break;
            }
        }
    };
    let to_client = async {
        while let Some(Ok(m)) = u_rx.next().await {
            let out = match m {
                TgMsg::Text(t) => AxMsg::Text(t.as_str().to_string().into()),
                TgMsg::Binary(b) => AxMsg::Binary(b),
                TgMsg::Ping(b) => AxMsg::Ping(b),
                TgMsg::Pong(b) => AxMsg::Pong(b),
                TgMsg::Close(f) => {
                    let _ = c_tx.send(AxMsg::Close(f.map(|f| AxClose { code: u16::from(f.code), reason: f.reason.as_str().to_string().into() }))).await;
                    break;
                }
                TgMsg::Frame(_) => continue,
            };
            if c_tx.send(out).await.is_err() {
                break;
            }
        }
    };
    tokio::select! {
        _ = to_upstream => {},
        _ = to_client => {},
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signing_out_forgets_only_this_connections_cookies_on_every_path_they_can_have() {
        let mut h = HeaderMap::new();
        h.insert(header::COOKIE, HeaderValue::from_static("ovd_c1__refresh=secret; ovd_local__session=keep; other=1"));
        let mut out = HeaderMap::new();
        forget_session(&h, "ovd_c1__", &mut out);
        let set: Vec<&str> = out.get_all(header::SET_COOKIE).iter().filter_map(|v| v.to_str().ok()).collect();
        assert!(set.iter().all(|c| c.starts_with("ovd_c1__refresh=;") && c.contains("Max-Age=0") && !c.contains("secret")), "{set:?}");
        for path in ["/", "/cloud-api", "/cloud-api/", "/cloud-api/v1/auth", CLOUD_LOGOUT] {
            assert!(set.iter().any(|c| c.contains(&format!("; Path={path};"))), "{path}");
        }
    }

    #[test]
    fn a_request_with_its_own_key_never_gets_the_persons_session() {
        let mut h = HeaderMap::new();
        assert!(uses_session(&h));
        h.insert(header::AUTHORIZATION, HeaderValue::from_static("Bearer ocms_test"));
        assert!(!uses_session(&h));
    }
}
