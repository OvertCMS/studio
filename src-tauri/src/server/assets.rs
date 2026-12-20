//! Studio's interface, built into the app (`npm run build` → `dist/`). Any address that is not a
//! file is a page of Studio's own router, so it gets `index.html`.

use axum::body::Body;
use axum::http::{header, HeaderValue, Method, StatusCode};
use axum::response::Response;
use rust_embed::RustEmbed;

#[derive(RustEmbed)]
#[folder = "../dist"]
struct Ui;

/// The Content-Security-Policy of the web build (docker/nginx.conf.template), plus the app's
/// window channel (`ipc:`), which moves the window from its title bar.
const CSP: &str = "frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'; script-src 'self'; connect-src 'self' https: http://localhost:* http://127.0.0.1:* ws://127.0.0.1:* ipc: http://ipc.localhost";

pub fn serve(path: &str, method: &Method) -> Response {
    if !matches!(*method, Method::GET | Method::HEAD) {
        return plain(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed");
    }
    let clean = path.trim_start_matches('/');
    let (name, file) = match Ui::get(clean).filter(|_| !clean.is_empty()) {
        Some(f) => (clean.to_string(), f),
        None => {
            // A missing hashed asset is an error; anything else is one of Studio's pages.
            if clean.starts_with("assets/") {
                return plain(StatusCode::NOT_FOUND, "Not found");
            }
            match Ui::get("index.html") {
                Some(f) => ("index.html".to_string(), f),
                None => return plain(StatusCode::NOT_FOUND, "Studio's interface is missing from this build."),
            }
        }
    };
    let mime = mime_guess::from_path(&name).first_or_octet_stream();
    let mut res = Response::new(if *method == Method::HEAD { Body::empty() } else { Body::from(file.data.into_owned()) });
    let h = res.headers_mut();
    let ct = if mime.type_() == "text" || mime.subtype() == "javascript" || mime.subtype() == "json" { format!("{mime}; charset=utf-8") } else { mime.to_string() };
    if let Ok(v) = HeaderValue::from_str(&ct) {
        h.insert(header::CONTENT_TYPE, v);
    }
    h.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    if name.starts_with("assets/") {
        h.insert(header::CACHE_CONTROL, HeaderValue::from_static("public, max-age=31536000, immutable"));
    } else {
        h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    if name.ends_with(".html") {
        h.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static(CSP));
        h.insert(header::REFERRER_POLICY, HeaderValue::from_static("same-origin"));
    }
    res
}

fn plain(status: StatusCode, text: &'static str) -> Response {
    let mut res = Response::new(Body::from(text));
    *res.status_mut() = status;
    res.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("text/plain; charset=utf-8"));
    res
}
