//! What the Canvas's browser needs from WebKit itself on macOS, beyond Tauri: a picture of the
//! page, where it is and whether it is loading, back and forward, the device's user agent and the
//! page's light or dark. Every call here runs on the main thread (Tauri's `with_webview`).

use block2::{DynBlock, RcBlock};
use objc2::rc::Retained;
use objc2::runtime::{AnyClass, AnyObject, Bool, ClassBuilder, Sel};
use objc2::{msg_send, sel};
use objc2_app_kit::{NSAlert, NSAlertFirstButtonReturn, NSControlStateValueOn, NSModalResponse, NSModalResponseOK, NSOpenPanel, NSTextField, NSAppearance, NSAppearanceCustomization, NSAppearanceNameAqua, NSAppearanceNameDarkAqua, NSApplication, NSBitmapImageFileType, NSBitmapImageRep, NSImage, NSImageCompressionFactor};
use objc2_foundation::{ns_string, NSDictionary, NSError, NSNumber, NSSize, NSString, NSURL};
use objc2_web_kit::{WKFrameInfo, WKSnapshotConfiguration, WKWebView};
use std::collections::HashMap;
use std::ffi::{c_char, c_void, CString};
use std::sync::{Mutex, OnceLock};

/// Brings OvertCMS Studio to the foreground on macOS even when the user is in another app (e.g. browser OAuth).
pub fn activate_app() {
    if let Some(mtm) = objc2::MainThreadMarker::new() {
        let app = NSApplication::sharedApplication(mtm);
        #[allow(deprecated)]
        app.activateIgnoringOtherApps(true);
    }
}

/// Sets or clears the macOS Dock icon badge label (must be called on the main thread).
pub fn set_dock_badge(label: Option<&str>) {
    if let Some(mtm) = objc2::MainThreadMarker::new() {
        let app = NSApplication::sharedApplication(mtm);
        let tile = app.dockTile();
        let ns = label.map(NSString::from_str);
        tile.setBadgeLabel(ns.as_deref());
    }
}

/// Where a page is, as its browser knows it.
#[derive(Clone, Debug, Default, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeState {
    pub url: String,
    /// The page that is there now: while another loads, `url` is already the next one's.
    pub committed: String,
    pub title: String,
    pub loading: bool,
    pub progress: f64,
    pub can_back: bool,
    pub can_forward: bool,
}

/// # Safety
/// `ptr` must be the WKWebView Tauri hands to `with_webview`, used on the main thread.
unsafe fn view<'a>(ptr: *mut c_void) -> &'a WKWebView {
    &*(ptr as *const WKWebView)
}

/// The address of the page in the view, not of the one it is loading.
unsafe fn committed(wk: &WKWebView) -> Option<String> {
    let list: Option<Retained<AnyObject>> = msg_send![wk, backForwardList];
    let item: Option<Retained<AnyObject>> = msg_send![&*list?, currentItem];
    let url: Option<Retained<NSURL>> = msg_send![&*item?, URL];
    Some(url?.absoluteString()?.to_string())
}

#[link(name = "JavaScriptCore", kind = "framework")]
extern "C" {
    fn JSGlobalContextCreate(class: *const c_void) -> *mut c_void;
    fn JSGlobalContextRelease(ctx: *mut c_void);
    fn JSStringCreateWithUTF8CString(text: *const c_char) -> *mut c_void;
    fn JSStringRelease(text: *mut c_void);
    fn JSCheckScriptSyntax(ctx: *mut c_void, script: *mut c_void, source: *const c_void, line: i32, exception: *mut *const c_void) -> bool;
}

