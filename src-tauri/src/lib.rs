//! OvertCMS Studio for the desktop.
//!
//! The window shows Studio, served by the app's own server on 127.0.0.1 (`server/`), which also
//! runs the site's code, builds and preview on this computer and passes everything else to Core or
//! OvertCMS Cloud. See DESKTOP.md in the repository for the whole picture.

mod canvas;
mod secrets;
mod server;
mod settings;
mod state;
#[cfg(target_os = "macos")]
mod webkit;

use tauri::webview::{NewWindowResponse, PageLoadEvent};
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_opener::OpenerExt;

/// The window's size the first time, and the smallest it may be.
const SIZE: (f64, f64) = (1440.0, 900.0);
const MIN: (f64, f64) = (960.0, 620.0);

pub fn run() {
    // One TLS backend for the proxy and the WebSocket relay (ring: no system crypto library needed).
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let config_dir = app.path().app_config_dir()?;
            let settings = settings::Settings::load(&config_dir);
            let version = app.package_info().version.to_string();
            let st = state::AppState::new(app.handle().clone(), config_dir, settings, version);
            let (port, _preview_port) = tauri::async_runtime::block_on(server::start(st.clone()))?;
            tauri::async_runtime::spawn(canvas::Canvas::watch(st.clone()));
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

            let mut builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url.parse()?))
                .title("OvertCMS Studio")
                .inner_size(SIZE.0, SIZE.1)
                .min_inner_size(MIN.0, MIN.1)
                .center()
                .visible(false)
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
            // Quitting stops the site's dev server and bundled local Core with the app.
            if let tauri::RunEvent::Exit = event {
                if let Some(st) = app.try_state::<state::Shared>() {
                    st.dev.stop_now();
                    st.local_core.stop_now();
                }
            }
        });
}
