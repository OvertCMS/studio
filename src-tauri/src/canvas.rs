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
#[cfg(target_os = "windows")]
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(target_os = "windows")]
use std::sync::Arc;
use std::sync::Mutex;
use std::time::Duration;
use tauri::webview::{NewWindowResponse, PageLoadEvent, PermissionKind, PermissionResponse, WebviewBuilder};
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
    /// The page that is there now: while another loads, `url` is already the next one's.
    pub committed: String,
    pub title: String,
    pub loading: bool,
    pub progress: f64,
    pub can_back: bool,
    pub can_forward: bool,
}

struct View {
    webview: Webview,
    visible: bool,
    #[cfg(target_os = "windows")]
    visible_flag: Arc<AtomicBool>,
    bounds: Bounds,
    /// "dark" or "light", applied again on every page it loads.
    theme: Option<String>,
    /// True only while Studio's Point-to-Ask mode is active for this view.
    picking: bool,
    last: ViewState,
    zoom: f64,
    /// Shown as a phone.
    mobile: bool,
}

pub struct Canvas {
    /// Posted with each message from a page, so only the Canvas's own pages can post.
    pub key: String,
    /// Per-launch capability token authorizing privileged `window.__overtCanvas` bridge calls.
    cap: String,
    views: Mutex<HashMap<String, View>>,
    loading: Mutex<HashMap<String, bool>>,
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

/// What a page in the Canvas may use of the computer.
fn page_permission(kind: PermissionKind) -> PermissionResponse {
    match kind {
        PermissionKind::Camera | PermissionKind::Microphone | PermissionKind::DisplayCapture => PermissionResponse::Deny,
        _ => PermissionResponse::Default,
    }
}

/// The shortcuts a page hands back to Studio (`STUDIO_KEYS` in canvas.js, src/canvas/pageKeys.ts), all
/// with ⌘ or Ctrl. Each only moves around or opens something: never Enter, nor ⌘. (stops the agent).
const PAGE_KEYS: [&str; 17] = ["k", "n", "o", "\\", ",", "p", "r", "t", "w", "[", "]", "l", "-", "_", "=", "+", "0"];

/// A key pressed in a page, if Studio answers to it: one of `PAGE_KEYS` with its modifier, or a plain
/// Escape (which Studio only uses to leave the expanded Canvas).
fn page_key(m: &Value) -> Option<Value> {
    let key = m.get("key").and_then(Value::as_str)?;
    let on = |k: &str| m.get(k).and_then(Value::as_bool).unwrap_or(false);
    let (meta, ctrl, shift, alt) = (on("meta"), on("ctrl"), on("shift"), on("alt"));
    if alt {
        return None;
    }
    let known = if meta || ctrl { PAGE_KEYS.contains(&key.to_ascii_lowercase().as_str()) } else { key == "Escape" && !shift };
    known.then(|| json!({ "type": "page-key", "key": key, "meta": meta, "ctrl": ctrl, "shift": shift, "alt": false }))
}

/// What Studio is told of a page's message: known kinds and their own fields only. `here`: the page's
/// address, as the browser has it.
fn page_event(m: &Value, here: &str) -> Option<Value> {
    let text = |k: &str| m.get(k).and_then(Value::as_str).unwrap_or("");
    match text("type") {
        "key" => page_key(m),
        "point" => m.get("info").filter(|i| i.is_object()).map(|i| json!({ "type": "page-point", "info": i })),
        "point-cancel" => Some(json!({ "type": "page-point-cancel" })),
        // A page moves itself (pushState) only within its own site: it cannot name another in the address bar.
        "nav" => {
            let (to, at) = (url::Url::parse(text("url")).ok()?, url::Url::parse(here).ok()?);
            (to.origin() == at.origin()).then(|| json!({ "type": "page-nav", "url": to.as_str(), "title": text("title") }))
        }
        "focus" => Some(json!({ "type": "page-focus" })),
        "error" => Some(json!({ "type": "page-error", "text": text("text") })),
        _ => None,
    }
}

fn accept_page_event(m: &Value, here: &str, picking: bool) -> Option<Value> {
    let out = page_event(m, here)?;
    if out.get("type").and_then(Value::as_str) == Some("page-point") && !picking {
        return None;
    }
    Some(out)
}

fn parse_drained_messages(v: Value) -> Vec<Value> {
    match v {
        Value::String(raw) => match serde_json::from_str::<Value>(&raw) {
            Ok(Value::Array(msgs)) => msgs,
            _ => Vec::new(),
        },
        _ => Vec::new(),
    }
}

fn method_call_script(cap: &str, method: &str, arg: &Value) -> String {
    format!(
        "(function(){{var c=window.__overtCanvas;if(c&&typeof c.__eval==='function')c.__eval({},function(){{return c.{}({});}});}})()",
        json!(cap),
        method,
        arg
    )
}

fn call_canvas_method(wv: &Webview, cap: &str, method: &str, arg: &Value) -> std::result::Result<(), tauri::Error> {
    wv.eval(method_call_script(cap, method, arg))
}

impl Canvas {
    pub fn new(events: broadcast::Sender<Value>) -> Self {
        let random_hex = || {
            use rand::RngCore;
            let mut b = [0u8; 18];
            rand::thread_rng().fill_bytes(&mut b);
            hex::encode(b)
        };
        let key = random_hex();
        let cap = random_hex();
        Self {
            key,
            cap,
            views: Mutex::new(HashMap::new()),
            loading: Mutex::new(HashMap::new()),
            events,
            seen: Mutex::new(VecDeque::new()),
        }
    }

