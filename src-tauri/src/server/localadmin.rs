//! Local OvertCMS Admin UI server on 127.0.0.1 for the bundled local Core engine.
//!
//! Serves the embedded OvertCMS Default Admin SPA (`admin-dist/`) on its own loopback port,
//! gated by a per-launch HttpOnly cookie (`ovd_local_admin`), and proxies all OvertCMS Core
//! API planes (including WebSockets) directly to the bundled local Core with automatic owner
//! session authentication. That way `+ → Admin` in Studio opens straight into the active site
//! with zero setup, zero login wall, and zero access to Studio's `/desktop-api` surface.

use super::{constant_eq, cookie, error, proxy};
use crate::state::Shared;
use axum::body::Body;
use axum::extract::{FromRequestParts, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, Request, StatusCode};
use axum::response::{IntoResponse, Response};
use rust_embed::RustEmbed;

pub const FIRST_ADMIN_PORT: u16 = 47824;
const ADMIN_COOKIE: &str = "ovd_local_admin";

const API_PREFIXES: &[&str] = &["/admin-api", "/agent", "/delivery", "/mcp", "/oauth", "/.well-known"];
const API_EXACT: &[&str] = &["/llms.txt", "/llms-full.txt", "/robots.txt", "/sitemap.xml", "/rss.xml", "/healthz", "/readyz"];

#[derive(RustEmbed)]
#[folder = "admin-dist"]
struct AdminUi;

/// True when this build embeds the default OvertCMS Admin UI assets.
pub fn available() -> bool {
    AdminUi::get("index.html").is_some()
}

/// One-click authenticated entry URL for the bundled local Admin UI, scoped to `site`.
pub fn entry_url(st: &Shared, site: Option<&str>) -> Option<String> {
    if !available() {
        return None;
    }
    let port = st.admin_port();
    if port == 0 {
        return None;
    }
    let mut u = url::Url::parse(&format!("http://127.0.0.1:{port}/__admin/enter")).ok()?;
    {
        let mut q = u.query_pairs_mut();
        q.append_pair("t", &st.admin_token);
        if let Some(slug) = site.map(str::trim).filter(|s| !s.is_empty() && *s != "default") {
            q.append_pair("site", slug);
        }
    }
    Some(u.to_string())
}

pub async fn serve(State(st): State<Shared>, req: Request<Body>) -> Response {
    only_framed_by_itself(answer(st, req).await)
}

/// No other page may show the signed-in Admin inside itself. Beside whatever policy the answer already has:
/// a browser holds a page to every one it is sent.
fn only_framed_by_itself(mut res: Response) -> Response {
    let h = res.headers_mut();
    h.entry(header::X_FRAME_OPTIONS).or_insert(HeaderValue::from_static("SAMEORIGIN"));
    h.append(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static("frame-ancestors 'self'"));
    res
}

async fn answer(st: Shared, req: Request<Body>) -> Response {
    if !host_ok(&st, req.headers()) {
        return error(StatusCode::MISDIRECTED_REQUEST, "wrong_host", "This server only answers to OvertCMS local Admin.");
    }
    let path = req.uri().path().to_string();
    if path == "/__admin/enter" {
        let query = req.uri().query().map(str::to_string);
        return enter(&st, query.as_deref()).await;
    }
    if !has_session(&st, req.headers()) {
        return error(StatusCode::UNAUTHORIZED, "admin_session", "Open the local Admin from OvertCMS Studio.");
    }

    let is_api = API_EXACT.contains(&path.as_str())
        || API_PREFIXES.iter().any(|p| path == *p || path.starts_with(&format!("{p}/")));
    if is_api {
        let upgrade = is_websocket(req.headers());
        if (upgrade || !matches!(*req.method(), Method::GET | Method::HEAD | Method::OPTIONS)) && !origin_ok(&st, req.headers()) {
            return error(StatusCode::FORBIDDEN, "origin_not_allowed", "Requests must come from local Admin.");
        }
        let conn = st.snapshot().connections.into_iter().find(|c| c.builtin);
        let Some(up) = conn.as_ref().and_then(proxy::Upstream::core) else {
            return error(StatusCode::SERVICE_UNAVAILABLE, "no_local_core", "Local OvertCMS Core is not running.");
        };
        return if upgrade {
            let (mut parts, _body) = req.into_parts();
            match axum::extract::ws::WebSocketUpgrade::from_request_parts(&mut parts, &()).await {
                Ok(ws) => proxy::websocket(&st, ws, parts, up).await,
                Err(e) => e.into_response(),
            }
        } else {
            proxy::http(&st, req, up).await
        };
    }

    // Local Admin is always pre-authenticated via LocalCore: never let a stale or cached
    // navigation to /login, /setup, or password recovery trap the user on an auth wall.
    if matches!(*req.method(), Method::GET | Method::HEAD)
        && matches!(
            path.trim_end_matches('/'),
            "/login" | "/setup" | "/signin" | "/forgot-password" | "/reset-password"
        )
    {
        st.local_core.ensure_fresh_auth(&st.http).await;
        let mut res = Response::new(Body::empty());
        *res.status_mut() = StatusCode::FOUND;
        res.headers_mut().insert(header::LOCATION, HeaderValue::from_static("/"));
        res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        return res;
    }

    serve_asset(&path, req.method())
}

