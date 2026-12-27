//! What the Canvas's browser needs from WebView2 on Windows, beyond Tauri: a JPEG screenshot
//! (for Annotate & AI inspection), DevTools, navigation history state, mobile user agent,
//! light/dark color scheme, script syntax checking, and script-dialog suppression.
//! Every COM call runs on the UI thread inside Tauri's `with_webview`.

#[cfg(any(target_os = "windows", test))]
use base64::Engine;
#[cfg(any(target_os = "windows", test))]
use serde_json::{json, Value};
#[cfg(any(target_os = "windows", test))]
use std::sync::{Arc, Mutex};

#[cfg(any(target_os = "windows", test))]
use std::collections::HashMap;
#[cfg(target_os = "windows")]
use std::cell::RefCell;
#[cfg(target_os = "windows")]
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
#[cfg(target_os = "windows")]
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogResult};
#[cfg(target_os = "windows")]
use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2, ICoreWebView2Controller, ICoreWebView2Deferral,
    ICoreWebView2ScriptDialogOpeningEventArgs, ICoreWebView2Settings2, ICoreWebView2_13,
    COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_JPEG, COREWEBVIEW2_PREFERRED_COLOR_SCHEME_AUTO,
    COREWEBVIEW2_PREFERRED_COLOR_SCHEME_DARK, COREWEBVIEW2_PREFERRED_COLOR_SCHEME_LIGHT,
    COREWEBVIEW2_SCRIPT_DIALOG_KIND, COREWEBVIEW2_SCRIPT_DIALOG_KIND_ALERT,
    COREWEBVIEW2_SCRIPT_DIALOG_KIND_PROMPT,
};
#[cfg(target_os = "windows")]
use webview2_com::{
    take_pwstr, CallDevToolsProtocolMethodCompletedHandler, CapturePreviewCompletedHandler,
    ScriptDialogOpeningEventHandler,
};
#[cfg(target_os = "windows")]
use windows::core::{Interface, HSTRING, PWSTR};
#[cfg(target_os = "windows")]
use windows::Win32::Foundation::HGLOBAL;
#[cfg(target_os = "windows")]
use windows::Win32::System::Com::StructuredStorage::CreateStreamOnHGlobal;
#[cfg(target_os = "windows")]
use windows::Win32::System::Com::{IStream, STREAM_SEEK_SET};

#[cfg(target_os = "windows")]
pub struct PageState {
    pub url: String,
    pub committed: String,
    pub title: String,
    pub loading: bool,
    pub progress: f64,
    pub can_back: bool,
    pub can_forward: bool,
}

#[cfg(any(target_os = "windows", test))]
struct OneShotInner<T> {
    cb: Mutex<Option<Box<dyn FnOnce(Result<T, String>) + Send + 'static>>>,
    dropped_msg: &'static str,
}

#[cfg(any(target_os = "windows", test))]
impl<T> Drop for OneShotInner<T> {
    fn drop(&mut self) {
        if let Some(cb) = self.cb.lock().ok().and_then(|mut g| g.take()) {
            cb(Err(self.dropped_msg.to_string()));
        }
    }
}

/// Guarantees a callback resolves exactly once, even if an async COM handler is dropped uninvoked.
#[cfg(any(target_os = "windows", test))]
struct OneShot<T>(Arc<OneShotInner<T>>);

#[cfg(any(target_os = "windows", test))]
impl<T> Clone for OneShot<T> {
    fn clone(&self) -> Self {
        Self(self.0.clone())
    }
}

#[cfg(any(target_os = "windows", test))]
impl<T> OneShot<T> {
    fn new(cb: Box<dyn FnOnce(Result<T, String>) + Send + 'static>, dropped_msg: &'static str) -> Self {
        Self(Arc::new(OneShotInner {
            cb: Mutex::new(Some(cb)),
            dropped_msg,
        }))
    }

    fn resolve(&self, result: Result<T, String>) {
        if let Some(cb) = self.0.cb.lock().ok().and_then(|mut g| g.take()) {
            cb(result);
        }
    }
}

