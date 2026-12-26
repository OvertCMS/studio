//! OvertCMS Studio for the desktop.
//!
//! The window shows Studio, served by the app's own server on 127.0.0.1 (`server/`), which also
//! runs the site's code, builds and preview on this computer and passes everything else to Core or
//! OvertCMS Cloud.

mod canvas;
mod keep_awake;
mod menu;
pub mod process_guard;
mod secrets;
mod server;
mod settings;
mod state;
mod updates;
#[cfg(target_os = "macos")]
mod webkit;
mod webview2;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::webview::{NewWindowResponse, PageLoadEvent};
use tauri::{Manager, PhysicalPosition, PhysicalSize, UserAttentionType, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_opener::OpenerExt;

static ALLOW_FORCE_QUIT: AtomicBool = AtomicBool::new(false);
static QUIT_PROMPT_OPEN: AtomicBool = AtomicBool::new(false);

pub fn allow_force_quit() {
    ALLOW_FORCE_QUIT.store(true, Ordering::SeqCst);
}

#[cfg(target_os = "windows")]
fn activate_windows_foreground(hwnd: windows::Win32::Foundation::HWND) {
    use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
    use windows::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, GetWindowThreadProcessId, SetForegroundWindow,
    };
    unsafe {
        let fg = GetForegroundWindow();
        if fg == hwnd {
            return;
        }
        let cur_tid = GetCurrentThreadId();
        let fg_tid = if fg.0.is_null() { 0 } else { GetWindowThreadProcessId(fg, None) };
        let attached = cur_tid != 0 && fg_tid != 0 && cur_tid != fg_tid && AttachThreadInput(cur_tid, fg_tid, true).as_bool();
        let _ = SetForegroundWindow(hwnd);
        if attached {
            let _ = AttachThreadInput(cur_tid, fg_tid, false);
        }
    }
}

/// Unminimizes (when minimized), shows, and brings the main Studio window to the foreground.
pub fn reveal_main_window(app: &tauri::AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(win) = handle.get_window("main") {
            if win.is_minimized().unwrap_or(false) {
                let _ = win.unminimize();
            }
            let _ = win.show();
            let _ = win.set_focus();
            #[cfg(target_os = "windows")]
            if let Ok(hwnd) = win.hwnd() {
                activate_windows_foreground(hwnd);
            }
        }
        if let Some(wv) = handle.get_webview("main") {
            let _ = wv.set_focus();
        }
        #[cfg(target_os = "macos")]
        webkit::activate_app();
    });
}

/// Sets or clears the macOS Dock icon badge (suppressed if the main window is currently focused).
pub fn set_dock_badge(app: &tauri::AppHandle, label: Option<&str>) {
    let focused = app
        .get_window("main")
        .and_then(|w| w.is_focused().ok())
        .unwrap_or(false);
    let next = if focused { None } else { label.map(|s| s.to_string()) };
    #[cfg(target_os = "macos")]
    {
        let _ = app.run_on_main_thread(move || {
            webkit::set_dock_badge(next.as_deref());
        });
    }
    #[cfg(not(target_os = "macos"))]
    let _ = next;
}

/// Requests gentle Dock/taskbar user attention when Studio is unfocused.
pub fn request_attention(app: &tauri::AppHandle) {
    if let Some(win) = app.get_window("main") {
        if !win.is_focused().unwrap_or(false) {
            let _ = win.request_user_attention(Some(UserAttentionType::Informational));
        }
    }
}

pub(crate) fn confirm_quit_if_busy(app: &tauri::AppHandle) -> bool {
    if ALLOW_FORCE_QUIT.load(Ordering::SeqCst) {
        return false;
    }
    let busy = app
        .try_state::<state::Shared>()
        .is_some_and(|st| st.has_active_work());
    if !busy {
        return false;
    }
    if QUIT_PROMPT_OPEN.swap(true, Ordering::SeqCst) {
        return true;
    }
    let handle = app.clone();
    app.dialog()
        .message("An agent is still working. Quitting now will stop it immediately.")
        .title("Quit OvertCMS Studio?")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Quit Anyway".to_string(),
            "Keep Working".to_string(),
        ))
        .show(move |confirmed| {
            QUIT_PROMPT_OPEN.store(false, Ordering::SeqCst);
            if confirmed {
                ALLOW_FORCE_QUIT.store(true, Ordering::SeqCst);
                if let Some(st) = handle.try_state::<state::Shared>() {
                    cleanup_on_exit(&st);
                }
                handle.exit(0);
            }
        });
    true
}

