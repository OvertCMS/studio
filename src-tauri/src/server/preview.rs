//! The Canvas's server: the active site's latest build (`.preview-dist`), from its own port, so the
//! site runs in its own origin and in a sandbox (scripts yes; network, forms and Studio no).

use super::workspace::OUTPUT_EXT;
use crate::state::Shared;
use axum::body::Body;
use axum::extract::State;
use axum::http::{header, HeaderValue, Request, StatusCode};
use axum::response::Response;
use std::fs;
use std::path::{Component, Path, PathBuf};

const SANDBOX: &str = "sandbox allow-scripts allow-forms allow-popups; default-src 'self' 'unsafe-inline' data: blob: http: https:; connect-src 'none'; form-action 'none'; base-uri 'none'";

pub async fn serve(State(st): State<Shared>, req: Request<Body>) -> Response {
    let host = req.headers().get(header::HOST).and_then(|v| v.to_str().ok()).unwrap_or("");
    let port = st.preview_port();
    if host != format!("127.0.0.1:{port}") && host != format!("localhost:{port}") {
        return text(StatusCode::MISDIRECTED_REQUEST, "Wrong host");
    }
    let Some(dir) = st.active().and_then(|c| c.active_workspace_dir()) else {
        return text(StatusCode::SERVICE_UNAVAILABLE, "No site folder.");
    };
    let dist = Path::new(&dir).join(".preview-dist");
    if !dist.join("index.html").is_file() {
        return text(StatusCode::SERVICE_UNAVAILABLE, "Building preview…");
    }
    let raw = percent_encoding::percent_decode_str(req.uri().path()).decode_utf8_lossy().to_string();
    let mut rel = PathBuf::new();
    for c in Path::new(&raw).components() {
        match c {
            Component::Normal(s) => rel.push(s),
            Component::ParentDir => return text(StatusCode::NOT_FOUND, "Not found"),
            _ => {}
        }
    }
    let tries: Vec<PathBuf> = if raw.ends_with('/') || rel.as_os_str().is_empty() {
        vec![rel.join("index.html")]
    } else {
        vec![rel.clone(), rel.with_extension(format!("{}html", rel.extension().map(|e| format!("{}.", e.to_string_lossy())).unwrap_or_default())), rel.join("index.html")]
    };
    let mut found = None;
    for t in tries {
        let cand = dist.join(&t);
        let ok = fs::symlink_metadata(&cand).map(|m| m.is_file()).unwrap_or(false);
        if ok {
            found = Some((cand, StatusCode::OK));
            break;
        }
    }
    let (file, status) = match found {
        Some(f) => f,
        None => {
            let nf = dist.join("404.html");
            if fs::symlink_metadata(&nf).map(|m| m.is_file()).unwrap_or(false) {
                (nf, StatusCode::NOT_FOUND)
            } else {
                return text(StatusCode::NOT_FOUND, "Not found");
            }
        }
    };
    let ext = file.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    if !OUTPUT_EXT.contains(&ext.as_str()) {
        return text(StatusCode::FORBIDDEN, "Disallowed asset type");
    }
    let Ok(bytes) = fs::read(&file) else { return text(StatusCode::NOT_FOUND, "Not found") };
    let mut res = Response::new(Body::from(bytes));
    *res.status_mut() = status;
    let h = res.headers_mut();
    let mime = mime_guess::from_path(&file).first_or_octet_stream();
    let ct = if mime.type_() == "text" || ext == "js" || ext == "mjs" || ext == "json" { format!("{mime}; charset=utf-8") } else { mime.to_string() };
    if let Ok(v) = HeaderValue::from_str(&ct) {
        h.insert(header::CONTENT_TYPE, v);
    }
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    h.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    h.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static(SANDBOX));
    // The sandbox gives the page an opaque origin ("null"): its module scripts and fonts are
    // cross-origin requests to this server, allowed for that origin only.
    h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("null"));
    res
}

fn text(status: StatusCode, t: &'static str) -> Response {
    let mut res = Response::new(Body::from(t));
    *res.status_mut() = status;
    res.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("text/plain; charset=utf-8"));
    res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    res
}
