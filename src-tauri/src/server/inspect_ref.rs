//! Ephemeral, isolated read-only WebView reference inspector.
//!
//! Opens a public `http(s)` URL in a non-persistent (`incognito`), off-screen, non-activating
//! WebView window with no Tauri IPC capabilities and no `canvas.js` privilege bridge, captures
//! Desktop (1440x900) and Mobile (390x844) top/mid JPEG screenshots, and extracts computed
//! design tokens (typography, colors, radii, layout cadence, transitions/animations).

use super::webfetch;
use crate::state::AppState;
use axum::http::StatusCode;
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::webview::{NewWindowResponse, PageLoadEvent, PermissionResponse};
use tauri::{LogicalSize, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tokio::sync::Notify;
use url::Url;

const INSPECT_TIMEOUT: Duration = Duration::from_secs(18);
const DNS_NAV_TIMEOUT: Duration = Duration::from_millis(300);
const DESKTOP_SIZE: (f64, f64) = (1440.0, 900.0);
const MOBILE_SIZE: (f64, f64) = (390.0, 844.0);
const DESKTOP_SHOT_MAX_WIDTH: f64 = 1280.0;
const MOBILE_SHOT_MAX_WIDTH: f64 = 420.0;
const JPEG_QUALITY: f64 = 0.72;

static NEXT_INSPECT_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectRefRequest {
    pub url: String,
    #[serde(default)]
    pub viewports: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectRefScreenshot {
    pub viewport: String,
    pub position: String,
    pub mime_type: String,
    pub data_base64: String,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectRefResult {
    pub ok: bool,
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub final_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tokens: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub screenshots: Option<Vec<InspectRefScreenshot>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct BlockedOrigin {
    scheme: String,
    host: String,
    port: u16,
}

#[derive(Debug, Clone, Default)]
pub(crate) struct OriginGuard {
    origins: Vec<BlockedOrigin>,
}

impl OriginGuard {
    fn from_state(st: &AppState) -> Self {
        let mut raw_urls = vec![st.origin(), st.preview_url()];
        let admin_port = st.admin_port();
        if admin_port > 0 {
            raw_urls.push(format!("http://127.0.0.1:{admin_port}"));
        }
        if let Some(dev_url) = st.dev.status().url {
            raw_urls.push(dev_url);
        }
        if let Some(conn) = st.active() {
            if let Some(core_url) = conn.core_url {
                raw_urls.push(core_url);
            }
            if let Some(admin_url) = conn.admin_url {
                raw_urls.push(admin_url);
            }
        }
        Self::from_urls(&raw_urls)
    }

    pub(crate) fn from_urls(urls: &[String]) -> Self {
        let mut origins = Vec::new();
        for raw in urls {
            let Ok(u) = Url::parse(raw.trim()) else { continue };
            let Some(host) = webfetch::clean_host(&u) else { continue };
            let Some(port) = u.port_or_known_default() else { continue };
            origins.push(BlockedOrigin {
                scheme: u.scheme().to_ascii_lowercase(),
                host: normalize_loopback_host(&host),
                port,
            });
        }
        Self { origins }
    }

    pub(crate) fn is_blocked(&self, u: &Url) -> bool {
        let Some(host) = webfetch::clean_host(u) else {
            return true;
        };
        let norm_host = normalize_loopback_host(&host);
        if norm_host == "localhost" {
            return true;
        }
        let scheme = u.scheme().to_ascii_lowercase();
        let Some(port) = u.port_or_known_default() else {
            return true;
        };
        self.origins
            .iter()
            .any(|b| b.scheme == scheme && b.host == norm_host && b.port == port)
    }
}

fn normalize_loopback_host(host: &str) -> String {
    let clean = host.trim().trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase();
    if clean == "localhost" {
        return "localhost".to_string();
    }
    if let Ok(ip) = clean.parse::<IpAddr>() {
        let is_loopback = match ip {
            IpAddr::V4(v) => v.is_loopback(),
            IpAddr::V6(v) => {
                v.is_loopback()
                    || v.to_ipv4_mapped().is_some_and(|v4| v4.is_loopback())
                    || v.to_ipv4().is_some_and(|v4| v4.is_loopback())
            }
        };
        if is_loopback {
            return "localhost".to_string();
        }
    }
    clean
}

pub(crate) fn validate_url_syntax_and_origin(u: &Url, guard: &OriginGuard) -> Result<(String, u16), (StatusCode, String)> {
    if !matches!(u.scheme(), "http" | "https") {
        return Err((StatusCode::BAD_REQUEST, "Only http(s) URLs are allowed.".into()));
    }
    let host = webfetch::clean_host(u).ok_or_else(|| (StatusCode::BAD_REQUEST, "Invalid URL.".to_string()))?;
    if guard.is_blocked(u) || webfetch::is_blocked_hostname(&host) {
        return Err((StatusCode::FORBIDDEN, "Blocked local or non-public reference URL.".into()));
    }
    if let Ok(ip) = host.parse::<IpAddr>() {
        if webfetch::is_blocked_ip(ip) {
            return Err((StatusCode::FORBIDDEN, "Blocked non-public target address.".into()));
        }
    }
    let port = u.port_or_known_default().unwrap_or(443);
    Ok((host, port))
}

/// Synchronous, bounded-timeout URL validation suitable for `WebviewWindowBuilder::on_navigation`
/// on the main UI thread: fails closed on any non-http(s) scheme, local/admin origin, private IP,
/// unresolved host, or slow DNS lookup.
pub(crate) fn allow_navigation_sync(
    u: &Url,
    guard: &OriginGuard,
    dns_cache: &Arc<Mutex<HashMap<(String, u16), bool>>>,
) -> bool {
    let Ok((host, port)) = validate_url_syntax_and_origin(u, guard) else {
        return false;
    };
    if let Ok(ip) = host.parse::<IpAddr>() {
        return !webfetch::is_blocked_ip(ip);
    }
    let key = (host.to_ascii_lowercase(), port);
    if let Ok(cache) = dns_cache.lock() {
        if let Some(&allowed) = cache.get(&key) {
            return allowed;
        }
    }
    let host_lookup = host.clone();
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    std::thread::spawn(move || {
        let allowed = match (host_lookup.as_str(), port).to_socket_addrs() {
            Ok(iter) => {
                let addrs: Vec<_> = iter.collect();
                !addrs.is_empty() && !addrs.iter().any(|a| webfetch::is_blocked_ip(a.ip()))
            }
            Err(_) => false,
        };
        let _ = tx.send(allowed);
    });
    let allowed = rx.recv_timeout(DNS_NAV_TIMEOUT).unwrap_or(false);
    if let Ok(mut cache) = dns_cache.lock() {
        if cache.len() < 128 {
            cache.insert(key, allowed);
        }
    }
    allowed
}

struct WindowCleanupGuard {
    app: tauri::AppHandle,
    label: String,
    disarmed: bool,
}

impl WindowCleanupGuard {
    fn new(app: tauri::AppHandle, label: String) -> Self {
        Self {
            app,
            label,
            disarmed: false,
        }
    }

    async fn destroy_now(mut self) {
        self.disarmed = true;
        let app = self.app.clone();
        let label = self.label.clone();
        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        let tx = Mutex::new(Some(tx));
        let scheduled = self.app.run_on_main_thread(move || {
            if let Some(w) = app.get_webview_window(&label) {
                let _ = w.destroy();
            } else if let Some(w) = app.get_window(&label) {
                let _ = w.destroy();
            }
            if let Some(sender) = tx.lock().ok().and_then(|mut g| g.take()) {
                let _ = sender.send(());
            }
        });
        if scheduled.is_ok() {
            let _ = tokio::time::timeout(Duration::from_secs(2), rx).await;
        }
    }
}

impl Drop for WindowCleanupGuard {
    fn drop(&mut self) {
        if self.disarmed {
            return;
        }
        let app = self.app.clone();
        let label = self.label.clone();
        let _ = self.app.run_on_main_thread(move || {
            if let Some(w) = app.get_webview_window(&label) {
                let _ = w.destroy();
            } else if let Some(w) = app.get_window(&label) {
                let _ = w.destroy();
            }
        });
    }
}

const TOKEN_EXTRACTION_SCRIPT: &str = r#"(function(){
  try {
    var clean = function(v) { return String(v || "").replace(/\s+/g, " ").trim(); };
    var uniq = function(arr, max) {
      var out = [];
      var seen = new Set();
      for (var i = 0; i < arr.length; i++) {
        var v = clean(arr[i]);
        if (!v) continue;
        var k = v.toLowerCase();
        if (!seen.has(k)) { seen.add(k); out.push(v); }
        if (max && out.length >= max) break;
      }
      return out;
    };
    var isRealColor = function(c) {
      if (!c) return false;
      var s = clean(c).toLowerCase();
      return s !== "transparent" && s !== "rgba(0, 0, 0, 0)" && s !== "none" && s !== "initial" && s !== "inherit";
    };
    var pickStyle = function(el) {
      if (!el) return null;
      var cs = getComputedStyle(el);
      return {
        fontFamily: clean(cs.fontFamily),
        fontSize: cs.fontSize,
        fontWeight: cs.fontWeight,
        lineHeight: cs.lineHeight,
        letterSpacing: cs.letterSpacing,
        color: cs.color,
        backgroundColor: cs.backgroundColor,
        borderColor: cs.borderColor,
        borderRadius: cs.borderRadius,
        padding: cs.padding
      };
    };

    var primaryBtn = document.querySelector('a[class*="btn"], a[class*="button"], button[class*="primary"], main a[href]:not([class*="logo"]), header a[class*="cta"], button, [role="button"]');
    var typography = {
      body: pickStyle(document.body),
      h1: pickStyle(document.querySelector("h1")),
      h2: pickStyle(document.querySelector("h2")),
      h3: pickStyle(document.querySelector("h3")),
      nav: pickStyle(document.querySelector("header nav a, nav a, header a")),
      button: pickStyle(primaryBtn)
    };

    var loadedFonts = [];
    if (document.fonts && typeof document.fonts.forEach === "function") {
      document.fonts.forEach(function(f) {
        if (f.status === "loaded" || loadedFonts.length < 30) {
          loadedFonts.push({
            family: clean(f.family).replace(/^["']|["']$/g, ""),
            weight: String(f.weight || ""),
            style: String(f.style || ""),
            status: String(f.status || "")
          });
        }
      });
    }

    var backgrounds = [], inks = [], accents = [], borders = [], radii = [];
    var sampleEls = document.querySelectorAll("body, main, header, nav, footer, section, article, aside, button, a, input, [class*='card'], [class*='btn']");
    var limit = Math.min(sampleEls.length, 140);
    for (var i = 0; i < limit; i++) {
      var el = sampleEls[i];
      var cs = getComputedStyle(el);
      if (isRealColor(cs.backgroundColor)) backgrounds.push(cs.backgroundColor);
      if (isRealColor(cs.color)) {
        if (el.tagName === "A" || el.tagName === "BUTTON") accents.push(cs.color);
        else inks.push(cs.color);
      }
      if (parseFloat(cs.borderTopWidth) > 0 && isRealColor(cs.borderTopColor)) borders.push(cs.borderTopColor);
      if (cs.borderRadius && cs.borderRadius !== "0px") radii.push(cs.borderRadius);
      if (cs.accentColor && cs.accentColor !== "auto" && isRealColor(cs.accentColor)) accents.push(cs.accentColor);
    }

    var cssVars = {};
    var rootStyle = getComputedStyle(document.documentElement);
    var colorRx = /^(?:#[0-9a-f]{3,8}|(?:rgb|rgba|hsl|hsla|oklch|oklab|color-mix)\()/i;
    for (var si = 0; si < document.styleSheets.length; si++) {
      try {
        var rules = document.styleSheets[si].cssRules;
        if (!rules) continue;
        for (var ri = 0; ri < rules.length; ri++) {
          var rule = rules[ri];
          if (rule.selectorText && (rule.selectorText.indexOf(":root") !== -1 || rule.selectorText === "html" || rule.selectorText === "body") && rule.style) {
            for (var pi = 0; pi < rule.style.length; pi++) {
              var prop = rule.style[pi];
              if (prop && prop.indexOf("--") === 0 && Object.keys(cssVars).length < 40) {
                var val = clean(rootStyle.getPropertyValue(prop) || rule.style.getPropertyValue(prop));
                if (colorRx.test(val)) cssVars[prop] = val;
              }
            }
          }
        }
      } catch (e) {}
    }

    var containerWidths = [];
    var containers = document.querySelectorAll("main, header > div, section > div, [class*='container'], [class*='wrapper']");
    for (var ci = 0; ci < Math.min(containers.length, 30); ci++) {
      var rect = containers[ci].getBoundingClientRect();
      if (rect.width >= 320 && rect.width <= window.innerWidth) {
        containerWidths.push(Math.round(rect.width) + "px");
      }
    }

    var sections = [];
    var secEls = document.querySelectorAll("header, main > section, main > div, section, footer");
    for (var xi = 0; xi < secEls.length && sections.length < 18; xi++) {
      var sEl = secEls[xi];
      var r = sEl.getBoundingClientRect();
      if (r.height < 40) continue;
      var scs = getComputedStyle(sEl);
      sections.push({
        tag: sEl.tagName.toLowerCase(),
        id: sEl.id || undefined,
        height: Math.round(r.height),
        backgroundColor: isRealColor(scs.backgroundColor) ? scs.backgroundColor : undefined,
        paddingTop: scs.paddingTop,
        paddingBottom: scs.paddingBottom
      });
    }

    var transitions = [], animations = [], keyframes = [];
    for (var ti = 0; ti < limit; ti++) {
      var tcs = getComputedStyle(sampleEls[ti]);
      if (tcs.transitionDuration && tcs.transitionDuration !== "0s") {
        transitions.push(clean(tcs.transitionProperty + " " + tcs.transitionDuration + " " + tcs.transitionTimingFunction));
      }
      if (tcs.animationName && tcs.animationName !== "none") {
        animations.push(clean(tcs.animationName + " " + tcs.animationDuration));
      }
    }
    for (var ksi = 0; ksi < document.styleSheets.length; ksi++) {
      try {
        var krules = document.styleSheets[ksi].cssRules;
        if (!krules) continue;
        for (var kri = 0; kri < krules.length; kri++) {
          if (krules[kri].type === CSSRule.KEYFRAMES_RULE && krules[kri].name) {
            keyframes.push(krules[kri].name);
          }
        }
      } catch (e) {}
    }

    return JSON.stringify({
      ok: true,
      finalUrl: window.location.href,
      title: document.title || "",
      tokens: {
        fonts: {
          loaded: loadedFonts.slice(0, 24),
          families: uniq(loadedFonts.map(function(f) { return f.family; }), 16)
        },
        typography: typography,
        colors: {
          backgrounds: uniq(backgrounds, 16),
          inks: uniq(inks, 16),
          accents: uniq(accents, 16),
          borders: uniq(borders, 12),
          cssVars: cssVars
        },
        radii: uniq(radii, 12),
        layout: {
          viewportWidth: window.innerWidth,
          scrollWidth: document.documentElement.scrollWidth,
          scrollHeight: document.documentElement.scrollHeight,
          containerWidths: uniq(containerWidths, 10),
          sections: sections
        },
        motion: {
          transitions: uniq(transitions, 12),
          animations: uniq(animations, 12),
          keyframes: uniq(keyframes, 16)
        }
      }
    });
  } catch (err) {
    return JSON.stringify({ ok: false, error: String(err && err.message || err) });
  }
})()"#;

async fn eval_readonly_json(wv: &WebviewWindow, expr: &str, timeout: Duration) -> Result<Value, String> {
    let wrapped = format!(
        "(function(){{try{{var __v=({expr});return JSON.stringify({{ok:true,value:__v===undefined?null:__v}});}}catch(e){{return JSON.stringify({{ok:false,error:String(e&&e.message||e)}});}}}})()"
    );
    let (tx, rx) = tokio::sync::oneshot::channel::<String>();
    let tx = Mutex::new(Some(tx));
    wv.eval_with_callback(wrapped, move |out| {
        if let Some(sender) = tx.lock().ok().and_then(|mut g| g.take()) {
            let _ = sender.send(out);
        }
    })
    .map_err(|e| e.to_string())?;
    let raw = tokio::time::timeout(timeout, rx)
        .await
        .map_err(|_| "Reference page script timed out.".to_string())?
        .map_err(|_| "Reference page did not respond.".to_string())?;
    let inner: String = serde_json::from_str(&raw).unwrap_or(raw);
    let envelope: Value = serde_json::from_str(&inner).map_err(|_| "Could not parse reference page answer.".to_string())?;
    if envelope.get("ok").and_then(Value::as_bool) != Some(true) {
        return Err(envelope
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("Reference page script failed.")
            .to_string());
    }
    Ok(envelope.get("value").cloned().unwrap_or(Value::Null))
}

async fn capture_jpeg(wv: &WebviewWindow, logical_w: f64, logical_h: f64, max_width: f64) -> Result<Vec<u8>, String> {
    #[cfg(target_os = "macos")]
    {
        let scale = wv.scale_factor().unwrap_or(2.0).max(1.0);
        let width = (logical_w * scale > max_width).then(|| (max_width / scale).floor());
        let (tx, rx) = tokio::sync::oneshot::channel();
        wv.with_webview(move |pw| unsafe {
            crate::webkit::snapshot(
                pw.inner(),
                width,
                JPEG_QUALITY,
                Box::new(move |r| {
                    let _ = tx.send(r);
                }),
            );
        })
        .map_err(|e| e.to_string())?;
        let _ = logical_h;
        tokio::time::timeout(Duration::from_secs(6), rx)
            .await
            .map_err(|_| "Snapshot timed out.".to_string())?
            .map_err(|_| "Snapshot channel closed.".to_string())?
    }
    #[cfg(target_os = "windows")]
    {
        let dpr = wv.scale_factor().unwrap_or(1.0).max(1.0);
        let (tx, rx) = tokio::sync::oneshot::channel();
        wv.with_webview(move |pw| {
            crate::webview2::snapshot(
                &pw.controller(),
                logical_w,
                logical_h,
                dpr,
                Some(max_width),
                JPEG_QUALITY,
                Box::new(move |r| {
                    let _ = tx.send(r);
                }),
            );
        })
        .map_err(|e| e.to_string())?;
        tokio::time::timeout(Duration::from_secs(6), rx)
            .await
            .map_err(|_| "Snapshot timed out.".to_string())?
            .map_err(|_| "Snapshot channel closed.".to_string())?
    }
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        let _ = (wv, logical_w, logical_h, max_width);
        Err("Reference page screenshots are not supported on this platform yet.".into())
    }
}

pub(crate) fn jpeg_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 4 || bytes[0] != 0xff || bytes[1] != 0xd8 {
        return None;
    }
    let mut i = 2usize;
    while i + 3 < bytes.len() {
        if bytes[i] != 0xff {
            i += 1;
            continue;
        }
        while i < bytes.len() && bytes[i] == 0xff {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let marker = bytes[i];
        i += 1;
        if marker == 0xd9 || marker == 0xda {
            break;
        }
        if marker == 0x00 || marker == 0x01 || (0xd0..=0xd7).contains(&marker) {
            continue;
        }
        if i + 2 > bytes.len() {
            break;
        }
        let seg_len = u16::from_be_bytes([bytes[i], bytes[i + 1]]) as usize;
        if seg_len < 2 || i + seg_len > bytes.len() {
            break;
        }
        let is_sof = matches!(
            marker,
            0xc0..=0xc3 | 0xc5..=0xc7 | 0xc9..=0xcb | 0xcd..=0xcf
        );
        if is_sof && seg_len >= 7 {
            let height = u16::from_be_bytes([bytes[i + 3], bytes[i + 4]]) as u32;
            let width = u16::from_be_bytes([bytes[i + 5], bytes[i + 6]]) as u32;
            if width > 0 && height > 0 {
                return Some((width, height));
            }
        }
        i += seg_len;
    }
    None
}

fn normalize_viewports(req_viewports: Option<&[String]>) -> Vec<&'static str> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    if let Some(list) = req_viewports {
        for raw in list {
            let v = match raw.trim().to_ascii_lowercase().as_str() {
                "desktop" => "desktop",
                "mobile" => "mobile",
                _ => continue,
            };
            if seen.insert(v) {
                out.push(v);
            }
        }
    }
    if out.is_empty() {
        out.push("desktop");
        out.push("mobile");
    }
    out
}

pub async fn inspect_reference(
    app: &tauri::AppHandle,
    st: &AppState,
    req: InspectRefRequest,
) -> Result<InspectRefResult, (StatusCode, String)> {
    let raw_url = req.url.trim().to_string();
    let parsed = Url::parse(&raw_url).map_err(|_| (StatusCode::BAD_REQUEST, "Invalid URL.".to_string()))?;
    let origin_guard = OriginGuard::from_state(st);
    let (host, port) = validate_url_syntax_and_origin(&parsed, &origin_guard)?;

    // Pre-flight async DNS validation + cache population so on_navigation never stalls the UI thread.
    let (_resolved_host, addrs) = webfetch::resolve_public_addrs(&parsed)
        .await
        .map_err(|(code, msg)| (StatusCode::from_u16(code).unwrap_or(StatusCode::FORBIDDEN), msg))?;
    let dns_cache = Arc::new(Mutex::new(HashMap::new()));
    if let Ok(mut cache) = dns_cache.lock() {
        cache.insert((host.to_ascii_lowercase(), port), !addrs.is_empty());
    }

    let viewports = normalize_viewports(req.viewports.as_deref());
    let (init_w, init_h) = if viewports[0] == "mobile" {
        MOBILE_SIZE
    } else {
        DESKTOP_SIZE
    };
    let label = format!("inspect-ref-{}", NEXT_INSPECT_ID.fetch_add(1, Ordering::Relaxed));

    let load_done = Arc::new(Notify::new());
    let loaded_once = Arc::new(AtomicBool::new(false));
    let nav_blocked = Arc::new(AtomicBool::new(false));

    let nav_guard = origin_guard.clone();
    let nav_cache = dns_cache.clone();
    let nav_blocked_cb = nav_blocked.clone();
    let load_notify = load_done.clone();
    let load_flag = loaded_once.clone();

    let app_build = app.clone();
    let label_build = label.clone();
    let target_build = parsed.clone();

    let guard = WindowCleanupGuard::new(app.clone(), label.clone());

    let window = tokio::task::spawn_blocking(move || {
        WebviewWindowBuilder::new(&app_build, &label_build, WebviewUrl::External(target_build))
            .title("")
            .incognito(true)
            .skip_taskbar(true)
            .decorations(false)
            .focused(false)
            .devtools(false)
            .inner_size(init_w, init_h)
            .position(-20000.0, -20000.0)
            .on_new_window(|_, _| NewWindowResponse::Deny)
            .on_download(|_, _| false)
            .on_permission_request(|_, _| PermissionResponse::Deny)
            .on_navigation(move |u| {
                let ok = allow_navigation_sync(u, &nav_guard, &nav_cache);
                if !ok {
                    nav_blocked_cb.store(true, Ordering::Release);
                }
                ok
            })
            .on_page_load(move |_wv, payload| {
                if matches!(payload.event(), PageLoadEvent::Finished) {
                    load_flag.store(true, Ordering::Release);
                    load_notify.notify_waiters();
                }
            })
            .build()
    })
    .await
    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("Could not start inspector task: {e}")))?
    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("Could not open isolated reference view: {e}")))?;

    #[cfg(target_os = "windows")]
    {
        let _ = window.with_webview(|pw| {
            crate::webview2::disable_dialogs(&pw.controller());
        });
    }

    let deadline = Instant::now() + INSPECT_TIMEOUT;
    let run_result = tokio::time::timeout(INSPECT_TIMEOUT, async {
        // Wait for initial PageLoadEvent::Finished (up to 10s, leaving time for captures + tokens).
        if !loaded_once.load(Ordering::Acquire) {
            let load_budget = deadline.saturating_duration_since(Instant::now()).min(Duration::from_secs(10));
            let _ = tokio::time::timeout(load_budget, load_done.notified()).await;
        }
        if nav_blocked.load(Ordering::Acquire) && !loaded_once.load(Ordering::Acquire) {
            return Err((StatusCode::FORBIDDEN, "Reference page navigated to a blocked address.".to_string()));
        }
        // Let fonts & first-paint animations settle briefly.
        tokio::time::sleep(Duration::from_millis(450)).await;

        let mut screenshots: Vec<InspectRefScreenshot> = Vec::new();
        for (idx, vp) in viewports.iter().enumerate() {
            let (w, h, max_w) = if *vp == "mobile" {
                (MOBILE_SIZE.0, MOBILE_SIZE.1, MOBILE_SHOT_MAX_WIDTH)
            } else {
                (DESKTOP_SIZE.0, DESKTOP_SIZE.1, DESKTOP_SHOT_MAX_WIDTH)
            };
            if idx > 0 || (w, h) != (init_w, init_h) {
                let _ = window.set_size(LogicalSize::new(w, h));
                tokio::time::sleep(Duration::from_millis(320)).await;
            }
            // Top capture (y = 0)
            let _ = eval_readonly_json(
                &window,
                "(function(){window.scrollTo({top:0,behavior:'instant'});return true;})()",
                Duration::from_secs(2),
            )
            .await;
            tokio::time::sleep(Duration::from_millis(180)).await;
            if let Ok(bytes) = capture_jpeg(&window, w, h, max_w).await {
                let (pw, ph) = jpeg_dimensions(&bytes).unwrap_or((w as u32, h as u32));
                screenshots.push(InspectRefScreenshot {
                    viewport: (*vp).to_string(),
                    position: "top".to_string(),
                    mime_type: "image/jpeg".to_string(),
                    data_base64: base64::engine::general_purpose::STANDARD.encode(&bytes),
                    width: pw,
                    height: ph,
                });
            }

            // Mid-page capture (~45% scroll, clamped to max scrollable height)
            let _ = eval_readonly_json(
                &window,
                "(function(){var maxY=Math.max(0,(document.documentElement.scrollHeight||0)-window.innerHeight);var y=Math.round(maxY*0.45);window.scrollTo({top:y,behavior:'instant'});return y;})()",
                Duration::from_secs(2),
            )
            .await;
            tokio::time::sleep(Duration::from_millis(380)).await;
            if let Ok(bytes) = capture_jpeg(&window, w, h, max_w).await {
                let (pw, ph) = jpeg_dimensions(&bytes).unwrap_or((w as u32, h as u32));
                screenshots.push(InspectRefScreenshot {
                    viewport: (*vp).to_string(),
                    position: "mid".to_string(),
                    mime_type: "image/jpeg".to_string(),
                    data_base64: base64::engine::general_purpose::STANDARD.encode(&bytes),
                    width: pw,
                    height: ph,
                });
            }
        }

        // Restore desktop viewport & scroll before reading final computed tokens if desktop was requested.
        if viewports.contains(&"desktop") && *viewports.last().unwrap_or(&"desktop") != "desktop" {
            let _ = window.set_size(LogicalSize::new(DESKTOP_SIZE.0, DESKTOP_SIZE.1));
            tokio::time::sleep(Duration::from_millis(160)).await;
        }
        let _ = eval_readonly_json(
            &window,
            "(function(){window.scrollTo({top:0,behavior:'instant'});return true;})()",
            Duration::from_secs(2),
        )
        .await;

        let remaining = deadline.saturating_duration_since(Instant::now()).min(Duration::from_secs(4));
        let token_payload = eval_readonly_json(&window, TOKEN_EXTRACTION_SCRIPT, remaining.max(Duration::from_millis(500)))
            .await
            .ok()
            .and_then(|v| match v {
                Value::String(s) => serde_json::from_str::<Value>(&s).ok(),
                other => Some(other),
            });

        let final_url = token_payload
            .as_ref()
            .and_then(|v| v.get("finalUrl").and_then(Value::as_str))
            .map(str::to_string)
            .or_else(|| window.url().ok().map(|u| u.to_string()));
        let title = token_payload
            .as_ref()
            .and_then(|v| v.get("title").and_then(Value::as_str))
            .map(str::to_string);
        let tokens = token_payload
            .as_ref()
            .and_then(|v| v.get("tokens").cloned());

        Ok(InspectRefResult {
            ok: !screenshots.is_empty() || tokens.is_some(),
            url: parsed.to_string(),
            final_url,
            title,
            error: if screenshots.is_empty() && tokens.is_none() {
                Some("The reference page did not render any inspectable content.".into())
            } else {
                None
            },
            tokens,
            screenshots: (!screenshots.is_empty()).then_some(screenshots),
        })
    })
    .await;

    guard.destroy_now().await;

    match run_result {
        Ok(Ok(res)) => Ok(res),
        Ok(Err(err)) => Err(err),
        Err(_) => Ok(InspectRefResult {
            ok: false,
            url: parsed.to_string(),
            final_url: None,
            title: None,
            error: Some("Inspecting the reference page timed out after 18 seconds.".into()),
            tokens: None,
            screenshots: None,
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn origin_guard_blocks_local_dev_admin_and_active_core_origins() {
        let guard = OriginGuard::from_urls(&[
            "http://127.0.0.1:47821".into(),
            "http://127.0.0.1:47822".into(),
            "http://127.0.0.1:47824".into(),
            "http://127.0.0.1:47830".into(),
            "https://cms.example.com".into(),
            "https://admin.example.com:8443".into(),
        ]);

        for blocked in [
            "http://127.0.0.1:47821/api",
            "http://localhost:47821/",
            "http://127.0.0.1:47822/preview",
            "http://localhost:47824/admin",
            "http://127.0.0.1:47830/",
            "http://localhost:9999/",
            "https://cms.example.com/admin",
            "https://admin.example.com:8443/",
            "http://169.254.169.254/latest/meta-data/",
            "http://10.0.0.5/",
            "http://192.168.1.1/",
            "http://100.64.0.1/",
            "http://[::1]:8080/",
            "http://[::ffff:127.0.0.1]/",
            "http://[::ffff:7f00:1]/",
            "http://[0:0:0:0:0:ffff:7f00:1]/",
            "http://[::127.0.0.1]/",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,hi",
            "about:blank",
        ] {
            let u = Url::parse(blocked).unwrap();
            assert!(
                validate_url_syntax_and_origin(&u, &guard).is_err(),
                "expected blocked URL: {blocked}"
            );
        }

        for ok in [
            "https://webflow.com/",
            "https://framer.com/templates",
            "https://example.org:8443/work",
        ] {
            let u = Url::parse(ok).unwrap();
            assert!(
                validate_url_syntax_and_origin(&u, &guard).is_ok(),
                "expected allowed URL: {ok}"
            );
        }
    }

    #[test]
    fn on_navigation_uses_cache_and_fails_closed_for_blocked_schemes_or_hosts() {
        let guard = OriginGuard::from_urls(&["http://127.0.0.1:47821".into()]);
        let cache = Arc::new(Mutex::new(HashMap::new()));
        cache
            .lock()
            .unwrap()
            .insert(("cached.example".to_string(), 443), true);
        cache
            .lock()
            .unwrap()
            .insert(("rebound.example".to_string(), 443), false);

        assert!(allow_navigation_sync(
            &Url::parse("https://cached.example/page").unwrap(),
            &guard,
            &cache
        ));
        assert!(!allow_navigation_sync(
            &Url::parse("https://rebound.example/page").unwrap(),
            &guard,
            &cache
        ));
        assert!(!allow_navigation_sync(
            &Url::parse("http://localhost:3000/").unwrap(),
            &guard,
            &cache
        ));
        assert!(!allow_navigation_sync(
            &Url::parse("file:///tmp/x.html").unwrap(),
            &guard,
            &cache
        ));
        assert!(!allow_navigation_sync(
            &Url::parse("about:blank").unwrap(),
            &guard,
            &cache
        ));
    }

    #[test]
    fn jpeg_dimensions_parses_sof0_header() {
        // Minimal valid JPEG SOI + SOF0 segment (width=1280, height=800) + EOI
        let bytes = [
            0xff, 0xd8, // SOI
            0xff, 0xc0, // SOF0
            0x00, 0x0b, // length = 11
            0x08,       // precision = 8
            0x03, 0x20, // height = 800
            0x05, 0x00, // width = 1280
            0x03,       // components
            0x01, 0x11, 0x00,
            0xff, 0xd9, // EOI
        ];
        assert_eq!(jpeg_dimensions(&bytes), Some((1280, 800)));
        assert_eq!(jpeg_dimensions(b"not a jpeg"), None);
    }
}