/// The window's size the first time, and the smallest it may be.
const SIZE: (f64, f64) = (1440.0, 900.0);
const MIN: (f64, f64) = (960.0, 620.0);

/// Keeps an exclusive OS file lock for the process lifetime so two Studio instances never fight
/// over the same local Core SQLite database or ports.
#[allow(dead_code)]
struct SingleInstanceGuard(std::fs::File);

fn activation_socket_path(config_dir: &std::path::Path) -> std::path::PathBuf {
    config_dir.join("studio.sock")
}

fn activation_port_path(config_dir: &std::path::Path) -> std::path::PathBuf {
    config_dir.join("studio.focus-port")
}

pub(crate) fn cleanup_activation_files(config_dir: &std::path::Path) {
    let _ = std::fs::remove_file(activation_socket_path(config_dir));
    let _ = std::fs::remove_file(activation_port_path(config_dir));
}

/// Stops child services (`agents`, `dev`, `local_core`) and removes single-instance activation files.
pub(crate) fn cleanup_on_exit(st: &state::AppState) {
    st.agents.stop_all();
    st.dev.stop_now();
    st.local_core.stop_now();
    cleanup_activation_files(&st.config_dir);
}

fn signal_existing_instance(config_dir: &std::path::Path) {
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::net::UnixStream;
        if let Ok(mut stream) = UnixStream::connect(activation_socket_path(config_dir)) {
            let _ = stream.write_all(b"focus\n");
        }
    }
    #[cfg(windows)]
    {
        use std::io::Write;
        if let Ok(raw) = std::fs::read_to_string(activation_port_path(config_dir)) {
            if let Ok(port) = raw.trim().parse::<u16>() {
                if let Ok(mut stream) = std::net::TcpStream::connect(("127.0.0.1", port)) {
                    let _ = stream.write_all(b"focus\n");
                }
            }
        }
    }
    #[cfg(all(not(unix), not(windows)))]
    let _ = config_dir;
}

fn start_activation_listener(app: tauri::AppHandle, config_dir: std::path::PathBuf) {
    #[cfg(unix)]
    {
        use std::os::unix::net::UnixListener;
        let path = activation_socket_path(&config_dir);
        let _ = std::fs::remove_file(&path);
        if let Ok(listener) = UnixListener::bind(&path) {
            std::thread::spawn(move || {
                for stream in listener.incoming() {
                    if stream.is_ok() {
                        reveal_main_window(&app);
                    }
                }
            });
        }
    }
    #[cfg(windows)]
    {
        if let Ok(listener) = std::net::TcpListener::bind(("127.0.0.1", 0)) {
            if let Ok(addr) = listener.local_addr() {
                let _ = std::fs::write(activation_port_path(&config_dir), addr.port().to_string());
                std::thread::spawn(move || {
                    for stream in listener.incoming() {
                        if stream.is_ok() {
                            reveal_main_window(&app);
                        }
                    }
                });
            }
        }
    }
    #[cfg(all(not(unix), not(windows)))]
    let _ = (app, config_dir);
}