#[cfg(any(target_os = "windows", test))]
pub(crate) fn build_capture_screenshot_params(
    bounds_w: f64,
    bounds_h: f64,
    dpr: f64,
    max_width: Option<f64>,
    quality: f64,
) -> Value {
    let q = (quality.clamp(0.1, 1.0) * 100.0).round() as u8;
    let mut params = json!({
        "format": "jpeg",
        "quality": q,
    });
    if let Some(mw) = max_width {
        if mw > 0.0 && bounds_w >= 1.0 && bounds_h >= 1.0 && bounds_w * dpr > mw {
            params["clip"] = json!({
                "x": 0.0,
                "y": 0.0,
                "width": bounds_w,
                "height": bounds_h,
                "scale": mw / bounds_w,
            });
        }
    }
    params
}

#[cfg(any(target_os = "windows", test))]
pub(crate) fn decode_capture_screenshot_result(raw_json: &str) -> Result<Vec<u8>, String> {
    let parsed: Value = serde_json::from_str(raw_json)
        .map_err(|_| "Could not read screenshot data from the Canvas.".to_string())?;
    let b64 = parsed
        .get("data")
        .and_then(Value::as_str)
        .ok_or_else(|| "The Canvas picture came back empty.".to_string())?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64.trim())
        .map_err(|_| "Could not decode screenshot data from the Canvas.".to_string())?;
    if bytes.is_empty() {
        return Err("The picture came back empty.".into());
    }
    Ok(bytes)
}

#[cfg(any(target_os = "windows", test))]
pub(crate) fn compile_script_candidates(body: &str) -> [String; 2] {
    [
        format!("async function f(){{\n{body}\n}}"),
        format!("({{async f(){{\n{body}\n}}}})"),
    ]
}

#[cfg(any(target_os = "windows", test))]
pub(crate) fn compile_script_params(expression: &str) -> Value {
    json!({
        "expression": expression,
        "sourceURL": "",
        "persistScript": false,
    })
}

#[cfg(any(target_os = "windows", test))]
pub(crate) fn parse_compile_script_result(raw_json: &str) -> Result<bool, String> {
    if raw_json.trim().is_empty() {
        return Err("The page is still loading: try again in a moment.".into());
    }
    let parsed: Value = serde_json::from_str(raw_json)
        .map_err(|_| "The page is still loading: try again in a moment.".to_string())?;
    if parsed.get("error").is_some() {
        return Err("The page is still loading: try again in a moment.".into());
    }
    Ok(parsed
        .get("exceptionDetails")
        .is_none_or(Value::is_null))
}

#[cfg(any(target_os = "windows", test))]
#[derive(Default)]
struct Dialogs {
    site: String,
    shown: u32,
    muted: bool,
}

#[cfg(any(target_os = "windows", test))]
impl Dialogs {
    /// Returns `(should_show, offer_stop_button)`. Resets when the site changes.
    fn next(&mut self, site: &str) -> (bool, bool) {
        if self.site != site {
            *self = Dialogs {
                site: site.to_string(),
                ..Default::default()
            };
        }
        if self.muted {
            return (false, false);
        }
        self.shown += 1;
        (true, self.shown > 1)
    }
}

#[cfg(any(target_os = "windows", test))]
fn dialog_site_from_uri(uri: &str) -> String {
    let Ok(u) = url::Url::parse(uri) else {
        return String::new();
    };
    let Some(host) = u.host_str() else {
        return String::new();
    };
    match u.port() {
        Some(p) => format!("{host}:{p}"),
        None => host.to_string(),
    }
}

#[cfg(target_os = "windows")]
const STOP_DIALOGS_LABEL: &str = "Stop this page from showing more";

#[cfg(target_os = "windows")]
static DIALOGS: Mutex<Option<HashMap<usize, Dialogs>>> = Mutex::new(None);

#[cfg(target_os = "windows")]
static NEXT_DIALOG_ID: AtomicU64 = AtomicU64::new(1);

#[cfg(target_os = "windows")]
struct PendingDialog {
    args: ICoreWebView2ScriptDialogOpeningEventArgs,
    deferral: ICoreWebView2Deferral,
    kind: COREWEBVIEW2_SCRIPT_DIALOG_KIND,
    default_text: String,
}

#[cfg(target_os = "windows")]
thread_local! {
    static PENDING_DIALOGS: RefCell<HashMap<u64, PendingDialog>> = RefCell::new(HashMap::new());
}