/// Whether `body` is the whole body of an async function, so that nothing in it can end the function
/// it is put in and run outside it. After its closing brace a declaration can have no comma, and a
/// method of an object nothing but one: no text that closes the function early parses as both.
pub fn is_function_body(body: &str) -> bool {
    let parses = |text: String| {
        let Ok(text) = CString::new(text) else { return false };
        // Only parsed, in a context of its own: nothing of it runs.
        unsafe {
            let ctx = JSGlobalContextCreate(std::ptr::null());
            let script = JSStringCreateWithUTF8CString(text.as_ptr());
            let ok = JSCheckScriptSyntax(ctx, script, std::ptr::null(), 1, std::ptr::null_mut());
            JSStringRelease(script);
            JSGlobalContextRelease(ctx);
            ok
        }
    };
    parses(format!("async function f(){{\n{body}\n}}")) && parses(format!("({{async f(){{\n{body}\n}}}})"))
}

pub unsafe fn state(ptr: *mut c_void) -> NativeState {
    let wk = view(ptr);
    let url = wk.URL().and_then(|u| u.absoluteString()).map(|s| s.to_string()).unwrap_or_default();
    NativeState {
        committed: committed(wk).unwrap_or_else(|| url.clone()),
        url,
        title: wk.title().map(|s| s.to_string()).unwrap_or_default(),
        loading: wk.isLoading(),
        progress: wk.estimatedProgress(),
        can_back: wk.canGoBack(),
        can_forward: wk.canGoForward(),
    }
}

pub unsafe fn go(ptr: *mut c_void, back: bool) {
    let wk = view(ptr);
    if back {
        let _ = wk.goBack();
    } else {
        let _ = wk.goForward();
    }
}

pub unsafe fn stop(ptr: *mut c_void) {
    view(ptr).stopLoading();
}

pub unsafe fn reload(ptr: *mut c_void, hard: bool) {
    let wk = view(ptr);
    if hard {
        let _ = wk.reloadFromOrigin();
    } else {
        let _ = wk.reload();
    }
}

/// The user agent a page sees: a phone's (`Some`), or the browser's own (`None`).
pub unsafe fn set_user_agent(ptr: *mut c_void, ua: Option<&str>) {
    let s = ua.map(NSString::from_str);
    view(ptr).setCustomUserAgent(s.as_deref());
}

/// The page's `prefers-color-scheme`: dark, light, or as the computer is (`None`).
pub unsafe fn set_dark(ptr: *mut c_void, dark: Option<bool>) {
    let wk = view(ptr);
    let appearance: Option<Retained<NSAppearance>> = match dark {
        Some(true) => NSAppearance::appearanceNamed(NSAppearanceNameDarkAqua),
        Some(false) => NSAppearance::appearanceNamed(NSAppearanceNameAqua),
        None => None,
    };
    wk.setAppearance(appearance.as_deref());
}

/// Lets Safari's Web Inspector attach (Develop menu), as Tauri's own `devtools` does for its windows.
pub unsafe fn set_inspectable(ptr: *mut c_void) {
    let wk = view(ptr);
    if objc2::available!(macos = 13.3) {
        wk.setInspectable(true);
    }
}

/// Opens WebKit's own inspector on the page, in every build. As Tauri's `open_devtools`, which
/// exists only in debug builds (its `devtools` feature would open Studio's own page to it too).
pub unsafe fn show_inspector(ptr: *mut c_void) {
    let wk = view(ptr);
    let yes = NSNumber::new_bool(true);
    let prefs = wk.configuration().preferences();
    let _: () = msg_send![&*prefs, setValue: &*yes, forKey: ns_string!("developerExtrasEnabled")];
    let tool: Option<Retained<AnyObject>> = msg_send![wk, _inspector];
    if let Some(tool) = tool {
        let _: () = msg_send![&*tool, show];
    }
}

// The page's alert, confirm and prompt ----------------------------------------------------------------

type OnDialog<T> = DynBlock<dyn Fn(T)>;

/// What a page may show again: how many dialogs a view opened, and whether the person stopped them.
#[derive(Default)]
struct Dialogs {
    site: String,
    shown: u32,
    muted: bool,
}