fn acquire_single_instance(config_dir: &std::path::Path) -> Option<SingleInstanceGuard> {
    let _ = std::fs::create_dir_all(config_dir);
    let path = config_dir.join("studio.lock");
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // Exclusive sharing (0) guarantees only one Studio process holds `studio.lock`, and Windows
        // automatically releases the lock handle if the process crashes or is killed.
        let mut tries = 0;
        loop {
            match std::fs::OpenOptions::new().create(true).read(true).write(true).share_mode(0).open(&path) {
                Ok(file) => return Some(SingleInstanceGuard(file)),
                Err(_) => {
                    tries += 1;
                    if tries > 30 {
                        return None;
                    }
                    std::thread::sleep(std::time::Duration::from_millis(100));
                }
            }
        }
    }
    #[cfg(not(windows))]
    {
        let file = std::fs::OpenOptions::new().create(true).read(true).write(true).open(&path).ok()?;
        #[cfg(unix)]
        {
            use std::os::unix::io::AsRawFd;
            // After an update the old Studio is still quitting as the new one starts: give it a moment.
            let mut tries = 0;
            while unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
                tries += 1;
                if tries > 30 {
                    return None;
                }
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
        }
        Some(SingleInstanceGuard(file))
    }
}

fn bounds_visible_on_rects(bounds: &settings::WindowBounds, monitors: &[(i32, i32, u32, u32)]) -> bool {
    if monitors.is_empty() || bounds.width < 600 || bounds.height < 400 {
        return false;
    }
    let cx = bounds.x.saturating_add((bounds.width / 2) as i32);
    let cy = bounds.y.saturating_add(40);
    monitors.iter().any(|&(mx, my, mw, mh)| {
        let left = mx - 2;
        let top = my - 2;
        let right = mx.saturating_add(mw as i32) + 2;
        let bottom = my.saturating_add(mh as i32) + 2;
        cx >= left && cx <= right && cy >= top && cy <= bottom
    })
}

fn bounds_visible_on_any_monitor(bounds: &settings::WindowBounds, window: &tauri::WebviewWindow) -> bool {
    let Ok(monitors) = window.available_monitors() else {
        return false;
    };
    let rects: Vec<(i32, i32, u32, u32)> = monitors
        .iter()
        .map(|m| {
            let pos = m.position();
            let size = m.size();
            (pos.x, pos.y, size.width, size.height)
        })
        .collect();
    bounds_visible_on_rects(bounds, &rects)
}

fn capture_window_bounds(window: &tauri::WebviewWindow) -> Option<settings::WindowBounds> {
    if window.is_minimized().unwrap_or(false) || window.is_fullscreen().unwrap_or(false) {
        return None;
    }
    let pos = window.outer_position().ok()?;
    let size = window.inner_size().ok()?;
    if size.width < 600 || size.height < 400 {
        return None;
    }
    Some(settings::WindowBounds {
        x: pos.x,
        y: pos.y,
        width: size.width,
        height: size.height,
        maximized: window.is_maximized().unwrap_or(false),
    })
}