    fn set_loading(&self, id: &str, loading: bool) {
        if let Ok(mut map) = self.loading.lock() {
            map.insert(id.to_string(), loading);
        }
    }

    #[cfg(any(target_os = "windows", test))]
    fn is_loading(&self, id: &str) -> bool {
        self.loading.lock().ok().and_then(|m| m.get(id).copied()).unwrap_or(false)
    }

    fn on_page_load_event(&self, id: &str, event: PageLoadEvent) {
        self.set_loading(id, matches!(event, PageLoadEvent::Started));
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
            &json!({ "id": id, "key": self.key, "cap": self.cap, "post": format!("{}/__canvas/msg", st.origin()), "root": st.active().and_then(|c| c.active_workspace_dir()).map(|d| format!("{}/", d.replace('\\', "/").trim_end_matches('/'))) }).to_string(),
        );
        let canvas_id = id.to_string();
        let (st_nav, st_new, st_load, st_title) = (st.clone(), st.clone(), st.clone(), st.clone());
        let (id_new, id_load, id_title) = (canvas_id.clone(), canvas_id.clone(), canvas_id.clone());
        let downloads = st.app.path().download_dir().ok();
        let builder = WebviewBuilder::new(label_of(id), WebviewUrl::External(target))
            .initialization_script(script)
            .devtools(true)
            .browser_accelerator_keys(false)
            .profile_identifier(PROFILE)
            .focused(false)
            // A page never gets the camera or the microphone: macOS would answer with the permission
            // the person gave Studio itself (dictation), without asking them.
            .on_permission_request(|_wv, kind| page_permission(kind))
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
                st_load.canvas.on_page_load_event(&id_load, payload.event());
                let finished = matches!(payload.event(), PageLoadEvent::Finished);
                st_load.canvas.emit(json!({ "type": "load", "canvas": id_load, "url": payload.url().as_str(), "finished": finished }));
                if finished {
                    let (theme, picking) = st_load
                        .canvas
                        .views
                        .lock()
                        .ok()
                        .and_then(|v| v.get(&id_load).map(|x| (x.theme.clone(), x.picking)))
                        .unwrap_or((None, false));
                    if let Some(t) = theme {
                        let _ = call_canvas_method(&wv, &st_load.canvas.cap, "theme", &json!(t));
                    }
                    if picking {
                        let _ = call_canvas_method(&wv, &st_load.canvas.cap, "pick", &json!(true));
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
            let _ = webview.with_webview(|pw| unsafe {
                crate::webkit::set_inspectable(pw.inner());
                crate::webkit::show_dialogs(pw.inner());
            });
        }
        #[cfg(target_os = "windows")]
        let visible_flag = {
            let visible_flag = Arc::new(AtomicBool::new(visible));
            let vis_cb = visible_flag.clone();
            let app_handle = st.app.clone();
            let _ = webview.with_webview(move |pw| {
                crate::webview2::setup_dialogs(&pw.controller(), app_handle, vis_cb);
            });
            visible_flag
        };
        self.set_loading(&canvas_id, false);
        if let Ok(mut v) = self.views.lock() {
            v.insert(
                canvas_id,
                View {
                    webview,
                    visible,
                    #[cfg(target_os = "windows")]
                    visible_flag,
                    bounds,
                    theme: None,
                    picking: false,
                    last: ViewState::default(),
                    zoom: 1.0,
                    mobile: false,
                },
            );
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
            #[cfg(target_os = "windows")]
            v.visible_flag.store(visible, Ordering::Release);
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
                    #[cfg(target_os = "windows")]
                    v.visible_flag.store(false, Ordering::Release);
                }
            }
        }
    }

    pub fn close(&self, id: &str) {
        let v = self.views.lock().ok().and_then(|mut v| v.remove(id));
        if let Ok(mut map) = self.loading.lock() {
            map.remove(id);
        }
        if let Some(v) = v {
            #[cfg(target_os = "windows")]
            let _ = v.webview.with_webview(|pw| crate::webview2::clear_dialogs(&pw.controller()));
            let _ = v.webview.close();
        }
        self.emit(json!({ "type": "closed", "canvas": id }));
    }

    pub fn close_all(&self) {
        let all: Vec<View> = self.views.lock().map(|mut v| v.drain().map(|(_, x)| x).collect()).unwrap_or_default();
        if let Ok(mut map) = self.loading.lock() {
            map.clear();
        }
        for v in all {
            #[cfg(target_os = "windows")]
            let _ = v.webview.with_webview(|pw| crate::webview2::clear_dialogs(&pw.controller()));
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
        #[cfg(target_os = "windows")]
        {
            wv.with_webview(move |pw| {
                let _ = crate::webview2::go(&pw.controller(), back);
            })
            .map_err(|e| e.to_string())
        }
        #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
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
        #[cfg(target_os = "windows")]
        {
            let _ = hard;
            wv.with_webview(move |pw| {
                let _ = crate::webview2::reload(&pw.controller());
            })
            .map_err(|e| e.to_string())
        }
        #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
        {
            let _ = hard;
            wv.reload().map_err(|e| e.to_string())
        }
    }

    pub fn stop(&self, id: &str) -> Result<()> {
        let wv = self.webview(id)?;
        self.set_loading(id, false);
        #[cfg(target_os = "macos")]
        {
            wv.with_webview(|pw| unsafe { crate::webkit::stop(pw.inner()) }).map_err(|e| e.to_string())
        }
        #[cfg(target_os = "windows")]
        {
            wv.with_webview(|pw| {
                let _ = crate::webview2::stop(&pw.controller());
            })
            .map_err(|e| e.to_string())
        }
        #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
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
        #[cfg(target_os = "windows")]
        {
            wv.with_webview(move |pw| {
                let _ = crate::webview2::set_user_agent(&pw.controller(), mobile.then_some(MOBILE_UA));
            })
            .map_err(|e| e.to_string())
        }
        #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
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
        #[cfg(target_os = "windows")]
        {
            let dark = theme.as_deref().map(|t| t == "dark");
            let _ = wv.with_webview(move |pw| {
                let _ = crate::webview2::set_dark(&pw.controller(), dark);
            });
        }
        if let Some(t) = theme {
            let _ = call_canvas_method(&wv, &self.cap, "theme", &json!(t));
        }
        Ok(())
    }

    /// Enables or disables Studio's Point-to-Ask mode for a view.
    pub fn set_picking(&self, id: &str, picking: bool) -> Result<()> {
        let wv = self.webview(id)?;
        if let Ok(mut v) = self.views.lock() {
            if let Some(x) = v.get_mut(id) {
                x.picking = picking;
            }
        }
        call_canvas_method(&wv, &self.cap, "pick", &json!(picking)).map_err(|e| e.to_string())
    }

    pub fn devtools(&self, id: &str) -> Result<()> {
        let wv = self.webview(id)?;
        #[cfg(target_os = "macos")]
        {
            wv.with_webview(|pw| unsafe { crate::webkit::show_inspector(pw.inner()) }).map_err(|e| e.to_string())
        }
        #[cfg(target_os = "windows")]
        {
            wv.with_webview(|pw| {
                let _ = crate::webview2::show_inspector(&pw.controller());
            })
            .map_err(|e| e.to_string())
        }
        #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
        {
            let _ = wv;
            Err("The inspector is not available on this platform yet.".into())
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
                let _ = tx.send(ViewState { url: s.url, committed: s.committed, title: s.title, loading: s.loading, progress: s.progress, can_back: s.can_back, can_forward: s.can_forward });
            })
            .map_err(|e| e.to_string())?;
            tokio::time::timeout(Duration::from_secs(3), rx).await.map_err(|_| "The browser did not answer.".to_string())?.map_err(|_| "The browser did not answer.".to_string())
        }
        #[cfg(target_os = "windows")]
        {
            let loading = self.is_loading(id);
            let (tx, rx) = oneshot::channel();
            wv.with_webview(move |pw| {
                let s = crate::webview2::state(&pw.controller(), loading);
                let _ = tx.send(ViewState {
                    url: s.url,
                    committed: s.committed,
                    title: s.title,
                    loading: s.loading,
                    progress: s.progress,
                    can_back: s.can_back,
                    can_forward: s.can_forward,
                });
            })
            .map_err(|e| e.to_string())?;
            tokio::time::timeout(Duration::from_secs(3), rx)
                .await
                .map_err(|_| "The browser did not answer.".to_string())?
                .map_err(|_| "The browser did not answer.".to_string())
        }
        #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
        {
            let url = wv.url().map(|u| u.to_string()).unwrap_or_default();
            let last = self.views.lock().ok().and_then(|v| v.get(id).map(|x| x.last.clone())).unwrap_or_default();
            Ok(ViewState { committed: url.clone(), url, can_back: true, can_forward: true, ..last })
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
                    if let Ok(val) = st.canvas.eval(&id, "window.__overtCanvas ? window.__overtCanvas.drain() : null", Duration::from_millis(800)).await {
                        for m in parse_drained_messages(val) {
                            st.canvas.message(m);
                        }
                    }
                }
            }
        }
    }

    /// A message a page posted (a key, a pick, a move): once each, onto the events stream. Both ways
    /// in (`/__canvas/msg` and `drain`) end here, and a hostile page can forge either.
    pub fn message(&self, m: Value) {
        let Some(canvas) = m.get("canvas").and_then(Value::as_str).map(str::to_string) else { return };
        let Some((here, picking)) = self.views.lock().ok().and_then(|v| v.get(&canvas).map(|x| (x.last.url.clone(), x.picking))) else { return };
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
        if let Some(mut out) = accept_page_event(&m, &here, picking) {
            if matches!(out.get("type").and_then(Value::as_str), Some("page-point" | "page-point-cancel")) {
                if let Ok(mut v) = self.views.lock() {
                    if let Some(view) = v.get_mut(&canvas) {
                        view.picking = false;
                    }
                }
            }
            out["canvas"] = json!(canvas);
            self.emit(out);
        }
    }

    /// Runs a script in the page and gives its value (JSON). Exceptions come back as errors.
    pub async fn eval(&self, id: &str, expr: &str, timeout: Duration) -> Result<Value> {
        let wv = self.webview(id)?;
        eval_in_with_cap(&wv, expr, timeout, Some(&self.cap)).await
    }

    /// As `eval`, only while the page is on `origin`: a page that moved is neither read nor touched.
    pub async fn eval_on(&self, id: &str, origin: &str, expr: &str, timeout: Duration) -> Result<Value> {
        self.eval(id, &only_on(origin, expr), timeout).await
    }

    /// As `screenshot`, only while the page is on `origin`, before and after.
    pub async fn screenshot_on(&self, id: &str, origin: &str, max_width: Option<f64>, quality: f64) -> Result<Vec<u8>> {
        self.is_on(id, origin).await?;
        let shot = self.screenshot(id, max_width, quality).await?;
        self.is_on(id, origin).await?;
        Ok(shot)
    }

    async fn is_on(&self, id: &str, origin: &str) -> Result<()> {
        let here = self.read_state(id).await?.committed;
        (origin_of(&here) == origin).then_some(()).ok_or_else(|| MOVED.to_string())
    }

    /// Runs an async function body in the page (`await` and `return` allowed) and waits for it.
    pub async fn run(&self, id: &str, body: &str, timeout: Duration) -> Result<Value> {
        #[cfg(target_os = "macos")]
        if !crate::webkit::is_function_body(body) {
            return Err("The script has a syntax error: send the body of an async function.".into());
        }
        #[cfg(target_os = "windows")]
        {
            let wv = self.webview(id)?;
            let body_owned = body.to_string();
            let (tx, rx) = oneshot::channel();
            wv.with_webview(move |pw| {
                crate::webview2::check_function_body(
                    &pw.controller(),
                    &body_owned,
                    Box::new(move |r| {
                        let _ = tx.send(r);
                    }),
                );
            })
            .map_err(|e| e.to_string())?;
            let valid = tokio::time::timeout(Duration::from_secs(4), rx)
                .await
                .map_err(|_| "The page is still loading: try again in a moment.".to_string())?
                .map_err(|_| "The page is still loading: try again in a moment.".to_string())??;
            if !valid {
                return Err("The script has a syntax error: send the body of an async function.".into());
            }
        }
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
        #[cfg(target_os = "windows")]
        {
            let (visible, bounds) = {
                let views = self.views.lock().map_err(|_| "busy".to_string())?;
                let v = views.get(id).ok_or_else(|| format!("No canvas {id}."))?;
                (v.visible, v.bounds)
            };
            if !visible || bounds.w < 1.0 || bounds.h < 1.0 {
                return Err("The Canvas is hidden or has no size.".into());
            }
            let dpr = wv.window().scale_factor().unwrap_or(1.0).max(1.0);
            let (tx, rx) = oneshot::channel();
            wv.with_webview(move |pw| {
                crate::webview2::snapshot(
                    &pw.controller(),
                    bounds.w,
                    bounds.h,
                    dpr,
                    max_width,
                    quality,
                    Box::new(move |r| {
                        let _ = tx.send(r);
                    }),
                )
            })
            .map_err(|e| e.to_string())?;
            tokio::time::timeout(Duration::from_secs(8), rx)
                .await
                .map_err(|_| "The picture took too long.".to_string())?
                .map_err(|_| "No picture came back.".to_string())?
        }
        #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
        {
            let _ = (wv, max_width, quality);
            Err("Pictures of the Canvas are not available on this platform yet.".into())
        }
    }

    pub fn webview_bounds(&self, id: &str) -> Result<Bounds> {
        self.views.lock().map_err(|_| "busy".to_string())?.get(id).map(|v| v.bounds).ok_or_else(|| format!("No canvas {id}."))
    }
}

