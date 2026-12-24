//! What the Canvas's browser needs from WebKit itself on macOS, beyond Tauri: a picture of the
//! page, where it is and whether it is loading, back and forward, the device's user agent and the
//! page's light or dark. Every call here runs on the main thread (Tauri's `with_webview`).

use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2_app_kit::{NSAppearance, NSAppearanceCustomization, NSAppearanceNameAqua, NSAppearanceNameDarkAqua, NSApplication, NSBitmapImageFileType, NSBitmapImageRep, NSImage, NSImageCompressionFactor};
use objc2_foundation::{NSDictionary, NSError, NSNumber, NSString};
use objc2_web_kit::{WKSnapshotConfiguration, WKWebView};
use std::ffi::c_void;
use std::sync::Mutex;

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

pub unsafe fn state(ptr: *mut c_void) -> NativeState {
    let wk = view(ptr);
    NativeState {
        url: wk.URL().and_then(|u| u.absoluteString()).map(|s| s.to_string()).unwrap_or_default(),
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