fn open_startup_recovery_window(app: &tauri::App, config_dir: &std::path::Path, err_msg: &str) {
    let logs_dir = config_dir.join("logs");
    let recent = std::fs::read(logs_dir.join("core.log"))
        .ok()
        .map(|raw| {
            // Redacted first: half a line would hide what a secret in it is.
            let clean = server::diagnostics::redact_text(&String::from_utf8_lossy(&raw));
            server::diagnostics::tail(&clean, 3500).to_string()
        })
        .unwrap_or_default();
    let esc = |s: &str| {
        s.replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
            .replace('"', "&quot;")
    };
    let html = format!(
        "<!doctype html><html><head><meta charset='utf-8'><title>OvertCMS Studio Recovery</title>\
        <style>body{{font-family:-apple-system,BlinkMacSystemFont,system-ui,sans-serif;background:#161616;color:#efefef;margin:0;padding:28px;line-height:1.5}}\
        h1{{font-size:18px;margin:0 0 8px}}p{{color:#b4b4b4;font-size:14px;margin:0 0 16px}}\
        pre{{background:#0e0e0e;border:1px solid #2b2b2b;border-radius:8px;padding:12px;font-size:12px;overflow:auto;max-height:220px;white-space:pre-wrap;color:#d6d6d6}}\
        .row{{display:flex;gap:10px;margin-top:16px}}\
        a{{display:inline-block;padding:8px 14px;border-radius:6px;text-decoration:none;font-size:13px;font-weight:500;background:#2a2a2a;color:#fff;border:1px solid #3a3a3a}}\
        a.pri{{background:#efefef;color:#111;border-color:#efefef}}</style></head><body>\
        <h1>OvertCMS Studio could not start</h1>\
        <p>{}</p>\
        {}<div class='row'>\
        <a class='pri' href='https://startup-recovery.invalid/logs'>Open Logs Folder</a>\
        <a href='https://startup-recovery.invalid/releases'>Download Latest Release</a>\
        <a href='https://startup-recovery.invalid/quit'>Quit</a></div></body></html>",
        esc(err_msg),
        if recent.is_empty() {
            String::new()
        } else {
            format!("<pre>{}</pre>", esc(&recent))
        }
    );
    let encoded = percent_encoding::utf8_percent_encode(&html, percent_encoding::NON_ALPHANUMERIC).to_string();
    let url: url::Url = match format!("data:text/html;charset=utf-8,{encoded}").parse() {
        Ok(url) => url,
        Err(e) => return recovery_window_failed(app.handle(), config_dir, err_msg, &e.to_string()),
    };
    let logs_path = logs_dir;
    let handle = app.handle().clone();
    let opened = WebviewWindowBuilder::new(app, "recovery", WebviewUrl::External(url))
        .title("OvertCMS Studio — Recovery")
        .inner_size(580.0, 440.0)
        .center()
        .on_navigation(move |u| {
            if u.host_str() == Some("startup-recovery.invalid") {
                match u.path() {
                    "/logs" => {
                        let _ = std::fs::create_dir_all(&logs_path);
                        let _ = handle.opener().reveal_item_in_dir(&logs_path);
                    }
                    "/releases" => {
                        let _ = handle.opener().open_url(updates::RELEASES_PAGE_URL, None::<&str>);
                    }
                    "/quit" => {
                        handle.exit(1);
                    }
                    _ => {}
                }
                return false;
            }
            u.scheme() == "data"
        })
        .build();
    if let Err(e) = opened {
        recovery_window_failed(app.handle(), config_dir, err_msg, &e.to_string());
    }
}

/// Even the recovery window did not open: the reason goes to the log, and a system dialog says it.
fn recovery_window_failed(app: &tauri::AppHandle, config_dir: &std::path::Path, err_msg: &str, why: &str) {
    use std::io::Write;
    use tauri_plugin_dialog::DialogExt;
    let line = format!("{err_msg} The recovery window did not open: {why}");
    eprintln!("OvertCMS Studio: {line}");
    let logs = config_dir.join("logs");
    let _ = std::fs::create_dir_all(&logs);
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(logs.join("studio.log")) {
        let _ = writeln!(f, "{line}");
    }
    let quit = app.clone();
    app.dialog()
        .message(err_msg)
        .title("OvertCMS Studio could not start")
        .kind(tauri_plugin_dialog::MessageDialogKind::Error)
        .show(move |_| quit.exit(1));
}