#[cfg(any(target_os = "windows", test))]
fn mute_existing_dialog(map: &mut HashMap<usize, Dialogs>, view_key: usize) {
    if let Some(d) = map.get_mut(&view_key) {
        d.muted = true;
    }
}

#[cfg(target_os = "windows")]
fn mute_dialog_if_open(view_key: usize) {
    let mut all = DIALOGS.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(map) = all.as_mut() {
        mute_existing_dialog(map, view_key);
    }
}

#[cfg(target_os = "windows")]
fn with_dialogs<R>(view_key: usize, f: impl FnOnce(&mut Dialogs) -> R) -> R {
    let mut all = DIALOGS.lock().unwrap_or_else(|e| e.into_inner());
    f(all.get_or_insert_with(HashMap::new).entry(view_key).or_default())
}

#[cfg(target_os = "windows")]
fn core(controller: &ICoreWebView2Controller) -> Result<ICoreWebView2, String> {
    unsafe { controller.CoreWebView2().map_err(|e| e.to_string()) }
}

#[cfg(target_os = "windows")]
pub fn go(controller: &ICoreWebView2Controller, back: bool) -> Result<(), String> {
    let wv = core(controller)?;
    unsafe {
        if back {
            wv.GoBack().map_err(|e| e.to_string())
        } else {
            wv.GoForward().map_err(|e| e.to_string())
        }
    }
}

#[cfg(target_os = "windows")]
pub fn reload(controller: &ICoreWebView2Controller) -> Result<(), String> {
    let wv = core(controller)?;
    unsafe { wv.Reload().map_err(|e| e.to_string()) }
}

#[cfg(target_os = "windows")]
pub fn stop(controller: &ICoreWebView2Controller) -> Result<(), String> {
    let wv = core(controller)?;
    unsafe { wv.Stop().map_err(|e| e.to_string()) }
}

#[cfg(target_os = "windows")]
pub fn show_inspector(controller: &ICoreWebView2Controller) -> Result<(), String> {
    let wv = core(controller)?;
    unsafe { wv.OpenDevToolsWindow().map_err(|e| e.to_string()) }
}

#[cfg(target_os = "windows")]
pub fn set_user_agent(controller: &ICoreWebView2Controller, ua: Option<&str>) -> Result<(), String> {
    let wv = core(controller)?;
    let settings = unsafe { wv.Settings().map_err(|e| e.to_string())? };
    let settings2: ICoreWebView2Settings2 = settings.cast().map_err(|e| e.to_string())?;
    let value = HSTRING::from(ua.unwrap_or(""));
    unsafe { settings2.SetUserAgent(&value).map_err(|e| e.to_string()) }
}

#[cfg(target_os = "windows")]
pub fn set_dark(controller: &ICoreWebView2Controller, dark: Option<bool>) -> Result<(), String> {
    let wv = core(controller)?;
    let wv13: ICoreWebView2_13 = wv.cast().map_err(|e| e.to_string())?;
    let profile = unsafe { wv13.Profile().map_err(|e| e.to_string())? };
    let scheme = match dark {
        Some(true) => COREWEBVIEW2_PREFERRED_COLOR_SCHEME_DARK,
        Some(false) => COREWEBVIEW2_PREFERRED_COLOR_SCHEME_LIGHT,
        None => COREWEBVIEW2_PREFERRED_COLOR_SCHEME_AUTO,
    };
    unsafe { profile.SetPreferredColorScheme(scheme).map_err(|e| e.to_string()) }
}

#[cfg(target_os = "windows")]
pub fn state(controller: &ICoreWebView2Controller, loading: bool) -> PageState {
    let Ok(wv) = core(controller) else {
        return PageState {
            url: String::new(),
            committed: String::new(),
            title: String::new(),
            loading: false,
            progress: 1.0,
            can_back: false,
            can_forward: false,
        };
    };
    unsafe {
        let mut src = PWSTR::null();
        let url = if wv.Source(&mut src).is_ok() { take_pwstr(src) } else { String::new() };
        let mut t = PWSTR::null();
        let title = if wv.DocumentTitle(&mut t).is_ok() { take_pwstr(t) } else { String::new() };
        let mut back = windows::core::BOOL(0);
        let can_back = wv.CanGoBack(&mut back).is_ok() && back.as_bool();
        let mut fwd = windows::core::BOOL(0);
        let can_forward = wv.CanGoForward(&mut fwd).is_ok() && fwd.as_bool();
        PageState {
            committed: url.clone(),
            url,
            title,
            loading,
            progress: if loading { 0.35 } else { 1.0 },
            can_back,
            can_forward,
        }
    }
}

