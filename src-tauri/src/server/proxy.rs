//! Passing Studio's requests on to Core or to OvertCMS Cloud, the way nginx does on the web.
//!
//! Requests arrive from Studio's own origin (checked in `mod.rs`); upstream they are presented
//! from the upstream's own origin (Core) or Studio's web origin (Cloud), which is what each one's
//! same-origin and CSRF checks expect. Cookies are kept apart per connection: a cookie a server
//! sets is stored by the window under the connection's prefix, without `Domain` or `Secure` (the
//! window is on plain http://127.0.0.1), and only that connection's cookies go back to it.

use crate::settings::{Connection, ConnectionKind, CLOUD_STUDIO_ORIGIN};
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
        Some(Self { origin, base, strip: "/cloud-api", present_origin: CLOUD_STUDIO_ORIGIN.to_string(), scope: c.cookie_scope(), builtin_core: false })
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
    if up.builtin_core {
        let cookie = match st.local_core.cookie_header() {
            Some(c) => Some(c),
            None => st.local_core.refresh_auth(&st.http).await,
        };
        if let Some(c) = cookie {
            if let Ok(v) = reqwest::header::HeaderValue::from_str(&c) {
                out.insert(reqwest::header::COOKIE, v);
            }
        }
    } else if let Some(c) = upstream_cookies(&parts.headers, &up.scope) {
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
    let mut rb = st.http.request(method, &target).headers(out);
    if !no_body {
        if let Some(len) = parts.headers.get(header::CONTENT_LENGTH) {
            if let Ok(v) = reqwest::header::HeaderValue::from_bytes(len.as_bytes()) {
                rb = rb.header(reqwest::header::CONTENT_LENGTH, v);
            }
        }
        rb = rb.body(reqwest::Body::wrap_stream(body.into_data_stream()));
    }

    let res = match rb.send().await {
        Ok(r) => r,
        Err(e) => {
            let what = if up.strip.is_empty() { "Core" } else { "OvertCMS Cloud" };
            let msg = if e.is_connect() { format!("{what} is not reachable at {}.", up.origin) } else { format!("{what} did not answer: {e}") };
            return super::error(StatusCode::BAD_GATEWAY, "upstream_unreachable", &msg);
        }
    };

    let mut resp = Response::new(Body::empty());
    *resp.status_mut() = StatusCode::from_u16(res.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let h = resp.headers_mut();
    for (k, v) in res.headers().iter() {
        let name = k.as_str();
        if matches!(name, "connection" | "keep-alive" | "transfer-encoding" | "te" | "trailer" | "upgrade" | "proxy-authenticate" | "proxy-connection") {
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
    *resp.body_mut() = Body::from_stream(res.bytes_stream());
    resp
}

/// Site-scoped loopback Delivery API proxy for multi-site local Astro dev & builds.
pub async fn delivery_for_site(st: &Shared, req: Request<Body>, up: Upstream, site_slug: &str, target_path: &str) -> Response {
    let qs = req.uri().query().map(|q| format!("?{q}")).unwrap_or_default();
    let target = format!("{}{}{}", up.base, target_path, qs);
    let method = reqwest::Method::from_bytes(req.method().as_str().as_bytes()).unwrap_or(reqwest::Method::GET);
    let mut rb = st.http.request(method, &target).header("X-OvertCMS-Site", site_slug);
    for name in ["accept", "if-none-match", "if-modified-since", "range", "authorization"] {
        if let Some(v) = req.headers().get(name) {
            if let (Ok(hn), Ok(hv)) = (reqwest::header::HeaderName::from_bytes(name.as_bytes()), reqwest::header::HeaderValue::from_bytes(v.as_bytes())) {
                rb = rb.header(hn, hv);
            }
        }
    }
    let res = match rb.send().await {
        Ok(r) => r,
        Err(e) => return super::error(StatusCode::BAD_GATEWAY, "upstream_unreachable", &format!("Local Core delivery error: {e}")),
    };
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

/// A WebSocket (Core's live presence, Cloud's): opened upstream first, so the window is answered
/// with the subprotocol the upstream chose, then relayed both ways.
pub async fn websocket(st: &Shared, ws: WebSocketUpgrade, parts: Parts, up: Upstream) -> Response {
    let pq = parts.uri.path_and_query().map(|p| p.as_str().to_string()).unwrap_or_else(|| "/".into());
    let target = up.target(&pq).replacen("http://", "ws://", 1).replacen("https://", "wss://", 1);
    let mut request = match target.clone().into_client_request() {
        Ok(r) => r,
        Err(_) => return super::error(StatusCode::BAD_REQUEST, "bad_websocket", "Invalid WebSocket address."),
    };
    let h = request.headers_mut();
    if let Ok(v) = HeaderValue::from_str(&up.present_origin) {
        h.insert(header::ORIGIN, v);
    }
    if up.builtin_core {
        if let Some(c) = st.local_core.cookie_header().and_then(|c| HeaderValue::from_str(&c).ok()) {
            h.insert(header::COOKIE, c);
        }
    } else if let Some(c) = upstream_cookies(&parts.headers, &up.scope).and_then(|c| HeaderValue::from_str(&c).ok()) {
        h.insert(header::COOKIE, c);
    }
    if let Some(p) = parts.headers.get(header::SEC_WEBSOCKET_PROTOCOL) {
        h.insert(header::SEC_WEBSOCKET_PROTOCOL, p.clone());
    }
    if let Some(a) = parts.headers.get(header::AUTHORIZATION) {
        h.insert(header::AUTHORIZATION, a.clone());
    }
    let (upstream, response) = match tokio_tungstenite::connect_async(request).await {
        Ok(x) => x,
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