pub fn run() {
    // One TLS backend for the proxy and the WebSocket relay (ring: no system crypto library needed).
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            let config_dir = app.path().app_config_dir()?;
            let Some(instance_guard) = acquire_single_instance(&config_dir) else {
                signal_existing_instance(&config_dir);
                app.handle().exit(0);
                return Ok(());
            };
            app.manage(instance_guard);
            start_activation_listener(app.handle().clone(), config_dir.clone());
            // Reap any orphaned child processes left behind by a prior crashed Studio process on this boot.
            let _ = process_guard::reap_orphans(&config_dir);

            let settings = settings::Settings::load(&config_dir);
            let saved_bounds = settings.window.clone();
            let version = app.package_info().version.to_string();
            let st = state::AppState::new(app.handle().clone(), config_dir.clone(), settings, version);
            let (port, _preview_port) = match tauri::async_runtime::block_on(server::start(st.clone())) {
                Ok(ports) => ports,
                Err(err) => {
                    open_startup_recovery_window(app, &config_dir, &format!("The local Studio server failed to start: {err}"));
                    return Ok(());
                }
            };
            tauri::async_runtime::spawn(canvas::Canvas::watch(st.clone()));
            keep_awake::spawn(st.clone());
            updates::spawn_background_checks(st.clone());
            server::diagnostics::spawn_watchdog(st.clone());
            app.manage(st.clone());
            let origin = format!("http://127.0.0.1:{port}");
            let url = format!("{origin}/__desktop/enter?t={}", st.token);
            // Development builds say where they are, to test the server from a terminal.
            #[cfg(debug_assertions)]
            eprintln!("OvertCMS Studio: {url}");

            let ours = move |u: &url::Url| u.scheme() == "http" && matches!(u.host_str(), Some("127.0.0.1") | Some("localhost")) && u.port() == Some(port);
            let opener = app.handle().clone();
            let opener_new = app.handle().clone();
            let opener_away = app.handle().clone();
            let home = format!("{origin}/");
            let downloads = app.path().download_dir().ok();

            #[allow(unused_mut)]
            let mut builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url.parse()?))
                .title("OvertCMS Studio")
                .inner_size(SIZE.0, SIZE.1)
                .min_inner_size(MIN.0, MIN.1)
                .center()
                .visible(false)
                .disable_drag_drop_handler()
                // Frames (the site's preview, its embeds) may go anywhere on the web; other kinds of
                // address (mail, phone) open in the app that handles them.
                .on_navigation(move |u| {
                    if matches!(u.scheme(), "http" | "https" | "about" | "blob" | "data") {
                        return true;
                    }
                    if matches!(u.scheme(), "mailto" | "tel") {
                        let _ = opener.opener().open_url(u.as_str(), None::<&str>);
                    }
                    false
                })
                // Studio itself never leaves its own server: a page elsewhere opens in the person's
                // browser instead, and the window goes back to Studio.
                .on_page_load(move |w, payload| {
                    let u = payload.url();
                    if !ours(u) && matches!(u.scheme(), "http" | "https") {
                        let _ = opener_away.opener().open_url(u.as_str(), None::<&str>);
                        if let Ok(back) = home.parse() {
                            let _ = w.navigate(back);
                        }
                        return;
                    }
                    if matches!(payload.event(), PageLoadEvent::Finished) {
                        let _ = w.show();
                    }
                })
                // New windows (links that open in a new tab) open in the person's browser.
                .on_new_window(move |u, _features| {
                    if matches!(u.scheme(), "http" | "https" | "mailto") {
                        let _ = opener_new.opener().open_url(u.as_str(), None::<&str>);
                    }
                    NewWindowResponse::Deny
                })
                // Anything else the page downloads goes to Downloads.
                .on_download(move |_w, event| {
                    if let tauri::webview::DownloadEvent::Requested { destination, .. } = event {
                        if let (Some(dir), Some(name)) = (downloads.as_ref(), destination.file_name().map(|n| n.to_owned())) {
                            *destination = dir.join(name);
                        }
                    }
                    true
                });

            #[cfg(target_os = "macos")]
            {
                // Studio's own heads are the title bar: the traffic lights sit in the sidebar's
                // 40px head, centred on its row.
                builder = builder
                    .title_bar_style(tauri::TitleBarStyle::Overlay)
                    .hidden_title(true)
                    .traffic_light_position(tauri::LogicalPosition::new(16.0, 22.0));
            }

            let window = builder.build()?;
            // Restore saved window bounds only if still visible on a connected display.
            // If an external monitor was unplugged, keep default centered bounds without clobbering saved ones
            // until the user explicitly moves or resizes the window.
            let allow_bounds_save = Arc::new(AtomicBool::new(saved_bounds.is_none()));
            if let Some(ref b) = saved_bounds {
                if bounds_visible_on_any_monitor(b, &window) {
                    let _ = window.set_position(PhysicalPosition::new(b.x, b.y));
                    let _ = window.set_size(PhysicalSize::new(b.width, b.height));
                    if b.maximized {
                        let _ = window.maximize();
                    }
                    allow_bounds_save.store(true, Ordering::SeqCst);
                }
            }

            // Placing the window is not the person moving it: only a change from here on is remembered.
            let placed = capture_window_bounds(&window);

            let pending_save: Arc<Mutex<Option<tauri::async_runtime::JoinHandle<()>>>> = Arc::new(Mutex::new(None));
            let close_app = app.handle().clone();
            let ev_st = st.clone();
            let ev_win = window.clone();
            let ev_allow = allow_bounds_save.clone();
            let ev_pending = pending_save.clone();
            window.on_window_event(move |ev| match ev {
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    if ev_allow.load(Ordering::SeqCst) {
                        if let Some(b) = capture_window_bounds(&ev_win) {
                            ev_st.update(|s| s.window = Some(b));
                        }
                    }
                    if confirm_quit_if_busy(&close_app) {
                        api.prevent_close();
                    }
                }
                tauri::WindowEvent::Focused(true) => {
                    set_dock_badge(&close_app, None);
                }
                tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_) => {
                    if !ev_allow.load(Ordering::SeqCst) {
                        if capture_window_bounds(&ev_win) == placed {
                            return;
                        }
                        ev_allow.store(true, Ordering::SeqCst);
                    }
                    if let Ok(mut guard) = ev_pending.lock() {
                        if let Some(h) = guard.take() {
                            h.abort();
                        }
                        let st2 = ev_st.clone();
                        let win2 = ev_win.clone();
                        *guard = Some(tauri::async_runtime::spawn(async move {
                            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
                            if let Some(b) = capture_window_bounds(&win2) {
                                st2.update(|s| s.window = Some(b));
                            }
                        }));
                    }
                }
                _ => {}
            });
            menu::install(app)?;
            app.on_menu_event(menu::handle_event);
            // A page that never finishes loading still gets a window.
            let w = window.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_secs(4)).await;
                let _ = w.show();
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building OvertCMS Studio")
        .run(|app, event| {
            match event {
                #[cfg(target_os = "macos")]
                tauri::RunEvent::Reopen { .. } => {
                    reveal_main_window(app);
                }
                tauri::RunEvent::ExitRequested { api, .. } => {
                    if confirm_quit_if_busy(app) {
                        api.prevent_exit();
                    }
                }
                tauri::RunEvent::Exit => {
                    set_dock_badge(app, None);
                    // Quitting stops active AI agent subprocesses, the site's dev server, and bundled local Core.
                    if let Some(st) = app.try_state::<state::Shared>() {
                        cleanup_on_exit(&st);
                    }
                }
                _ => {}
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cleanup_activation_files_removes_socket_and_port_markers() {
        let dir = std::env::temp_dir().join(format!("studio-lib-exit-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let sock = activation_socket_path(&dir);
        let port = activation_port_path(&dir);
        std::fs::write(&sock, b"1").unwrap();
        std::fs::write(&port, b"12345").unwrap();
        cleanup_activation_files(&dir);
        assert!(!sock.exists());
        assert!(!port.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn window_bounds_visibility_rejects_offscreen_and_undersized_bounds() {
        let monitors = [(0, 0, 1920, 1080), (1920, 0, 2560, 1440)];
        let on_primary = settings::WindowBounds {
            x: 100,
            y: 80,
            width: 1200,
            height: 800,
            maximized: false,
        };
        assert!(bounds_visible_on_rects(&on_primary, &monitors));

        let on_secondary = settings::WindowBounds {
            x: 2000,
            y: 120,
            width: 1280,
            height: 900,
            maximized: true,
        };
        assert!(bounds_visible_on_rects(&on_secondary, &monitors));

        let unplugged_monitor = settings::WindowBounds {
            x: 5000,
            y: 100,
            width: 1200,
            height: 800,
            maximized: false,
        };
        assert!(!bounds_visible_on_rects(&unplugged_monitor, &monitors));

        let too_small = settings::WindowBounds {
            x: 100,
            y: 80,
            width: 400,
            height: 300,
            maximized: false,
        };
        assert!(!bounds_visible_on_rects(&too_small, &monitors));
        assert!(!bounds_visible_on_rects(&on_primary, &[]));
    }
}