fn state_event(id: &str, s: &ViewState) -> Value {
    json!({ "type": "state", "canvas": id, "url": s.url, "title": s.title, "loading": s.loading, "progress": s.progress, "canBack": s.can_back, "canForward": s.can_forward })
}

/// What a tool says when the page is no longer the one it was allowed on.
pub const MOVED: &str = "The Canvas moved to another page, so nothing was done there. Look at the page again first.";

/// An address's origin, as the page itself names it in `location.origin`.
pub fn origin_of(url: &str) -> String {
    url::Url::parse(url).map(|u| u.origin().ascii_serialization()).unwrap_or_else(|_| "null".into())
}

/// `expr`, evaluated only when the page it runs in is on `origin`. The page answers for itself, in the
/// same run, so nothing can move in between; and no script can replace `window.location`.
fn only_on(origin: &str, expr: &str) -> String {
    format!("(function(){{if(window.location.origin!=={})throw new Error({});return ({expr});}})()", json!(origin), json!(MOVED))
}

fn eval_wrapper(expr: &str, cap: Option<&str>) -> String {
    if let Some(cap) = cap {
        format!(
            "(function(){{var c=window.__overtCanvas;if(c&&typeof c.__eval==='function')return c.__eval({},function(){{return ({expr});}});try{{var __v=({expr});return JSON.stringify({{__proto__:null,ok:true,value:__v===undefined?null:__v}});}}catch(e){{return JSON.stringify({{__proto__:null,ok:false,error:String(e&&e.message||e)}});}}}})()",
            json!(cap)
        )
    } else {
        format!("(function(){{try{{var __v=({expr});return JSON.stringify({{ok:true,value:__v===undefined?null:__v}});}}catch(e){{return JSON.stringify({{ok:false,error:String(e&&e.message||e)}});}}}})()")
    }
}

