//! Prevents system idle sleep while an AI agent turn or site build is actively running,
//! releasing the assertion after a short grace window once work finishes.

use crate::state::Shared;
use std::time::{Duration, Instant};

#[cfg(target_os = "macos")]
pub fn spawn(st: Shared) {
    tauri::async_runtime::spawn(async move {
        let mut child: Option<tokio::process::Child> = None;
        let mut idle_since: Option<Instant> = None;
        let pid = std::process::id().to_string();

        loop {
            tokio::time::sleep(Duration::from_secs(2)).await;
            let active = st.has_active_work();

            if active {
                idle_since = None;
                let still_running = child
                    .as_mut()
                    .and_then(|c| c.try_wait().ok())
                    .is_some_and(|status| status.is_none());
                if !still_running {
                    child = spawn_caffeinate(&pid);
                }
            } else if child.is_some() {
                let since = *idle_since.get_or_insert_with(Instant::now);
                if since.elapsed() >= IDLE_GRACE {
                    if let Some(mut c) = child.take() {
                        let _ = c.kill().await;
                        let _ = c.wait().await;
                    }
                    idle_since = None;
                }
            }
        }
    });
}

#[cfg(target_os = "macos")]
fn spawn_caffeinate(pid: &str) -> Option<tokio::process::Child> {
    use std::process::Stdio;
    let mut cmd = tokio::process::Command::new("/usr/bin/caffeinate");
    cmd.args(["-i", "-w", pid])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    cmd.spawn().ok()
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
const IDLE_GRACE: Duration = Duration::from_secs(60);

#[cfg(target_os = "windows")]
pub fn spawn(st: Shared) {
    use windows::Win32::System::Power::{SetThreadExecutionState, ES_CONTINUOUS, ES_SYSTEM_REQUIRED};
    // `SetThreadExecutionState` is per-OS-thread, so keep the set/clear loop on one dedicated thread.
    std::thread::spawn(move || {
        let mut holding = false;
        let mut idle_since: Option<Instant> = None;
        loop {
            std::thread::sleep(Duration::from_secs(2));
            let active = st.has_active_work();
            if active {
                idle_since = None;
                if !holding {
                    unsafe {
                        SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED);
                    }
                    holding = true;
                }
            } else if holding {
                let since = *idle_since.get_or_insert_with(Instant::now);
                if since.elapsed() >= IDLE_GRACE {
                    unsafe {
                        SetThreadExecutionState(ES_CONTINUOUS);
                    }
                    holding = false;
                    idle_since = None;
                }
            }
        }
    });
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub fn spawn(_st: Shared) {}
