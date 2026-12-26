//! What the Canvas's browser needs from WebView2 on Windows, beyond Tauri: a JPEG screenshot
//! (for Annotate & AI inspection), DevTools, navigation history state, mobile user agent, and
//! light/dark color scheme. Every call runs on the UI thread inside Tauri's `with_webview`.

use std::sync::Mutex;
use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2, ICoreWebView2Controller, ICoreWebView2Settings2, ICoreWebView2_13,
    COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_JPEG, COREWEBVIEW2_PREFERRED_COLOR_SCHEME_AUTO,
    COREWEBVIEW2_PREFERRED_COLOR_SCHEME_DARK, COREWEBVIEW2_PREFERRED_COLOR_SCHEME_LIGHT,
};
use webview2_com::{take_pwstr, CapturePreviewCompletedHandler};
use windows::core::{Interface, HSTRING, PWSTR};
use windows::Win32::Foundation::HGLOBAL;
use windows::Win32::System::Com::StructuredStorage::CreateStreamOnHGlobal;
use windows::Win32::System::Com::{IStream, STREAM_SEEK_SET};

pub struct PageState {
    pub url: String,
    pub committed: String,
    pub title: String,
    pub loading: bool,
    pub progress: f64,
    pub can_back: bool,
    pub can_forward: bool,
}

fn core(controller: &ICoreWebView2Controller) -> Result<ICoreWebView2, String> {
    unsafe { controller.CoreWebView2().map_err(|e| e.to_string()) }
}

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

pub fn reload(controller: &ICoreWebView2Controller) -> Result<(), String> {
    let wv = core(controller)?;
    unsafe { wv.Reload().map_err(|e| e.to_string()) }
}

pub fn stop(controller: &ICoreWebView2Controller) -> Result<(), String> {
    let wv = core(controller)?;
    unsafe { wv.Stop().map_err(|e| e.to_string()) }
}

pub fn show_inspector(controller: &ICoreWebView2Controller) -> Result<(), String> {
    let wv = core(controller)?;
    unsafe { wv.OpenDevToolsWindow().map_err(|e| e.to_string()) }
}

pub fn set_user_agent(controller: &ICoreWebView2Controller, ua: Option<&str>) -> Result<(), String> {
    let wv = core(controller)?;
    let settings = unsafe { wv.Settings().map_err(|e| e.to_string())? };
    let settings2: ICoreWebView2Settings2 = settings.cast().map_err(|e| e.to_string())?;
    let value = HSTRING::from(ua.unwrap_or(""));
    unsafe { settings2.SetUserAgent(&value).map_err(|e| e.to_string()) }
}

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

pub fn state(controller: &ICoreWebView2Controller) -> PageState {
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
            loading: false,
            progress: 1.0,
            can_back,
            can_forward,
        }
    }
}

/// Captures the visible WebView2 canvas as a JPEG into an in-memory COM stream.
pub fn snapshot(controller: &ICoreWebView2Controller, done: Box<dyn FnOnce(Result<Vec<u8>, String>) + Send + 'static>) {
    let wv = match core(controller) {
        Ok(w) => w,
        Err(e) => {
            done(Err(e));
            return;
        }
    };
    let stream: IStream = match unsafe { CreateStreamOnHGlobal(HGLOBAL::default(), true) } {
        Ok(s) => s,
        Err(e) => {
            done(Err(format!("Could not allocate screenshot buffer: {e}")));
            return;
        }
    };
    let stream_for_read = stream.clone();
    let done = Mutex::new(Some(done));
    let handler = CapturePreviewCompletedHandler::create(Box::new(move |hr| {
        let Some(done) = done.lock().ok().and_then(|mut g| g.take()) else {
            return Ok(());
        };
        if let Err(e) = hr {
            done(Err(format!("Could not capture the Canvas: {e}")));
            return Ok(());
        }
        let result = read_istream(&stream_for_read);
        done(result);
        Ok(())
    }));
    if let Err(e) = unsafe { wv.CapturePreview(COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_JPEG, &stream, &handler) } {
        if let Some(cb) = done.lock().ok().and_then(|mut g| g.take()) {
            cb(Err(format!("Could not start Canvas capture: {e}")));
        }
    }
}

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
