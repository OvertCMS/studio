//! The Canvas's browser: each Canvas tab is a real browser view (WebKit on macOS) laid over
//! Studio's window where the Canvas pane is, showing the site as it runs on its dev server (or any
//! address typed in). Studio drives it through `/desktop-api/v1/canvas/…`: where it sits, where it
//! goes, a picture of it, scripts in it (the AI's browser tools); it reports back on the events
//! stream (`/desktop-api/v1/events`): where it is, its title, whether it is loading, keys meant for
//! Studio and "Point to ask" picks.
//!
//! The views have no access to the app (no IPC: the window's capability names Studio's own view
//! only), keep their own cookies and storage apart from Studio's (a separate WebKit profile), and
//! may only go to web addresses.

use crate::state::Shared;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;
use std::time::Duration;
use tauri::webview::{NewWindowResponse, PageLoadEvent, WebviewBuilder};
use tauri::{LogicalPosition, LogicalSize, Manager, Webview, WebviewUrl};
use tauri_plugin_opener::OpenerExt;
use tokio::sync::{broadcast, oneshot};

const SCRIPT: &str = include_str!("canvas.js");
/// The Canvas's own browsing profile: the sites' cookies and storage, kept apart from Studio's.
const PROFILE: [u8; 16] = *b"overtcms-canvas1";
/// iPhone Safari, for Mobile: sites that adapt to the device see a phone.
const MOBILE_UA: &str = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1";
pub const MAX_VIEWS: usize = 8;