/// Disables default WebView2 alert/confirm/prompt dialogs so ephemeral background views can never pop modal boxes.
#[cfg(target_os = "windows")]
pub fn disable_dialogs(controller: &ICoreWebView2Controller) {
    let Ok(wv) = core(controller) else {
        return;
    };
    if let Ok(settings) = unsafe { wv.Settings() } {
        let _ = unsafe { settings.SetAreDefaultScriptDialogsEnabled(false) };
    }
}

/// Configures Canvas script-dialog handling so hidden views auto-cancel and repeated dialogs can be muted.
#[cfg(target_os = "windows")]
pub fn setup_dialogs(
    controller: &ICoreWebView2Controller,
    app: tauri::AppHandle,
    visible: Arc<AtomicBool>,
) {
    let Ok(wv) = core(controller) else {
        return;
    };
    if let Ok(settings) = unsafe { wv.Settings() } {
        let _ = unsafe { settings.SetAreDefaultScriptDialogsEnabled(false) };
    }
    let view_key = wv.as_raw() as usize;
    with_dialogs(view_key, |d| *d = Dialogs::default());

    let handler = ScriptDialogOpeningEventHandler::create(Box::new(move |_sender, args| {
        if !visible.load(Ordering::Acquire) {
            return Ok(());
        }
        let Some(args) = args else {
            return Ok(());
        };
        let (uri, kind, message, default_text) = unsafe {
            let mut u = PWSTR::null();
            let uri = if args.Uri(&mut u).is_ok() { take_pwstr(u) } else { String::new() };
            let mut k = COREWEBVIEW2_SCRIPT_DIALOG_KIND::default();
            let _ = args.Kind(&mut k);
            let mut m = PWSTR::null();
            let msg = if args.Message(&mut m).is_ok() { take_pwstr(m) } else { String::new() };
            let mut dt = PWSTR::null();
            let def = if k == COREWEBVIEW2_SCRIPT_DIALOG_KIND_PROMPT && args.DefaultText(&mut dt).is_ok() {
                take_pwstr(dt)
            } else {
                String::new()
            };
            (uri, k, msg, def)
        };

        let site = dialog_site_from_uri(&uri);
        let (show, offer_stop) = with_dialogs(view_key, |d| d.next(&site));
        if !show {
            return Ok(());
        }

        let Ok(deferral) = (unsafe { args.GetDeferral() }) else {
            return Ok(());
        };
        let dialog_id = NEXT_DIALOG_ID.fetch_add(1, Ordering::Relaxed);
        PENDING_DIALOGS.with(|map| {
            map.borrow_mut().insert(
                dialog_id,
                PendingDialog {
                    args,
                    deferral,
                    kind,
                    default_text: default_text.clone(),
                },
            );
        });

        let title = if site.is_empty() {
            "This page says".to_string()
        } else {
            format!("{site} says")
        };
        let mut body: String = message.chars().take(2000).collect();
        if kind == COREWEBVIEW2_SCRIPT_DIALOG_KIND_PROMPT && !default_text.is_empty() {
            body.push_str(&format!("\n\nDefault: {default_text}"));
        }
        let buttons = match (kind == COREWEBVIEW2_SCRIPT_DIALOG_KIND_ALERT, offer_stop) {
            (true, false) => MessageDialogButtons::Ok,
            (false, false) => MessageDialogButtons::OkCancel,
            (true, true) => MessageDialogButtons::OkCancelCustom("OK".into(), STOP_DIALOGS_LABEL.into()),
            (false, true) => {
                MessageDialogButtons::YesNoCancelCustom("OK".into(), "Cancel".into(), STOP_DIALOGS_LABEL.into())
            }
        };

        let app_complete = app.clone();
        app.dialog()
            .message(body)
            .title(title)
            .buttons(buttons)
            .show_with_result(move |res| {
                let (accepted, mute) = match res {
                    MessageDialogResult::Ok | MessageDialogResult::Yes => (true, false),
                    MessageDialogResult::Custom(ref s) if s == "OK" => (true, false),
                    MessageDialogResult::Custom(ref s) if s == STOP_DIALOGS_LABEL => (false, true),
                    _ => (false, false),
                };
                if mute {
                    mute_dialog_if_open(view_key);
                }
                let _ = app_complete.run_on_main_thread(move || {
                    let pending = PENDING_DIALOGS.with(|map| map.borrow_mut().remove(&dialog_id));
                    if let Some(pending) = pending {
                        if accepted {
                            if pending.kind == COREWEBVIEW2_SCRIPT_DIALOG_KIND_PROMPT {
                                let val = HSTRING::from(pending.default_text.as_str());
                                let _ = unsafe { pending.args.SetResultText(&val) };
                            }
                            let _ = unsafe { pending.args.Accept() };
                        }
                        let _ = unsafe { pending.deferral.Complete() };
                    }
                });
            });
        Ok(())
    }));

    let mut token = 0i64;
    let _ = unsafe { wv.add_ScriptDialogOpening(&handler, &mut token) };
}