impl Dialogs {
    /// Whether a dialog of `site` may show, and whether to offer to stop them (from the second on).
    /// Another site in the view starts afresh.
    fn next(&mut self, site: &str) -> (bool, bool) {
        if self.site != site {
            *self = Dialogs { site: site.to_string(), ..Default::default() };
        }
        if self.muted {
            return (false, false);
        }
        self.shown += 1;
        (true, self.shown > 1)
    }
}

/// Each open view's dialogs, by the view's address (cleared when a view opens there).
static DIALOGS: Mutex<Option<HashMap<usize, Dialogs>>> = Mutex::new(None);

fn with_dialogs<R>(view: usize, f: impl FnOnce(&mut Dialogs) -> R) -> R {
    let mut all = DIALOGS.lock().unwrap_or_else(|e| e.into_inner());
    f(all.get_or_insert_with(HashMap::new).entry(view).or_default())
}

/// Shows a page's `alert`, `confirm` and `prompt` as a browser does. WebKit asks the view's UI
/// delegate for them, and wry's has no such methods (they returned at once, as if canceled), so this
/// one view's delegate becomes a subclass of it that adds them and changes nothing else. Studio's own
/// view keeps wry's.
pub unsafe fn show_dialogs(ptr: *mut c_void) {
    let wk = view(ptr);
    with_dialogs(ptr as usize, |d| *d = Dialogs::default());
    let delegate: Option<Retained<AnyObject>> = msg_send![wk, UIDelegate];
    let Some(delegate) = delegate else { return };
    let Some(class) = dialog_class(delegate.class()) else { return };
    AnyObject::set_class(&delegate, class);
    // WebKit reads which methods a delegate has when it is set.
    let none: Option<&AnyObject> = None;
    let _: () = msg_send![wk, setUIDelegate: none];
    let _: () = msg_send![wk, setUIDelegate: &*delegate];
}

/// `base` with the three dialog methods, made once.
fn dialog_class(base: &AnyClass) -> Option<&'static AnyClass> {
    static CLASS: OnceLock<Option<&'static AnyClass>> = OnceLock::new();
    *CLASS.get_or_init(|| {
        let mut b = ClassBuilder::new(c"OvertCanvasUIDelegate", base)?;
        // SAFETY: the signatures are WKUIDelegate's; the subclass adds no storage.
        unsafe {
            b.add_method(sel!(webView:runJavaScriptAlertPanelWithMessage:initiatedByFrame:completionHandler:), on_alert as unsafe extern "C-unwind" fn(_, _, _, _, _, _));
            b.add_method(sel!(webView:runJavaScriptConfirmPanelWithMessage:initiatedByFrame:completionHandler:), on_confirm as unsafe extern "C-unwind" fn(_, _, _, _, _, _));
            b.add_method(sel!(webView:runJavaScriptTextInputPanelWithPrompt:defaultText:initiatedByFrame:completionHandler:), on_prompt as unsafe extern "C-unwind" fn(_, _, _, _, _, _, _));
        }
        Some(b.register())
    })
}

unsafe extern "C-unwind" fn on_alert(_this: &AnyObject, _cmd: Sel, wk: &WKWebView, message: &NSString, frame: &WKFrameInfo, done: &DynBlock<dyn Fn()>) {
    let done = done.copy();
    dialog(wk, frame, message, false, None, move |_, _| done.call(()));
}

unsafe extern "C-unwind" fn on_confirm(_this: &AnyObject, _cmd: Sel, wk: &WKWebView, message: &NSString, frame: &WKFrameInfo, done: &OnDialog<Bool>) {
    let done = done.copy();
    dialog(wk, frame, message, true, None, move |ok, _| done.call((Bool::new(ok),)));
}