#[derive(Clone, Copy, Debug, Default, PartialEq, serde::Deserialize)]
pub struct Bounds {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Clone, Debug, Default, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewState {
    pub url: String,
    pub title: String,
    pub loading: bool,
    pub progress: f64,
    pub can_back: bool,
    pub can_forward: bool,
}

struct View {
    webview: Webview,
    visible: bool,
    bounds: Bounds,
    /// "dark" or "light", applied again on every page it loads.
    theme: Option<String>,
    last: ViewState,
    zoom: f64,
    /// Shown as a phone.
    mobile: bool,
}

pub struct Canvas {
    /// Posted with each message from a page, so only the Canvas's own pages can post.
    pub key: String,
    views: Mutex<HashMap<String, View>>,
    events: broadcast::Sender<Value>,
    seen: Mutex<VecDeque<String>>,
}

pub type Result<T> = std::result::Result<T, String>;

fn label_of(id: &str) -> String {
    format!("canvas-{}", id.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_').take(40).collect::<String>())
}

/// Web addresses only: the views never open files, apps or the app's own schemes.
pub fn allowed(u: &url::Url) -> bool {
    matches!(u.scheme(), "http" | "https" | "about" | "data" | "blob")
}

impl Canvas {
    pub fn new(events: broadcast::Sender<Value>) -> Self {
        let key = {
            use rand::RngCore;
            let mut b = [0u8; 18];
            rand::thread_rng().fill_bytes(&mut b);
            hex::encode(b)
        };
        Self { key, views: Mutex::new(HashMap::new()), events, seen: Mutex::new(VecDeque::new()) }
    }

    fn emit(&self, v: Value) {
        let _ = self.events.send(v);
    }

    fn webview(&self, id: &str) -> Result<Webview> {
        self.views.lock().map_err(|_| "busy".to_string())?.get(id).map(|v| v.webview.clone()).ok_or_else(|| format!("No canvas {id}."))
    }

    pub fn states(&self) -> Vec<Value> {
        self.views.lock().map(|v| v.iter().map(|(id, x)| state_event(id, &x.last)).collect()).unwrap_or_default()
    }

    /// Returns the active (visible) Canvas view id, or the first open view id if none are visible.
    pub fn active_id(&self) -> Option<String> {
        let guard = self.views.lock().ok()?;
        guard
            .iter()
            .find(|(_, v)| v.visible)
            .or_else(|| guard.iter().next())
            .map(|(id, _)| id.clone())
    }

    #[allow(dead_code)]
    pub fn read_state_sync_url(&self, id: &str) -> Option<String> {
        self.views.lock().ok()?.get(id).map(|v| v.last.url.clone()).filter(|u| !u.is_empty())
    }

    /// Opens a view at `url`, placed at `bounds` (or moves an open one there).
    /// Opens the view `id` on `url`, or places it if it is open already (then `Ok(true)`).
    pub async fn open(&self, st: &Shared, id: &str, url: &str, bounds: Bounds, visible: bool) -> Result<bool> {
        if self.views.lock().map(|v| v.contains_key(id)).unwrap_or(false) {
            self.place(id, bounds, visible)?;
            return Ok(true);
        }
        if self.views.lock().map(|v| v.len()).unwrap_or(0) >= MAX_VIEWS {
            return Err(format!("Up to {MAX_VIEWS} canvases at once."));
        }
        let target: url::Url = url.parse().map_err(|_| format!("Not an address: {url}"))?;
        if !allowed(&target) {
            return Err("The Canvas opens web addresses only.".into());
        }
        // The window itself, not `get_webview_window`: once a view is added beside Studio's page the
        // window holds several webviews, and Tauri no longer finds it as a one-webview window.
        let window = st.app.get_window("main").ok_or("Studio's window is not open.")?;
        let script = SCRIPT.replace(
            "__OVERT_CANVAS__",
            &json!({ "id": id, "key": self.key, "post": format!("{}/__canvas/msg", st.origin()), "root": st.active().and_then(|c| c.active_workspace_dir()).map(|d| format!("{}/", d.trim_end_matches('/'))) }).to_string(),
        );
        let canvas_id = id.to_string();
        let (st_nav, st_new, st_load, st_title) = (st.clone(), st.clone(), st.clone(), st.clone());
        let (id_new, id_load, id_title) = (canvas_id.clone(), canvas_id.clone(), canvas_id.clone());
        let downloads = st.app.path().download_dir().ok();
        let builder = WebviewBuilder::new(label_of(id), WebviewUrl::External(target))
            .initialization_script(script)
            .devtools(true)
            .profile_identifier(PROFILE)
            .focused(false)
            .on_navigation(move |u| {
                if allowed(u) {
                    return true;
                }
                if matches!(u.scheme(), "mailto" | "tel" | "sms") {
                    let _ = st_nav.app.opener().open_url(u.as_str(), None::<&str>);
                }
                false
            })
            // A link that opens a new window opens a new canvas, as a browser opens a tab.
            .on_new_window(move |u, _features| {
                if allowed(&u) && u.scheme() != "about" {
                    st_new.canvas.emit(json!({ "type": "open", "canvas": id_new, "url": u.as_str() }));
                } else if matches!(u.scheme(), "mailto" | "tel") {
                    let _ = st_new.app.opener().open_url(u.as_str(), None::<&str>);
                }
                NewWindowResponse::Deny
            })
            .on_page_load(move |wv, payload| {
                let finished = matches!(payload.event(), PageLoadEvent::Finished);
                st_load.canvas.emit(json!({ "type": "load", "canvas": id_load, "url": payload.url().as_str(), "finished": finished }));
                if finished {
                    let theme = st_load.canvas.views.lock().ok().and_then(|v| v.get(&id_load).and_then(|x| x.theme.clone()));
                    if let Some(t) = theme {
                        let _ = wv.eval(format!("window.__overtCanvas && window.__overtCanvas.theme({})", json!(t)));
                    }
                }
                let st = st_load.clone();
                let id = id_load.clone();
                tauri::async_runtime::spawn(async move { st.canvas.refresh(&id).await });
            })
            .on_document_title_changed(move |_wv, title| {
                st_title.canvas.emit(json!({ "type": "title", "canvas": id_title, "title": title }));
            })
            .on_download(move |_wv, event| {
                if let tauri::webview::DownloadEvent::Requested { destination, .. } = event {
                    if let (Some(dir), Some(name)) = (downloads.as_ref(), destination.file_name().map(|n| n.to_owned())) {
                        *destination = dir.join(name);
                    }
                }
                true
            });
        let (pos, size) = (LogicalPosition::new(bounds.x, bounds.y), LogicalSize::new(bounds.w.max(1.0), bounds.h.max(1.0)));
        let webview = tokio::task::spawn_blocking(move || window.add_child(builder, pos, size)).await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())?;
        if !visible {
            let _ = webview.hide();
        }
        #[cfg(target_os = "macos")]
        {
            let _ = webview.with_webview(|pw| unsafe { crate::webkit::set_inspectable(pw.inner()) });
        }
        if let Ok(mut v) = self.views.lock() {
            v.insert(canvas_id, View { webview, visible, bounds, theme: None, last: ViewState::default(), zoom: 1.0, mobile: false });
        }
        Ok(false)
    }

    /// Where a view sits in the window (logical pixels), and whether it shows.
    pub fn place(&self, id: &str, bounds: Bounds, visible: bool) -> Result<()> {
        let mut views = self.views.lock().map_err(|_| "busy".to_string())?;
        let v = views.get_mut(id).ok_or_else(|| format!("No canvas {id}."))?;
        if visible && (v.bounds != bounds || !v.visible) {
            let rect = tauri::Rect { position: LogicalPosition::new(bounds.x, bounds.y).into(), size: LogicalSize::new(bounds.w.max(1.0), bounds.h.max(1.0)).into() };
            v.webview.set_bounds(rect).map_err(|e| e.to_string())?;
            v.bounds = bounds;
        }
        if visible != v.visible {
            if visible {
                v.webview.show().map_err(|e| e.to_string())?;
            } else {
                v.webview.hide().map_err(|e| e.to_string())?;
            }
            v.visible = visible;
        }
        Ok(())
    }

    /// Hides every view (the Canvas left the screen).
    pub fn hide_all(&self) {
        if let Ok(mut views) = self.views.lock() {
            for v in views.values_mut() {
                if v.visible {
                    let _ = v.webview.hide();
                    v.visible = false;
                }
            }
        }
    }

    pub fn close(&self, id: &str) {
        let v = self.views.lock().ok().and_then(|mut v| v.remove(id));
        if let Some(v) = v {
            let _ = v.webview.close();
        }
        self.emit(json!({ "type": "closed", "canvas": id }));
    }

    pub fn close_all(&self) {
        let all: Vec<View> = self.views.lock().map(|mut v| v.drain().map(|(_, x)| x).collect()).unwrap_or_default();
        for v in all {
            let _ = v.webview.close();
        }
    }

    pub fn navigate(&self, id: &str, url: &str) -> Result<()> {
        let u: url::Url = url.parse().map_err(|_| format!("Not an address: {url}"))?;
        if !allowed(&u) {
            return Err("The Canvas opens web addresses only.".into());
        }
        self.webview(id)?.navigate(u).map_err(|e| e.to_string())
    }

    pub fn history(&self, id: &str, back: bool) -> Result<()> {
        let wv = self.webview(id)?;
        #[cfg(target_os = "macos")]
        {
            wv.with_webview(move |pw| unsafe { crate::webkit::go(pw.inner(), back) }).map_err(|e| e.to_string())
        }
        #[cfg(not(target_os = "macos"))]
        {
            wv.eval(if back { "history.back()" } else { "history.forward()" }).map_err(|e| e.to_string())
        }
    }

    pub fn reload(&self, id: &str, hard: bool) -> Result<()> {
        let wv = self.webview(id)?;
        #[cfg(target_os = "macos")]
        {
            wv.with_webview(move |pw| unsafe { crate::webkit::reload(pw.inner(), hard) }).map_err(|e| e.to_string())
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = hard;
            wv.reload().map_err(|e| e.to_string())
        }
    }

    pub fn stop(&self, id: &str) -> Result<()> {
        let wv = self.webview(id)?;
        #[cfg(target_os = "macos")]
        {
            wv.with_webview(|pw| unsafe { crate::webkit::stop(pw.inner()) }).map_err(|e| e.to_string())
        }
        #[cfg(not(target_os = "macos"))]
        {
            wv.eval("window.stop()").map_err(|e| e.to_string())
        }
    }

    /// The page's zoom, as a browser's ⌘= and ⌘−: it lays out again at the new size.
    pub fn zoom(&self, id: &str, zoom: f64) -> Result<()> {
        let z = zoom.clamp(0.25, 3.0);
        let wv = self.webview(id)?;
        if let Ok(mut v) = self.views.lock() {
            if let Some(x) = v.get_mut(id) {
                if (x.zoom - z).abs() < 0.0001 {
                    return Ok(());
                }
                x.zoom = z;
            }
        }
        wv.set_zoom(z).map_err(|e| e.to_string())
    }

    /// A phone (its user agent) or the computer; the page reloads to see it.
    pub fn device(&self, id: &str, mobile: bool) -> Result<()> {
        let wv = self.webview(id)?;
        if let Some(v) = self.views.lock().map_err(|_| "busy".to_string())?.get_mut(id) {
            v.mobile = mobile;
        }
        #[cfg(target_os = "macos")]
        {
            // The phone's user agent, and its rounded screen (the frame Studio draws around it).
            wv.with_webview(move |pw| unsafe {
                crate::webkit::set_user_agent(pw.inner(), mobile.then_some(MOBILE_UA));
                crate::webkit::set_corner_radius(pw.inner(), if mobile { 20.0 } else { 0.0 });
            })
            .map_err(|e| e.to_string())
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (wv, mobile);
            Ok(())
        }
    }

    pub fn is_mobile(&self, id: &str) -> bool {
        self.views.lock().ok().and_then(|v| v.get(id).map(|v| v.mobile)).unwrap_or(false)
    }

    /// The site in dark or light (`None`: as the computer is).
    pub fn theme(&self, id: &str, theme: Option<String>) -> Result<()> {
        let wv = self.webview(id)?;
        if let Ok(mut v) = self.views.lock() {
            if let Some(x) = v.get_mut(id) {
                x.theme = theme.clone();
            }
        }
        #[cfg(target_os = "macos")]
        {
            let dark = theme.as_deref().map(|t| t == "dark");
            let _ = wv.with_webview(move |pw| unsafe { crate::webkit::set_dark(pw.inner(), dark) });
        }
        if let Some(t) = theme {
            let _ = wv.eval(format!("window.__overtCanvas && window.__overtCanvas.theme({})", json!(t)));
        }
        Ok(())
    }

    pub fn devtools(&self, id: &str) -> Result<()> {
        #[cfg(debug_assertions)]
        {
            self.webview(id)?.open_devtools();
            return Ok(());
        }
        #[cfg(not(debug_assertions))]
        {
            let _ = self.webview(id)?;
            Err("Developer tools are only enabled in debug builds.".into())
        }
    }

    pub fn focus(&self, id: &str) -> Result<()> {
        self.webview(id)?.set_focus().map_err(|e| e.to_string())
    }

    /// Where the view is now, read from the browser itself.
    pub async fn read_state(&self, id: &str) -> Result<ViewState> {
        let wv = self.webview(id)?;
        #[cfg(target_os = "macos")]
        {
            let (tx, rx) = oneshot::channel();
            wv.with_webview(move |pw| {
                let s = unsafe { crate::webkit::state(pw.inner()) };
                let _ = tx.send(ViewState { url: s.url, title: s.title, loading: s.loading, progress: s.progress, can_back: s.can_back, can_forward: s.can_forward });
            })
            .map_err(|e| e.to_string())?;
            tokio::time::timeout(Duration::from_secs(3), rx).await.map_err(|_| "The browser did not answer.".to_string())?.map_err(|_| "The browser did not answer.".to_string())
        }
        #[cfg(not(target_os = "macos"))]
        {
            let url = wv.url().map(|u| u.to_string()).unwrap_or_default();
            let last = self.views.lock().ok().and_then(|v| v.get(id).map(|x| x.last.clone())).unwrap_or_default();
            Ok(ViewState { url, can_back: true, can_forward: true, ..last })
        }
    }

    /// Reads the view's state and tells Studio if it changed.
    pub async fn refresh(&self, id: &str) {
        let Ok(s) = self.read_state(id).await else { return };
        let changed = self
            .views
            .lock()
            .ok()
            .and_then(|mut v| {
                let x = v.get_mut(id)?;
                (x.last != s).then(|| {
                    x.last = s.clone();
                })
            })
            .is_some();
        if changed {
            self.emit(state_event(id, &s));
        }
    }

    /// Keeps Studio's address bar, progress and Back/Forward in step with the views, and collects
    /// what pages could not post themselves. Uses adaptive intervals to avoid idle WebKit/main-thread churn.
    pub async fn watch(st: Shared) {
        let mut tick: u64 = 0;
        loop {
            let views: Vec<(String, bool, bool)> = st
                .canvas
                .views
                .lock()
                .map(|v| v.iter().map(|(id, x)| (id.clone(), x.visible, x.last.loading)).collect())
                .unwrap_or_default();
            if views.is_empty() {
                tokio::time::sleep(Duration::from_millis(1000)).await;
                continue;
            }
            let any_loading = views.iter().any(|(_, _, loading)| *loading);
            let step_ms = if any_loading { 200 } else { 500 };
            tokio::time::sleep(Duration::from_millis(step_ms)).await;
            tick = tick.wrapping_add(1);
            for (id, visible, loading) in views {
                // Fast while loading; once per second when visible & idle; every ~5s when hidden.
                let should_refresh = loading || (visible && (any_loading && tick % 5 == 0 || !any_loading && tick % 2 == 0)) || (!visible && tick % 10 == 0);
                if should_refresh {
                    st.canvas.refresh(&id).await;
                }
                let should_drain = visible && ((any_loading && tick % 8 == 0) || (!any_loading && tick % 3 == 0));
                if should_drain {
                    if let Ok(Value::Array(msgs)) = st.canvas.eval(&id, "window.__overtCanvas ? window.__overtCanvas.drain() : []", Duration::from_millis(800)).await {
                        for m in msgs {
                            st.canvas.message(m);
                        }
                    }
                }
            }
        }
    }

    /// A message a page posted (a key, a pick, a move): once each, onto the events stream.
    pub fn message(&self, mut m: Value) {
        let Some(canvas) = m.get("canvas").and_then(Value::as_str).map(str::to_string) else { return };
        if !self.views.lock().map(|v| v.contains_key(&canvas)).unwrap_or(false) {
            return;
        }
        let id = format!("{}:{}:{}", canvas, m.get("page").and_then(Value::as_str).unwrap_or(""), m.get("seq").and_then(Value::as_u64).unwrap_or(0));
        if let Ok(mut seen) = self.seen.lock() {
            if seen.contains(&id) {
                return;
            }
            seen.push_back(id);
            while seen.len() > 300 {
                seen.pop_front();
            }
        }
        let kind = m.get("type").and_then(Value::as_str).unwrap_or("").to_string();
        if !matches!(kind.as_str(), "key" | "point" | "point-cancel" | "nav" | "focus" | "error") {
            return;
        }
        if let Some(o) = m.as_object_mut() {
            o.remove("k");
            o.insert("type".into(), json!(format!("page-{kind}")));
        }
        self.emit(m);
    }

    /// Runs a script in the page and gives its value (JSON). Exceptions come back as errors.
    pub async fn eval(&self, id: &str, expr: &str, timeout: Duration) -> Result<Value> {
        let wv = self.webview(id)?;
        eval_in(&wv, expr, timeout).await
    }

    /// Runs an async function body in the page (`await` and `return` allowed) and waits for it.
    pub async fn run(&self, id: &str, body: &str, timeout: Duration) -> Result<Value> {
        let rid = format!("r{}", rand::random::<u32>());
        let start = format!(
            "(function(){{var c=window.__overtCanvas;if(!c)throw new Error('The page is still loading: try again in a moment.');c.start({rid},async function(){{\n{body}\n}});return c.page;}})()",
            rid = json!(rid)
        );
        let page = self.eval(id, &start, Duration::from_secs(4)).await?;
        let deadline = tokio::time::Instant::now() + timeout;
        let mut wait = Duration::from_millis(5);
        loop {
            tokio::time::sleep(wait).await;
            wait = (wait * 2).min(Duration::from_millis(80));
            let take = format!("(function(){{var c=window.__overtCanvas;if(!c||c.page!=={page})return {{gone:true}};return c.take({rid});}})()", page = page, rid = json!(rid));
            match self.eval(id, &take, Duration::from_secs(3)).await {
                Ok(Value::String(s)) => {
                    let v: Value = serde_json::from_str(&s).unwrap_or(Value::Null);
                    if v.get("ok").and_then(Value::as_bool) == Some(true) {
                        return Ok(v.get("value").cloned().unwrap_or(Value::Null));
                    }
                    return Err(v.get("error").and_then(Value::as_str).unwrap_or("The script failed.").to_string());
                }
                Ok(v) if v.get("gone").is_some() => return Ok(json!({ "navigated": true })),
                Ok(_) => {}
                Err(_) => {}
            }
            if tokio::time::Instant::now() > deadline {
                return Err(format!("The script did not finish within {} seconds.", timeout.as_secs()));
            }
        }
    }

    /// A JPEG of what the view shows, at most `max_width` pixels wide (else at the screen's own resolution).
    pub async fn screenshot(&self, id: &str, max_width: Option<f64>, quality: f64) -> Result<Vec<u8>> {
        let wv = self.webview(id)?;
        #[cfg(target_os = "macos")]
        {
            // `max_width` is in pixels; WebKit's snapshot width is in points (two pixels each on Retina).
            let width = {
                let b = self.views.lock().ok().and_then(|v| v.get(id).map(|x| x.bounds)).unwrap_or_default();
                let scale = wv.window().scale_factor().unwrap_or(2.0).max(1.0);
                match max_width {
                    Some(px) if b.w * scale > px => Some((px / scale).floor()),
                    _ => None,
                }
            };
            let (tx, rx) = oneshot::channel();
            wv.with_webview(move |pw| unsafe {
                crate::webkit::snapshot(
                    pw.inner(),
                    width,
                    quality,
                    Box::new(move |r| {
                        let _ = tx.send(r);
                    }),
                )
            })
            .map_err(|e| e.to_string())?;
            tokio::time::timeout(Duration::from_secs(8), rx).await.map_err(|_| "The picture took too long.".to_string())?.map_err(|_| "No picture came back.".to_string())?
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (wv, max_width, quality);
            Err("Pictures of the Canvas need macOS for now.".into())
        }
    }

    pub fn webview_bounds(&self, id: &str) -> Result<Bounds> {
        self.views.lock().map_err(|_| "busy".to_string())?.get(id).map(|v| v.bounds).ok_or_else(|| format!("No canvas {id}."))
    }
}

fn state_event(id: &str, s: &ViewState) -> Value {
    json!({ "type": "state", "canvas": id, "url": s.url, "title": s.title, "loading": s.loading, "progress": s.progress, "canBack": s.can_back, "canForward": s.can_forward })
}

/// An expression's value in a page (JSON), or the error it threw.
pub async fn eval_in(wv: &Webview, expr: &str, timeout: Duration) -> Result<Value> {
    let js = format!("(function(){{try{{var __v=({expr});return JSON.stringify({{ok:true,value:__v===undefined?null:__v}});}}catch(e){{return JSON.stringify({{ok:false,error:String(e&&e.message||e)}});}}}})()");
    let (tx, rx) = oneshot::channel::<String>();
    let tx = Mutex::new(Some(tx));
    wv.eval_with_callback(js, move |out| {
        if let Some(tx) = tx.lock().ok().and_then(|mut t| t.take()) {
            let _ = tx.send(out);
        }
    })
    .map_err(|e| e.to_string())?;
    let out = tokio::time::timeout(timeout, rx).await.map_err(|_| "The page did not answer in time (it may be busy or loading).".to_string())?.map_err(|_| "The page did not answer.".to_string())?;
    // The callback gets the value as JSON: our JSON string, as a JSON string.
    let inner: String = serde_json::from_str(&out).unwrap_or_default();
    let v: Value = serde_json::from_str(&inner).map_err(|_| "The page gave no answer (it may be loading).".to_string())?;
    if v.get("ok").and_then(Value::as_bool) == Some(true) {
        Ok(v.get("value").cloned().unwrap_or(Value::Null))
    } else {
        Err(v.get("error").and_then(Value::as_str).unwrap_or("The script failed.").to_string())
    }
}
