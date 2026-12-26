//! Native desktop application menu bar (macOS App / File / Edit / View / Window / Help).
//!
//! Menu items emit `{"type": "menu-action", "action": "..."}` onto Studio's desktop SSE event bus
//! (`AppState::events`), except native OS actions (Edit roles, Window roles, Check for Updates,
//! Documentation) which are handled directly in Rust.

use crate::state::Shared;
use serde_json::json;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::menu::{AboutMetadata, MenuBuilder, MenuEvent, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};
use tauri::{App, AppHandle, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
use tauri_plugin_opener::OpenerExt;

const DOCS_URL: &str = "https://docs.overtcms.com";
static LAST_CLOSE_TAB: Mutex<Option<Instant>> = Mutex::new(None);

fn build_about_metadata(version: &str) -> AboutMetadata<'static> {
    AboutMetadata {
        name: Some("OvertCMS Studio".into()),
        version: Some(version.to_string()),
        ..Default::default()
    }
}

#[cfg(any(not(target_os = "macos"), test))]
fn next_fullscreen_state(current: bool) -> bool {
    !current
}

pub fn install(app: &App) -> tauri::Result<()> {
    let handle = app.handle();
    let about_meta = build_about_metadata(&handle.package_info().version.to_string());

    #[cfg(target_os = "macos")]
    let check_updates = MenuItemBuilder::with_id("check-updates", "Check for Updates…").build(handle)?;
    let settings = MenuItemBuilder::with_id("open-settings", "Settings…")
        .accelerator("CmdOrCtrl+,")
        .build(handle)?;

    let new_chat = MenuItemBuilder::with_id("new-chat", "New Chat")
        .accelerator("CmdOrCtrl+N")
        .build(handle)?;
    let new_site = MenuItemBuilder::with_id("new-site", "New Site…")
        .accelerator("CmdOrCtrl+Shift+N")
        .build(handle)?;
    let new_canvas_tab = MenuItemBuilder::with_id("new-canvas-tab", "New Canvas Tab")
        .accelerator("CmdOrCtrl+T")
        .build(handle)?;
    let close_tab = MenuItemBuilder::with_id("close-tab", "Close Tab")
        .accelerator("CmdOrCtrl+W")
        .build(handle)?;
    let open_media = MenuItemBuilder::with_id("open-media", "Media")
        .accelerator("CmdOrCtrl+Shift+M")
        .build(handle)?;
    let open_forms = MenuItemBuilder::with_id("open-forms", "Forms")
        .accelerator("CmdOrCtrl+Shift+F")
        .build(handle)?;
    let open_sites = MenuItemBuilder::with_id("open-sites", "All Sites").build(handle)?;
    let publish = MenuItemBuilder::with_id("open-publish", "Publish…")
        .accelerator("CmdOrCtrl+P")
        .build(handle)?;
    // Deliberately no Cmd+W accelerator so Cmd+W closes the active Canvas tab.
    let close_window = MenuItemBuilder::with_id("close-window", "Close Window")
        .accelerator("CmdOrCtrl+Shift+W")
        .build(handle)?;
    // Custom Quit item so Cmd+Q routes through Rust's busy-work confirmation instead of macOS `terminate:`.
    let quit_app = MenuItemBuilder::with_id("quit-app", "Quit OvertCMS Studio")
        .accelerator("CmdOrCtrl+Q")
        .build(handle)?;

    let command_palette = MenuItemBuilder::with_id("command-palette", "Command Palette…")
        .accelerator("CmdOrCtrl+K")
        .build(handle)?;
    let toggle_sidebar = MenuItemBuilder::with_id("toggle-sidebar", "Toggle Sidebar")
        .accelerator("CmdOrCtrl+\\")
        .build(handle)?;
    let toggle_preview = MenuItemBuilder::with_id("toggle-preview", "Toggle Preview")
        .accelerator("CmdOrCtrl+Shift+B")
        .build(handle)?;
    let stop_agent = MenuItemBuilder::with_id("stop-agent", "Stop Agent")
        .accelerator("CmdOrCtrl+.")
        .build(handle)?;
    let reload_preview = MenuItemBuilder::with_id("reload-preview", "Reload Preview")
        .accelerator("CmdOrCtrl+Shift+R")
        .build(handle)?;
    let nav_back = MenuItemBuilder::with_id("nav-back", "Back")
        .accelerator("CmdOrCtrl+[")
        .build(handle)?;
    let nav_forward = MenuItemBuilder::with_id("nav-forward", "Forward")
        .accelerator("CmdOrCtrl+]")
        .build(handle)?;
    let zoom_in = MenuItemBuilder::with_id("zoom-in", "Zoom In")
        .accelerator("CmdOrCtrl+=")
        .build(handle)?;
    let zoom_out = MenuItemBuilder::with_id("zoom-out", "Zoom Out")
        .accelerator("CmdOrCtrl+-")
        .build(handle)?;
    let zoom_reset = MenuItemBuilder::with_id("zoom-reset", "Actual Size")
        .accelerator("CmdOrCtrl+0")
        .build(handle)?;

    let shortcuts = MenuItemBuilder::with_id("keyboard-shortcuts", "Keyboard Shortcuts").build(handle)?;
    let export_diagnostics = MenuItemBuilder::with_id("export-diagnostics", "Export Support Diagnostics…").build(handle)?;
    let docs = MenuItemBuilder::with_id("open-docs", "OvertCMS Documentation").build(handle)?;
    let check_updates_help = MenuItemBuilder::with_id("check-updates-help", "Check for Updates…").build(handle)?;

    #[cfg(target_os = "macos")]
    let app_menu = SubmenuBuilder::new(handle, "OvertCMS Studio")
        .item(&PredefinedMenuItem::about(handle, Some("About OvertCMS Studio"), Some(about_meta.clone()))?)
        .item(&check_updates)
        .separator()
        .item(&settings)
        .separator()
        .item(&PredefinedMenuItem::services(handle, None)?)
        .separator()
        .item(&PredefinedMenuItem::hide(handle, Some("Hide OvertCMS Studio"))?)
        .item(&PredefinedMenuItem::hide_others(handle, None)?)
        .item(&PredefinedMenuItem::show_all(handle, None)?)
        .separator()
        .item(&quit_app)
        .build()?;

    #[allow(unused_mut)]
    let mut file_builder = SubmenuBuilder::new(handle, "File")
        .item(&new_chat)
        .item(&new_site)
        .item(&new_canvas_tab)
        .item(&close_tab)
        .separator()
        .item(&open_media)
        .item(&open_forms)
        .item(&open_sites)
        .separator()
        .item(&publish)
        .separator();
    #[cfg(not(target_os = "macos"))]
    {
        file_builder = file_builder.item(&settings).separator();
    }
    file_builder = file_builder.item(&close_window);
    #[cfg(not(target_os = "macos"))]
    {
        file_builder = file_builder.separator().item(&quit_app);
    }
    let file_menu = file_builder.build()?;

    #[allow(unused_mut)]
    let mut edit_builder = SubmenuBuilder::new(handle, "Edit");
    #[cfg(not(target_os = "linux"))]
    {
        edit_builder = edit_builder
            .item(&PredefinedMenuItem::undo(handle, None)?)
            .item(&PredefinedMenuItem::redo(handle, None)?)
            .separator();
    }
    let edit_menu = edit_builder
        .item(&PredefinedMenuItem::cut(handle, None)?)
        .item(&PredefinedMenuItem::copy(handle, None)?)
        .item(&PredefinedMenuItem::paste(handle, None)?)
        .item(&PredefinedMenuItem::select_all(handle, None)?)
        .build()?;

    #[allow(unused_mut)]
    let mut view_builder = SubmenuBuilder::new(handle, "View")
        .item(&command_palette)
        .separator()
        .item(&toggle_sidebar)
        .item(&toggle_preview)
        .item(&stop_agent)
        .separator()
        .item(&reload_preview)
        .item(&nav_back)
        .item(&nav_forward)
        .separator()
        .item(&zoom_in)
        .item(&zoom_out)
        .item(&zoom_reset)
        .separator();
    #[cfg(target_os = "macos")]
    {
        view_builder = view_builder.item(&PredefinedMenuItem::fullscreen(handle, None)?);
    }
    #[cfg(not(target_os = "macos"))]
    {
        let toggle_fullscreen = MenuItemBuilder::with_id("toggle-fullscreen", "Toggle Full Screen")
            .accelerator("F11")
            .build(handle)?;
        view_builder = view_builder.item(&toggle_fullscreen);
    }
    let view_menu = view_builder.build()?;

    #[allow(unused_mut)]
    let mut window_builder = SubmenuBuilder::new(handle, "Window")
        .item(&PredefinedMenuItem::minimize(handle, None)?)
        .item(&PredefinedMenuItem::maximize(handle, None)?);
    #[cfg(target_os = "macos")]
    {
        window_builder = window_builder
            .separator()
            .item(&MenuItemBuilder::with_id("bring-all-to-front", "Bring All to Front").build(handle)?);
    }
    let window_menu = window_builder.build()?;

    #[allow(unused_mut)]
    let mut help_builder = SubmenuBuilder::new(handle, "Help")
        .item(&shortcuts)
        .item(&docs)
        .separator()
        .item(&export_diagnostics)
        .separator()
        .item(&check_updates_help);
    #[cfg(not(target_os = "macos"))]
    {
        help_builder = help_builder
            .separator()
            .item(&PredefinedMenuItem::about(handle, Some("About OvertCMS Studio"), Some(about_meta))?);
    }
    let help_menu = help_builder.build()?;

    #[allow(unused_mut)]
    let mut menu_builder = MenuBuilder::new(handle);
    #[cfg(target_os = "macos")]
    {
        menu_builder = menu_builder.item(&app_menu);
    }
    let menu = menu_builder
        .item(&file_menu)
        .item(&edit_menu)
        .item(&view_menu)
        .item(&window_menu)
        .item(&help_menu)
        .build()?;

    app.set_menu(menu)?;
    Ok(())
}