#[cfg(target_os = "windows")]
pub fn clear_dialogs(controller: &ICoreWebView2Controller) {
    if let Ok(wv) = core(controller) {
        let view_key = wv.as_raw() as usize;
        if let Ok(mut all) = DIALOGS.lock() {
            if let Some(map) = all.as_mut() {
                map.remove(&view_key);
            }
        }
    }
}

/// Validates that `body` is a complete async function body via CDP `Runtime.compileScript`,
/// rejecting syntax errors and early-closing brace breakouts without executing any code.
#[cfg(target_os = "windows")]
pub fn check_function_body(
    controller: &ICoreWebView2Controller,
    body: &str,
    done: Box<dyn FnOnce(Result<bool, String>) + Send + 'static>,
) {
    let shot = OneShot::new(done, "The page is still loading: try again in a moment.");
    let wv = match core(controller) {
        Ok(w) => w,
        Err(_) => {
            shot.resolve(Err("The page is still loading: try again in a moment.".into()));
            return;
        }
    };

    let scripts = compile_script_candidates(body);
    let method = HSTRING::from("Runtime.compileScript");
    let params1 = HSTRING::from(compile_script_params(&scripts[0]).to_string());
    let params2 = HSTRING::from(compile_script_params(&scripts[1]).to_string());
    let method2 = method.clone();
    let wv2 = wv.clone();
    let shot_cb = shot.clone();

    let handler1 = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |hr, json_str| {
        if hr.is_err() {
            shot_cb.resolve(Err("The page is still loading: try again in a moment.".into()));
            return Ok(());
        }
        match parse_compile_script_result(&json_str) {
            Ok(true) => {
                let shot_cb2 = shot_cb.clone();
                let handler2 =
                    CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |hr2, json_str2| {
                        if hr2.is_err() {
                            shot_cb2.resolve(Err("The page is still loading: try again in a moment.".into()));
                            return Ok(());
                        }
                        shot_cb2.resolve(parse_compile_script_result(&json_str2));
                        Ok(())
                    }));
                if unsafe { wv2.CallDevToolsProtocolMethod(&method2, &params2, &handler2) }.is_err() {
                    shot_cb.resolve(Err("The page is still loading: try again in a moment.".into()));
                }
            }
            other => {
                shot_cb.resolve(other);
            }
        }
        Ok(())
    }));

    if unsafe { wv.CallDevToolsProtocolMethod(&method, &params1, &handler1) }.is_err() {
        shot.resolve(Err("The page is still loading: try again in a moment.".into()));
    }
}