unsafe extern "C-unwind" fn on_prompt(_this: &AnyObject, _cmd: Sel, wk: &WKWebView, message: &NSString, default: Option<&NSString>, frame: &WKFrameInfo, done: &OnDialog<*mut NSString>) {
    let done = done.copy();
    let start = default.map(|d| d.to_string()).unwrap_or_default();
    dialog(wk, frame, message, true, Some(start), move |ok, typed| {
        let typed = typed.filter(|_| ok);
        done.call((typed.as_deref().map_or(std::ptr::null_mut(), |t| t as *const NSString as *mut NSString),));
    });
}

/// A sheet on Studio's window with the page's words; `answer` runs exactly once, with OK or Cancel
/// and what was typed. A page that is not on screen, or was told to stop, gets Cancel at once.
unsafe fn dialog(wk: &WKWebView, frame: &WKFrameInfo, message: &NSString, cancel: bool, input: Option<String>, answer: impl Fn(bool, Option<Retained<NSString>>) + 'static) {
    let key = wk as *const WKWebView as usize;
    let origin = frame.securityOrigin();
    let (host, port) = (origin.host().to_string(), origin.port());
    let site = if port > 0 { format!("{host}:{port}") } else { host };
    let (Some(window), Some(mtm)) = (wk.window(), objc2::MainThreadMarker::new()) else { return answer(false, None) };
    if wk.isHiddenOrHasHiddenAncestor() {
        return answer(false, None);
    }
    let (show, offer_stop) = with_dialogs(key, |d| d.next(&site));
    if !show {
        return answer(false, None);
    }
    let alert = NSAlert::new(mtm);
    alert.setMessageText(&NSString::from_str(&if site.is_empty() { "This page says".to_string() } else { format!("{site} says") }));
    alert.setInformativeText(&NSString::from_str(&message.to_string().chars().take(2000).collect::<String>()));
    alert.addButtonWithTitle(ns_string!("OK"));
    if cancel {
        alert.addButtonWithTitle(ns_string!("Cancel"));
    }
    if offer_stop {
        alert.setShowsSuppressionButton(true);
        if let Some(b) = alert.suppressionButton() {
            b.setTitle(ns_string!("Stop this page from showing more"));
        }
    }
    let field = input.map(|text| {
        let f = NSTextField::textFieldWithString(&NSString::from_str(&text), mtm);
        f.setFrameSize(NSSize::new(260.0, 24.0));
        alert.setAccessoryView(Some(&f));
        f
    });
    if let Some(f) = &field {
        alert.window().setInitialFirstResponder(Some(f));
    }
    let asked = alert.clone();
    let ended = RcBlock::new(move |response: NSModalResponse| {
        if asked.suppressionButton().is_some_and(|b| b.state() == NSControlStateValueOn) {
            with_dialogs(key, |d| d.muted = true);
        }
        answer(response == NSAlertFirstButtonReturn, field.as_ref().map(|f| f.stringValue()));
    });
    alert.beginSheetModalForWindow_completionHandler(&window, Some(&ended));
}

/// A JPEG of what the page shows, `width` points wide (its own width when `None`).
pub unsafe fn snapshot(ptr: *mut c_void, width: Option<f64>, quality: f64, done: Box<dyn FnOnce(Result<Vec<u8>, String>) + Send + 'static>) {
    let wk = view(ptr);
    let mtm = objc2::MainThreadMarker::new_unchecked();
    let config = WKSnapshotConfiguration::new(mtm);
    if let Some(w) = width {
        config.setSnapshotWidth(Some(&NSNumber::new_f64(w)));
    }
    config.setAfterScreenUpdates(true);
    let done = Mutex::new(Some(done));
    let block = block2::RcBlock::new(move |img: *mut NSImage, err: *mut NSError| {
        let Some(done) = done.lock().ok().and_then(|mut d| d.take()) else { return };
        if img.is_null() {
            let msg = if err.is_null() { "WebKit gave no picture of the page.".to_string() } else { (*err).localizedDescription().to_string() };
            done(Err(msg));
            return;
        }
        done(encode_jpeg(&*img, quality));
    });
    wk.takeSnapshotWithConfiguration_completionHandler(Some(&config), &block);
}

