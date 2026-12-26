//! `/desktop-api/v1/canvas/…` (the Canvas's browser views, see `canvas.rs`), `/desktop-api/v1/events`
//! (what Studio is told as it happens) and `/__canvas/msg` (what the Canvas's pages post).
//!
//! - `POST /canvas/{id}/open`        {url, bounds:{x,y,w,h}, visible}: a view there (or move it)
//! - `POST /canvas/{id}/place`       {bounds, visible}
//! - `POST /canvas/{id}/navigate`    {url}
//! - `POST /canvas/{id}/back|forward|stop|devtools|focus`
//! - `POST /canvas/{id}/reload`      {hard}
//! - `POST /canvas/{id}/zoom`        {zoom}
//! - `POST /canvas/{id}/device`      {mobile}
//! - `POST /canvas/{id}/theme`       {theme: "dark" | "light" | null}
//! - `POST /canvas/{id}/pick`        {picking: bool}
//! - `POST /canvas/{id}/eval`        {expr} or {body, timeoutMs}: a script's value
//! - `GET  /canvas/{id}/state`
//! - `GET  /canvas/{id}/screenshot?maxWidth=&quality=&as=json`: a JPEG (or {mediaType, data} base64)
//! - `POST /canvas/{id}/cover?maxWidth=`: a picture, then hidden (Studio shows the picture under its menus)
//! - `DELETE /canvas/{id}`
//! - `POST /canvas/hide-all`, `POST /canvas/reset`

use super::{error, json_response};
use crate::canvas::Bounds;
use crate::state::Shared;
use axum::body::Body;
use axum::http::{header, HeaderValue, Method, Request, StatusCode};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use base64::Engine;
use serde::Deserialize;
use serde_json::{json, Value};
use std::convert::Infallible;
use std::time::Duration;
use tokio::sync::broadcast::error::RecvError;

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct Body_ {
    url: Option<String>,
    bounds: Option<Bounds>,
    visible: Option<bool>,
    hard: Option<bool>,
    zoom: Option<f64>,
    mobile: Option<bool>,
    theme: Option<String>,
    picking: Option<bool>,
    expr: Option<String>,
    body: Option<String>,
    timeout_ms: Option<u64>,
}

fn ok() -> Response {
    json_response(StatusCode::OK, json!({ "ok": true }))
}

fn fail(e: String) -> Response {
    error(StatusCode::BAD_REQUEST, "canvas", &e)
}

fn done(r: Result<(), String>) -> Response {
    match r {
        Ok(()) => ok(),
        Err(e) => fail(e),
    }
}

fn query(req: &Request<Body>, key: &str) -> Option<String> {
    req.uri().query().and_then(|q| url::form_urlencoded::parse(q.as_bytes()).find(|(k, _)| k == key).map(|(_, v)| v.to_string()))
}

fn jpeg(bytes: Vec<u8>) -> Response {
    let mut res = Response::new(Body::from(bytes));
    res.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("image/jpeg"));
    res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    res
}