/// Captures the visible WebView2 canvas as a JPEG, preferring CDP `Page.captureScreenshot`
/// (honoring `max_width` and `quality`) with `CapturePreview` as a fallback.
#[cfg(target_os = "windows")]
pub fn snapshot(
    controller: &ICoreWebView2Controller,
    bounds_w: f64,
    bounds_h: f64,
    dpr: f64,
    max_width: Option<f64>,
    quality: f64,
    done: Box<dyn FnOnce(Result<Vec<u8>, String>) + Send + 'static>,
) {
    let shot = OneShot::new(done, "No picture came back.");
    let wv = match core(controller) {
        Ok(w) => w,
        Err(e) => {
            shot.resolve(Err(e));
            return;
        }
    };

    let params = build_capture_screenshot_params(bounds_w, bounds_h, dpr, max_width, quality);
    let method = HSTRING::from("Page.captureScreenshot");
    let params_json = HSTRING::from(params.to_string());
    let wv_fb = wv.clone();
    let shot_cb = shot.clone();

    let cdp_handler = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |hr, json_str| {
        if hr.is_ok() {
            if let Ok(bytes) = decode_capture_screenshot_result(&json_str) {
                shot_cb.resolve(Ok(bytes));
                return Ok(());
            }
        }
        capture_preview_fallback(&wv_fb, shot_cb);
        Ok(())
    }));

    if unsafe { wv.CallDevToolsProtocolMethod(&method, &params_json, &cdp_handler) }.is_err() {
        capture_preview_fallback(&wv, shot);
    }
}

#[cfg(target_os = "windows")]
fn capture_preview_fallback(wv: &ICoreWebView2, shot: OneShot<Vec<u8>>) {
    let stream: IStream = match unsafe { CreateStreamOnHGlobal(HGLOBAL::default(), true) } {
        Ok(s) => s,
        Err(e) => {
            shot.resolve(Err(format!("Could not allocate screenshot buffer: {e}")));
            return;
        }
    };
    let stream_for_read = stream.clone();
    let shot_cb = shot.clone();
    let handler = CapturePreviewCompletedHandler::create(Box::new(move |hr| {
        if let Err(e) = hr {
            shot_cb.resolve(Err(format!("Could not capture the Canvas: {e}")));
            return Ok(());
        }
        shot_cb.resolve(read_istream(&stream_for_read));
        Ok(())
    }));
    if let Err(e) = unsafe { wv.CapturePreview(COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_JPEG, &stream, &handler) } {
        shot.resolve(Err(format!("Could not start Canvas capture: {e}")));
    }
}