unsafe fn encode_jpeg(img: &NSImage, quality: f64) -> Result<Vec<u8>, String> {
    let tiff = img.TIFFRepresentation().ok_or("The picture could not be read.")?;
    let rep = NSBitmapImageRep::imageRepWithData(&tiff).ok_or("The picture could not be read.")?;
    let factor = NSNumber::new_f64(quality.clamp(0.1, 1.0));
    let value: &AnyObject = &factor;
    let props = NSDictionary::from_slices(&[NSImageCompressionFactor], &[value]);
    let data = rep.representationUsingType_properties(NSBitmapImageFileType::JPEG, &props).ok_or("The picture could not be encoded.")?;
    Ok(data.to_vec())
}

/// Rounds the view's corners (the phone frame of Mobile), or squares them again.
pub unsafe fn set_corner_radius(ptr: *mut c_void, radius: f64) {
    let wk = view(ptr);
    wk.setWantsLayer(true);
    let layer: *mut AnyObject = objc2::msg_send![wk, layer];
    if layer.is_null() {
        return;
    }
    let _: () = objc2::msg_send![layer, setCornerRadius: radius];
    let _: () = objc2::msg_send![layer, setMasksToBounds: radius > 0.0];
}

/// Opens a single native macOS panel that accepts files, images, and folders together (must run on main thread).
pub fn pick_paths(title: &str, done: Box<dyn FnOnce(Vec<std::path::PathBuf>) + Send + 'static>) {
    let Some(mtm) = objc2::MainThreadMarker::new() else {
        done(Vec::new());
        return;
    };
    let panel = NSOpenPanel::openPanel(mtm);
    panel.setCanChooseFiles(true);
    panel.setCanChooseDirectories(true);
    panel.setAllowsMultipleSelection(true);
    panel.setTitle(Some(&NSString::from_str(title)));
    let panel_ref = panel.clone();
    let done = Mutex::new(Some(done));
    let block = RcBlock::new(move |response: NSModalResponse| {
        let Some(done) = done.lock().ok().and_then(|mut d| d.take()) else {
            return;
        };
        let mut out = Vec::new();
        if response == NSModalResponseOK {
            let urls = panel_ref.URLs();
            for url in urls.iter() {
                if let Some(p) = url.path() {
                    out.push(std::path::PathBuf::from(p.to_string()));
                }
            }
        }
        done(out);
    });
    panel.beginWithCompletionHandler(&block);
}

#[cfg(test)]
mod tests {
    use super::*;
    use objc2::runtime::NSObject;
    use objc2::ClassType;

    #[test]
    fn a_page_that_keeps_opening_dialogs_can_be_stopped() {
        let mut d = Dialogs::default();
        assert_eq!(d.next("a.test"), (true, false));
        assert_eq!(d.next("a.test"), (true, true));
        d.muted = true;
        assert_eq!(d.next("a.test"), (false, false));
        assert_eq!(d.next("b.test"), (true, false));
    }

    #[test]
    fn the_canvas_delegate_answers_alert_confirm_and_prompt() {
        let base = NSObject::class();
        let class = dialog_class(base).unwrap();
        assert_eq!(class.superclass(), Some(base));
        assert_eq!(class.instance_size(), base.instance_size());
        for s in [
            sel!(webView:runJavaScriptAlertPanelWithMessage:initiatedByFrame:completionHandler:),
            sel!(webView:runJavaScriptConfirmPanelWithMessage:initiatedByFrame:completionHandler:),
            sel!(webView:runJavaScriptTextInputPanelWithPrompt:defaultText:initiatedByFrame:completionHandler:),
        ] {
            assert!(class.instance_method(s).is_some());
            assert!(base.instance_method(s).is_none());
        }
    }
}