pub fn handle_event(app: &AppHandle, event: MenuEvent) {
    let id = event.id().as_ref();
    match id {
        "check-updates" | "check-updates-help" => {
            if let Some(st) = app.try_state::<Shared>() {
                let st = st.inner().clone();
                tauri::async_runtime::spawn(async move {
                    crate::updates::check_from_menu(st).await;
                });
            }
        }
        "open-docs" => {
            let _ = app.opener().open_url(DOCS_URL, None::<&str>);
        }
        "export-diagnostics" => {
            if let Some(st) = app.try_state::<Shared>() {
                let st = st.inner().clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(msg) = crate::server::diagnostics::export(&st).await {
                        st.app
                            .dialog()
                            .message(msg)
                            .title("Diagnostics could not be saved")
                            .kind(MessageDialogKind::Error)
                            .show(|_| {});
                    }
                });
            }
        }
        "close-tab" => {
            // Suppress Cmd+W auto-repeat so holding the key closes one tab rather than wiping every tab.
            if let Ok(mut last) = LAST_CLOSE_TAB.lock() {
                let now = Instant::now();
                // A repeat counts as the last press, so a key held down stays one press.
                let repeat = last.replace(now).is_some_and(|t| now.duration_since(t) < Duration::from_millis(220));
                if repeat {
                    return;
                }
            }
            if let Some(st) = app.try_state::<Shared>() {
                let _ = st.events.send(json!({ "type": "menu-action", "action": "close-tab" }));
            }
        }
        "close-window" => {
            // Use `get_window` (not `get_webview_window`), which works even when Canvas child webviews are attached.
            if let Some(win) = app.get_window("main") {
                let _ = win.close();
            }
        }
        "quit-app" => {
            if !crate::confirm_quit_if_busy(app) {
                app.exit(0);
            }
        }
        "bring-all-to-front" => {
            if let Some(win) = app.get_window("main") {
                let _ = win.show();
                let _ = win.set_focus();
            }
        }
        #[cfg(not(target_os = "macos"))]
        "toggle-fullscreen" => {
            if let Some(win) = app.get_window("main") {
                let next = next_fullscreen_state(win.is_fullscreen().unwrap_or(false));
                let _ = win.set_fullscreen(next);
            }
        }
        action => {
            if let Some(win) = app.get_window("main") {
                let _ = win.show();
                let _ = win.set_focus();
            }
            if let Some(wv) = app.get_webview("main") {
                let _ = wv.set_focus();
            }
            if let Some(st) = app.try_state::<Shared>() {
                let _ = st.events.send(json!({ "type": "menu-action", "action": action }));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn about_metadata_includes_app_name_and_version() {
        let meta = build_about_metadata("0.4.2");
        assert_eq!(meta.name.as_deref(), Some("OvertCMS Studio"));
        assert_eq!(meta.version.as_deref(), Some("0.4.2"));
    }

    #[test]
    fn toggle_fullscreen_flips_current_state() {
        assert!(next_fullscreen_state(false));
        assert!(!next_fullscreen_state(true));
    }
}