/// An expression's value in a page (JSON), or the error it threw.
#[cfg(debug_assertions)]
pub async fn eval_in(wv: &Webview, expr: &str, timeout: Duration) -> Result<Value> {
    eval_in_with_cap(wv, expr, timeout, None).await
}

async fn eval_in_with_cap(wv: &Webview, expr: &str, timeout: Duration, cap: Option<&str>) -> Result<Value> {
    let js = eval_wrapper(expr, cap);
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

#[cfg(test)]
mod tests {
    use super::*;

    fn key(k: &str, meta: bool, alt: bool) -> Option<Value> {
        page_event(&json!({ "type": "key", "key": k, "meta": meta, "alt": alt }), "http://127.0.0.1:4321/")
    }

    #[test]
    fn a_script_for_one_origin_checks_it_before_anything_else() {
        assert_eq!(origin_of("http://127.0.0.1:47824/entries?t=a#b"), "http://127.0.0.1:47824");
        assert_eq!(origin_of("https://Example.com:443/a"), "https://example.com");
        assert_eq!((origin_of("about:blank"), origin_of("")), ("null".to_string(), "null".to_string()));
        let js = only_on("http://localhost:4321", "act()");
        let (check, act) = (js.find("window.location.origin!==\"http://localhost:4321\")throw").unwrap(), js.find("act()").unwrap());
        assert!(check < act);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_script_cannot_leave_the_function_it_is_put_in() {
        use crate::webkit::is_function_body;
        for fine in ["return 1", "const a = await f(); return `${a}` // done", "for (const x of [1]) { if (x) return {x} }", "", "return /}/.test('}')"] {
            assert!(is_function_body(fine), "{fine}");
        }
        for out in [
            "}); act(); (async function(){",
            "}, act(), async function(){",
            "}, x: act(), async g(){",
            "} act(); async function g(){",
            "} (act()), async function(){",
            "} [act().x] = async function(){",
            "} /act()/, async function(){",
            "return (",
            "/*",
        ] {
            assert!(!is_function_body(out), "{out}");
        }
    }

    #[test]
    fn a_page_can_only_send_studio_safe_shortcuts() {
        for k in PAGE_KEYS {
            assert!(key(k, true, false).is_some(), "{k}");
            assert!(key(k, false, false).is_none(), "{k} without its modifier");
            assert!(key(k, true, true).is_none(), "{k} with alt");
        }
        assert!(key("K", true, false).is_some());
        for k in ["Enter", "Escape", "NumpadEnter", " ", ".", "1", "f", "s", "Backspace", "", "kk"] {
            assert!(key(k, true, false).is_none(), "{k:?} with \u{2318}");
        }
        for k in ["Enter", "1", "?", "Tab"] {
            assert!(key(k, false, false).is_none(), "{k:?}");
        }
        assert!(key("Escape", false, false).is_some());
        assert!(page_key(&json!({ "key": "Escape", "shift": true })).is_none());
    }

    #[test]
    fn both_ways_in_pass_through_the_same_check() {
        // A forged message carries fields of its own: only the known ones go on.
        let out = page_event(&json!({ "type": "key", "key": "k", "meta": true, "k": "secret", "code": "Enter", "extra": 1 }), "").unwrap();
        assert_eq!(out, json!({ "type": "page-key", "key": "k", "meta": true, "ctrl": false, "shift": false, "alt": false }));
        for forged in [json!({ "type": "menu-action", "action": "publish" }), json!({ "type": "update" }), json!({ "type": "point" }), json!({ "type": "point", "info": "x" }), json!({})] {
            assert!(page_event(&forged, "http://127.0.0.1:4321/").is_none(), "{forged}");
        }
    }

    #[test]
    fn a_page_cannot_claim_another_sites_address() {
        let nav = |to: &str| page_event(&json!({ "type": "nav", "url": to, "title": "T" }), "http://127.0.0.1:4321/a");
        assert_eq!(nav("http://127.0.0.1:4321/b?x=1#y").unwrap()["url"], "http://127.0.0.1:4321/b?x=1#y");
        assert!(nav("https://bank.example/").is_none());
        assert!(nav("http://127.0.0.1:47824/").is_none());
        assert!(nav("not an address").is_none());
    }

    #[test]
    fn pages_never_get_the_camera_or_the_microphone() {
        for k in [PermissionKind::Camera, PermissionKind::Microphone, PermissionKind::DisplayCapture] {
            assert!(matches!(page_permission(k), PermissionResponse::Deny));
        }
    }

    #[test]
    fn cap_token_gates_eval_wrapper_and_internal_method_calls() {
        let (tx, _rx) = broadcast::channel(8);
        let c = Canvas::new(tx);
        assert!(!c.cap.is_empty());
        assert_ne!(c.cap, c.key);

        let wrapped = eval_wrapper("window.__overtCanvas.drain()", Some(&c.cap));
        assert!(wrapped.contains("c.__eval("));
        assert!(wrapped.contains(&c.cap));

        let plain = eval_wrapper("1+1", None);
        assert!(!plain.contains("__eval"));

        let pick_js = method_call_script(&c.cap, "pick", &json!(true));
        assert!(pick_js.contains("c.__eval("));
        assert!(pick_js.contains("c.pick(true)"));

        let theme_js = method_call_script(&c.cap, "theme", &json!("dark"));
        assert!(theme_js.contains("c.theme(\"dark\")"));

        assert!(c.set_picking("missing", true).is_err());
    }

    #[test]
    fn point_events_require_active_picking_and_drained_json_strings_are_parsed() {
        let point = json!({ "type": "point", "info": { "selector": "h1", "note": "change this" } });
        assert!(accept_page_event(&point, "http://127.0.0.1:4321/", false).is_none());
        let accepted = accept_page_event(&point, "http://127.0.0.1:4321/", true).unwrap();
        assert_eq!(accepted["type"], "page-point");
        assert_eq!(accepted["info"]["note"], "change this");

        let parsed = parse_drained_messages(json!(r#"[{"type":"point","info":{"note":"a"}},{"type":"key","key":"k","meta":true}]"#));
        assert_eq!(parsed.len(), 2);
        assert!(parse_drained_messages(Value::Null).is_empty());
        // Raw arrays (as a tampered JSON.stringify might try to pass) are ignored by parse_drained_messages.
        assert!(parse_drained_messages(json!([{ "type": "point" }])).is_empty());
    }

    #[test]
    fn loading_state_tracks_started_finished_and_stop() {
        let (tx, _rx) = broadcast::channel(8);
        let c = Canvas::new(tx);
        assert!(!c.is_loading("tab1"));

        c.on_page_load_event("tab1", PageLoadEvent::Started);
        assert!(c.is_loading("tab1"));

        c.on_page_load_event("tab1", PageLoadEvent::Finished);
        assert!(!c.is_loading("tab1"));

        c.on_page_load_event("tab1", PageLoadEvent::Started);
        assert!(c.is_loading("tab1"));
        c.set_loading("tab1", false);
        assert!(!c.is_loading("tab1"));
    }
}