pub async fn handle(st: &Shared, method: &Method, segs: &[&str], req: Request<Body>) -> Response {
    let c = &st.canvas;
    match (method, segs) {
        (&Method::POST, ["hide-all"]) => {
            c.hide_all();
            ok()
        }
        (&Method::POST, ["reset"]) => {
            c.close_all();
            ok()
        }
        (&Method::GET, [id, "state"]) => match c.read_state(id).await {
            Ok(s) => json_response(StatusCode::OK, json!(s)),
            Err(e) => fail(e),
        },
        (&Method::GET, [id, "screenshot"]) => {
            let max = query(&req, "maxWidth").and_then(|v| v.parse().ok());
            let quality = query(&req, "quality").and_then(|v| v.parse().ok()).unwrap_or(0.8);
            match c.screenshot(id, max, quality).await {
                Ok(bytes) if query(&req, "as").as_deref() == Some("json") => json_response(StatusCode::OK, json!({ "mediaType": "image/jpeg", "data": base64::engine::general_purpose::STANDARD.encode(&bytes) })),
                Ok(bytes) => jpeg(bytes),
                Err(e) => fail(e),
            }
        }
        (&Method::POST, [id, "cover"]) => {
            let max = query(&req, "maxWidth").and_then(|v| v.parse().ok());
            let shot = c.screenshot(id, max, 0.86).await;
            if let Ok(b) = c.webview_bounds(id) {
                let _ = c.place(id, b, false);
            }
            match shot {
                Ok(bytes) => jpeg(bytes),
                Err(e) => fail(e),
            }
        }
        (&Method::DELETE, [id]) => {
            c.close(id);
            ok()
        }
        (&Method::POST, [id, action]) => {
            let (id, action) = (id.to_string(), action.to_string());
            let b: Body_ = match axum::body::to_bytes(req.into_body(), 2 * 1024 * 1024).await {
                Ok(bytes) if bytes.is_empty() => Body_::default(),
                Ok(bytes) => match serde_json::from_slice(&bytes) {
                    Ok(b) => b,
                    Err(e) => return error(StatusCode::BAD_REQUEST, "invalid_json", &e.to_string()),
                },
                Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "too_large", "Request body too large"),
            };
            match action.as_str() {
                "open" => {
                    let Some(url) = b.url else { return fail("Which address?".into()) };
                    // `existing`: the view was open already (Studio reloaded): it kept its page and history.
                    match c.open(st, &id, &url, b.bounds.unwrap_or_default(), b.visible.unwrap_or(true)).await {
                        Ok(existing) => json_response(StatusCode::OK, json!({ "ok": true, "existing": existing })),
                        Err(e) => fail(e),
                    }
                }
                "place" => done(c.place(&id, b.bounds.unwrap_or_default(), b.visible.unwrap_or(true))),
                "navigate" => match b.url {
                    Some(u) => {
                        let r = c.navigate(&id, &u);
                        if r.is_ok() {
                            let st_r = st.clone();
                            let id_r = id.clone();
                            tauri::async_runtime::spawn(async move { st_r.canvas.refresh(&id_r).await });
                        }
                        done(r)
                    }
                    None => fail("Which address?".into()),
                },
                "back" => {
                    let r = c.history(&id, true);
                    if r.is_ok() {
                        let st_r = st.clone();
                        let id_r = id.clone();
                        tauri::async_runtime::spawn(async move { st_r.canvas.refresh(&id_r).await });
                    }
                    done(r)
                }
                "forward" => {
                    let r = c.history(&id, false);
                    if r.is_ok() {
                        let st_r = st.clone();
                        let id_r = id.clone();
                        tauri::async_runtime::spawn(async move { st_r.canvas.refresh(&id_r).await });
                    }
                    done(r)
                }
                "stop" => {
                    let r = c.stop(&id);
                    if r.is_ok() {
                        let st_r = st.clone();
                        let id_r = id.clone();
                        tauri::async_runtime::spawn(async move { st_r.canvas.refresh(&id_r).await });
                    }
                    done(r)
                }
                "reload" => {
                    let r = c.reload(&id, b.hard.unwrap_or(false));
                    if r.is_ok() {
                        let st_r = st.clone();
                        let id_r = id.clone();
                        tauri::async_runtime::spawn(async move { st_r.canvas.refresh(&id_r).await });
                    }
                    done(r)
                }
                "zoom" => done(c.zoom(&id, b.zoom.unwrap_or(1.0))),
                "device" => done(c.device(&id, b.mobile.unwrap_or(false))),
                "theme" => done(c.theme(&id, b.theme.filter(|t| t == "dark" || t == "light"))),
                "pick" => done(c.set_picking(&id, b.picking.unwrap_or(false))),
                "devtools" => done(c.devtools(&id)),
                "focus" => done(c.focus(&id)),
                "eval" => {
                    let timeout = Duration::from_millis(b.timeout_ms.unwrap_or(10_000).clamp(100, 120_000));
                    let r = match (b.expr, b.body) {
                        (Some(expr), _) => c.eval(&id, &expr, timeout).await,
                        (None, Some(body)) => c.run(&id, &body, timeout).await,
                        _ => return fail("Send expr or body.".into()),
                    };
                    match r {
                        Ok(v) => json_response(StatusCode::OK, json!({ "value": v })),
                        Err(e) => json_response(StatusCode::OK, json!({ "error": e })),
                    }
                }
                _ => error(StatusCode::NOT_FOUND, "not_found", "Unknown canvas action"),
            }
        }
        _ => error(StatusCode::NOT_FOUND, "not_found", "Unknown canvas route"),
    }
}

/// `GET /desktop-api/v1/events`: Server-Sent Events, each a JSON object with a `type`. The stream
/// opens with the dev server's state and each canvas's.
pub fn events(st: &Shared) -> Response {
    let rx = st.events.subscribe();
    let mut first = vec![{
        let mut v = json!(st.dev.status());
        v["type"] = json!("dev");
        v
    }];
    first.extend(st.canvas.states());
    let opening = futures_util::stream::iter(first.into_iter().map(|v| Ok::<_, Infallible>(Event::default().data(v.to_string()))));
    let live = futures_util::stream::unfold(rx, |mut rx| async move {
        loop {
            match rx.recv().await {
                Ok(v) => return Some((Ok::<_, Infallible>(Event::default().data(v.to_string())), rx)),
                Err(RecvError::Lagged(_)) => continue,
                Err(RecvError::Closed) => return None,
            }
        }
    });
    use futures_util::StreamExt;
    let mut res = Sse::new(opening.chain(live)).keep_alive(KeepAlive::new().interval(Duration::from_secs(15))).into_response();
    res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    res
}

/// `POST /__canvas/msg`: a key, a pick or a move posted by a page in the Canvas (`canvas.js`),
/// with the launch's canvas key in its body. Pages cannot read anything back.
pub async fn message(st: &Shared, req: Request<Body>) -> Response {
    let mut res = Response::new(Body::empty());
    *res.status_mut() = StatusCode::NO_CONTENT;
    if req.method() != Method::POST {
        *res.status_mut() = StatusCode::METHOD_NOT_ALLOWED;
        return res;
    }
    let Ok(bytes) = axum::body::to_bytes(req.into_body(), 64 * 1024).await else { return res };
    let Ok(v) = serde_json::from_slice::<Value>(&bytes) else { return res };
    let given = v.get("k").and_then(Value::as_str).unwrap_or("");
    if given.len() == st.canvas.key.len() && super::constant_eq(given.as_bytes(), st.canvas.key.as_bytes()) {
        st.canvas.message(v);
    }
    res
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::canvas::Canvas;
    use tokio::sync::broadcast;

    #[test]
    fn pick_body_parses_picking_flag_and_rejects_unknown_canvas() {
        let on: Body_ = serde_json::from_str(r#"{"picking":true}"#).unwrap();
        assert_eq!(on.picking, Some(true));
        let off: Body_ = serde_json::from_str(r#"{"picking":false}"#).unwrap();
        assert_eq!(off.picking, Some(false));
        let empty: Body_ = serde_json::from_str("{}").unwrap();
        assert_eq!(empty.picking, None);

        let (tx, _rx) = broadcast::channel(8);
        let canvas = Canvas::new(tx);
        let err = canvas.set_picking("nonexistent", on.picking.unwrap_or(false)).unwrap_err();
        assert!(err.contains("No canvas nonexistent"));
    }
}