async fn enter(st: &Shared, query: Option<&str>) -> Response {
    let mut given_token: Option<String> = None;
    let mut site: Option<String> = None;
    if let Some(q) = query {
        for (k, v) in url::form_urlencoded::parse(q.as_bytes()) {
            if k == "t" {
                given_token = Some(v.into_owned());
            } else if k == "site" {
                let s = v.trim();
                if !s.is_empty() && s.len() <= 80 && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
                    site = Some(s.to_string());
                }
            }
        }
    }
    let ok = given_token
        .as_deref()
        .is_some_and(|g| g.len() == st.admin_token.len() && constant_eq(g.as_bytes(), st.admin_token.as_bytes()));
    if !ok {
        return error(StatusCode::FORBIDDEN, "admin_session", "Open the local Admin from OvertCMS Studio.");
    }
    // Guarantee the bundled local Core session cookie is fresh before the Admin SPA boots.
    let _ = st.local_core.ensure_fresh_auth(&st.http).await;
    let location = match site.as_deref() {
        Some(slug) if slug != "default" => format!("/?site={slug}"),
        _ => "/".to_string(),
    };
    let mut res = Response::new(Body::empty());
    *res.status_mut() = StatusCode::FOUND;
    let h = res.headers_mut();
    if let Ok(v) = HeaderValue::from_str(&location) {
        h.insert(header::LOCATION, v);
    }
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    if let Ok(v) = HeaderValue::from_str(&format!("{ADMIN_COOKIE}={}; Path=/; HttpOnly; SameSite=Lax", st.admin_token)) {
        h.insert(header::SET_COOKIE, v);
    }
    res
}

fn serve_asset(path: &str, method: &Method) -> Response {
    if !matches!(*method, Method::GET | Method::HEAD) {
        return plain(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed");
    }
    let clean = path.trim_start_matches('/');
    let (name, file) = match AdminUi::get(clean).filter(|_| !clean.is_empty()) {
        Some(f) => (clean.to_string(), f),
        None => {
            if clean.starts_with("_overtcms_admin_assets/") || clean.starts_with("assets/") {
                return plain(StatusCode::NOT_FOUND, "Not found");
            }
            match AdminUi::get("index.html") {
                Some(f) => ("index.html".to_string(), f),
                None => return plain(StatusCode::NOT_FOUND, "Local Admin UI is missing from this build."),
            }
        }
    };
    let mime = mime_guess::from_path(&name).first_or_octet_stream();
    let mut res = Response::new(if *method == Method::HEAD { Body::empty() } else { Body::from(file.data.into_owned()) });
    let h = res.headers_mut();
    let ct = if mime.type_() == "text" || mime.subtype() == "javascript" || mime.subtype() == "json" {
        format!("{mime}; charset=utf-8")
    } else {
        mime.to_string()
    };
    if let Ok(v) = HeaderValue::from_str(&ct) {
        h.insert(header::CONTENT_TYPE, v);
    }
    h.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    if name.starts_with("_overtcms_admin_assets/") || name.starts_with("assets/") {
        h.insert(header::CACHE_CONTROL, HeaderValue::from_static("public, max-age=31536000, immutable"));
    } else {
        h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    res
}

fn host_ok(st: &Shared, headers: &HeaderMap) -> bool {
    let host = headers.get(header::HOST).and_then(|v| v.to_str().ok()).unwrap_or("");
    let port = st.admin_port();
    port > 0 && (host == format!("127.0.0.1:{port}") || host == format!("localhost:{port}"))
}

fn origin_ok(st: &Shared, headers: &HeaderMap) -> bool {
    match headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) {
        None => !matches!(headers.get("sec-fetch-site").and_then(|v| v.to_str().ok()), Some("cross-site") | Some("same-site")),
        Some(o) => {
            let port = st.admin_port();
            port > 0 && (o == format!("http://127.0.0.1:{port}") || o == format!("http://localhost:{port}"))
        }
    }
}

fn has_session(st: &Shared, headers: &HeaderMap) -> bool {
    cookie(headers, ADMIN_COOKIE).is_some_and(|v| v.len() == st.admin_token.len() && constant_eq(v.as_bytes(), st.admin_token.as_bytes()))
}

fn is_websocket(headers: &HeaderMap) -> bool {
    headers.get(header::UPGRADE).and_then(|v| v.to_str().ok()).is_some_and(|v| v.eq_ignore_ascii_case("websocket"))
}

fn plain(status: StatusCode, text: &'static str) -> Response {
    let mut res = Response::new(Body::from(text));
    *res.status_mut() = status;
    res.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("text/plain; charset=utf-8"));
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn no_other_site_can_frame_the_admin() {
        let all = |res: &Response, name| res.headers().get_all(name).iter().map(|v| v.to_str().unwrap().to_string()).collect::<Vec<_>>();
        for plain in [error(StatusCode::UNAUTHORIZED, "admin_session", "No."), serve_asset("/entries", &Method::GET)] {
            let res = only_framed_by_itself(plain);
            assert_eq!(all(&res, header::X_FRAME_OPTIONS), ["SAMEORIGIN"]);
            assert_eq!(all(&res, header::CONTENT_SECURITY_POLICY), ["frame-ancestors 'self'"]);
        }
        // What Core answers with stays as strict as it was.
        let mut core = Response::new(Body::empty());
        core.headers_mut().insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
        core.headers_mut().insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static("default-src 'none'"));
        let res = only_framed_by_itself(core);
        assert_eq!(all(&res, header::X_FRAME_OPTIONS), ["DENY"]);
        assert_eq!(all(&res, header::CONTENT_SECURITY_POLICY), ["default-src 'none'", "frame-ancestors 'self'"]);
    }
}