#[cfg(target_os = "windows")]
fn read_istream(stream: &IStream) -> Result<Vec<u8>, String> {
    unsafe {
        let mut pos = 0u64;
        stream
            .Seek(0, STREAM_SEEK_SET, Some(&mut pos as *mut u64))
            .map_err(|e| format!("Could not rewind screenshot stream: {e}"))?;
        let mut out = Vec::with_capacity(64 * 1024);
        let mut chunk = [0u8; 32 * 1024];
        loop {
            let mut read = 0u32;
            let hr = stream.Read(chunk.as_mut_ptr() as *mut _, chunk.len() as u32, Some(&mut read as *mut u32));
            if hr.is_err() {
                return Err(format!("Could not read screenshot stream: {hr:?}"));
            }
            if read == 0 {
                break;
            }
            out.extend_from_slice(&chunk[..read as usize]);
            if out.len() > 24 * 1024 * 1024 {
                return Err("The Canvas picture was too large.".into());
            }
        }
        if out.is_empty() {
            return Err("The picture came back empty.".into());
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn oneshot_callback_fires_once_and_resolves_on_drop() {
        let calls = Arc::new(AtomicUsize::new(0));
        let calls_cb = calls.clone();
        let shot = OneShot::new(
            Box::new(move |res: Result<Vec<u8>, String>| {
                calls_cb.fetch_add(1, Ordering::SeqCst);
                assert_eq!(res.unwrap(), vec![1, 2, 3]);
            }),
            "dropped",
        );
        let clone = shot.clone();
        shot.resolve(Ok(vec![1, 2, 3]));
        clone.resolve(Err("late error".into()));
        drop(shot);
        drop(clone);
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        let (tx, rx) = std::sync::mpsc::channel();
        {
            let _dropped = OneShot::<Vec<u8>>::new(
                Box::new(move |res| {
                    let _ = tx.send(res);
                }),
                "No picture came back.",
            );
        }
        assert_eq!(rx.recv().unwrap().unwrap_err(), "No picture came back.");
    }

    #[test]
    fn cdp_screenshot_params_respect_quality_clamping_and_clip_scaling() {
        let unscaled = build_capture_screenshot_params(800.0, 600.0, 1.0, Some(1280.0), 0.75);
        assert_eq!(unscaled["format"], "jpeg");
        assert_eq!(unscaled["quality"], 75);
        assert!(unscaled.get("clip").is_none());

        let scaled = build_capture_screenshot_params(1000.0, 700.0, 2.0, Some(1280.0), 1.5);
        assert_eq!(scaled["format"], "jpeg");
        assert_eq!(scaled["quality"], 100);
        assert_eq!(scaled["clip"]["x"], 0.0);
        assert_eq!(scaled["clip"]["y"], 0.0);
        assert_eq!(scaled["clip"]["width"], 1000.0);
        assert_eq!(scaled["clip"]["height"], 700.0);
        assert!((scaled["clip"]["scale"].as_f64().unwrap() - 1.28).abs() < 1e-9);

        let low_q = build_capture_screenshot_params(800.0, 600.0, 1.0, None, -1.0);
        assert_eq!(low_q["quality"], 10);
        assert!(low_q.get("clip").is_none());
    }

    #[test]
    fn cdp_screenshot_result_decodes_base64_and_rejects_empty_or_invalid() {
        let payload = json!({ "data": base64::engine::general_purpose::STANDARD.encode(b"\xff\xd8\xff\xe0") }).to_string();
        assert_eq!(decode_capture_screenshot_result(&payload).unwrap(), b"\xff\xd8\xff\xe0");

        assert!(decode_capture_screenshot_result(r#"{"data":""}"#).is_err());
        assert!(decode_capture_screenshot_result(r#"{"data":"not-base64!!!"}"#).is_err());
        assert!(decode_capture_screenshot_result(r#"{}"#).is_err());
        assert!(decode_capture_screenshot_result("not json").is_err());
    }

    #[test]
    fn compile_script_helpers_wrap_both_forms_and_parse_cdp_responses() {
        let pair = compile_script_candidates("return 1");
        assert_eq!(pair[0], "async function f(){\nreturn 1\n}");
        assert_eq!(pair[1], "({async f(){\nreturn 1\n}})");

        let params = compile_script_params(&pair[0]);
        assert_eq!(params["expression"], pair[0]);
        assert_eq!(params["sourceURL"], "");
        assert_eq!(params["persistScript"], false);

        assert_eq!(parse_compile_script_result(r#"{"scriptId":"1"}"#).unwrap(), true);
        assert_eq!(parse_compile_script_result(r#"{}"#).unwrap(), true);
        assert_eq!(
            parse_compile_script_result(r#"{"exceptionDetails":{"text":"Uncaught SyntaxError"}}"#).unwrap(),
            false
        );
        assert!(parse_compile_script_result("").is_err());
        assert!(parse_compile_script_result(r#"{"error":{"message":"Cannot find default execution context"}}"#).is_err());
    }

    #[test]
    fn dialog_loop_suppression_tracks_site_mute_and_resets_on_navigation() {
        let mut d = Dialogs::default();
        assert_eq!(d.next("localhost:4321"), (true, false));
        assert_eq!(d.next("localhost:4321"), (true, true));
        d.muted = true;
        assert_eq!(d.next("localhost:4321"), (false, false));
        // Navigating to another origin resets the suppression state.
        assert_eq!(d.next("example.com"), (true, false));

        assert_eq!(dialog_site_from_uri("http://127.0.0.1:4321/about"), "127.0.0.1:4321");
        assert_eq!(dialog_site_from_uri("https://overtcms.com/docs"), "overtcms.com");
        assert_eq!(dialog_site_from_uri("about:blank"), "");

        // Muting after a view has been closed/cleared must not re-insert an entry.
        let mut map = HashMap::new();
        map.insert(42, Dialogs::default());
        mute_existing_dialog(&mut map, 42);
        assert!(map.get(&42).unwrap().muted);
        map.remove(&42);
        mute_existing_dialog(&mut map, 42);
        assert!(!map.contains_key(&42));
    }
}
