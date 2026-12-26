//! Crash-safe child process tracking, orphan reaping on startup, and lightweight host resource inspection.
//!
//! Records spawned long-lived children (`localcore`, `devserver`, `agent`) alongside the host boot
//! session UUID and process start timestamp in `<config_dir>/runtime/children.json`. If Studio is
//! force-quit or crashes, the next launch verifies that both the previous launcher is dead and the
//! child's PID still has the exact recorded start timestamp before sending SIGTERM -> SIGKILL,
//! eliminating PID-reuse risk.

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

static FILE_LOCK: Mutex<()> = Mutex::new(());

/// Strips Windows extended-length verbatim path prefixes (`\\?\C:\...` -> `C:\...`,
/// `\\?\UNC\server\share` -> `\\server\share`) returned by `std::fs::canonicalize` so paths
/// passed to Node/Vite/Astro, AI CLIs, and the UI stay clean and interoperable.
pub fn strip_windows_verbatim_prefix(path: PathBuf) -> PathBuf {
    let Some(s) = path.to_str() else {
        return path;
    };
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = s.strip_prefix(r"\\?\") {
        let bytes = rest.as_bytes();
        if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            return PathBuf::from(rest);
        }
    }
    path
}

/// Canonicalizes `path` and removes any Windows `\\?\` verbatim prefix.
pub fn canonicalize_clean(path: impl AsRef<Path>) -> std::io::Result<PathBuf> {
    std::fs::canonicalize(path).map(strip_windows_verbatim_prefix)
}

#[cfg(windows)]
fn component_eq_ci(a: std::path::Component<'_>, b: std::path::Component<'_>) -> bool {
    use std::path::Component;
    match (a, b) {
        (Component::Prefix(pa), Component::Prefix(pb)) => match (pa.as_os_str().to_str(), pb.as_os_str().to_str()) {
            (Some(sa), Some(sb)) => sa.eq_ignore_ascii_case(sb),
            _ => pa == pb,
        },
        (Component::Normal(sa), Component::Normal(sb)) => match (sa.to_str(), sb.to_str()) {
            (Some(xa), Some(xb)) => xa.eq_ignore_ascii_case(xb),
            _ => sa == sb,
        },
        (Component::RootDir, Component::RootDir)
        | (Component::CurDir, Component::CurDir)
        | (Component::ParentDir, Component::ParentDir) => true,
        _ => false,
    }
}

/// Compares two filesystem paths (case-insensitively across components on Windows, exact on Unix).
pub fn path_eq(a: &Path, b: &Path) -> bool {
    #[cfg(windows)]
    {
        let ca = strip_windows_verbatim_prefix(a.to_path_buf());
        let cb = strip_windows_verbatim_prefix(b.to_path_buf());
        let mut ia = ca.components();
        let mut ib = cb.components();
        loop {
            match (ia.next(), ib.next()) {
                (None, None) => return true,
                (Some(xa), Some(xb)) if component_eq_ci(xa, xb) => {}
                _ => return false,
            }
        }
    }
    #[cfg(not(windows))]
    {
        a == b
    }
}

/// Returns true if `path` is equal to or nested inside `root` (case-insensitive on Windows).
pub fn path_starts_with(path: &Path, root: &Path) -> bool {
    #[cfg(windows)]
    {
        strip_prefix_ci(path, root).is_some()
    }
    #[cfg(not(windows))]
    {
        path.starts_with(root)
    }
}

/// Strips `root` from `path` (case-insensitively on Windows), returning the relative remainder.
pub fn strip_prefix_ci(path: &Path, root: &Path) -> Option<PathBuf> {
    #[cfg(windows)]
    {
        let p_clean = strip_windows_verbatim_prefix(path.to_path_buf());
        let r_clean = strip_windows_verbatim_prefix(root.to_path_buf());
        let mut p_comps = p_clean.components();
        for r_comp in r_clean.components() {
            let p_comp = p_comps.next()?;
            if !component_eq_ci(p_comp, r_comp) {
                return None;
            }
        }
        Some(p_comps.as_path().to_path_buf())
    }
    #[cfg(not(windows))]
    {
        path.strip_prefix(root).ok().map(Path::to_path_buf)
    }
}

/// Normalizes path separators to forward slashes (`/`).
pub fn to_slash_rel(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

/// Returns true if `name` uses a Windows reserved device name (`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`).
pub fn is_windows_reserved_name(name: &str) -> bool {
    let trimmed = name.trim_end_matches(['.', ' ']);
    let stem = trimmed.split('.').next().unwrap_or("");
    matches!(
        stem.to_ascii_uppercase().as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

/// Returns true if `name` contains characters disallowed in NTFS filename segments (`< > : " / \ | ? *` or ASCII `< 0x20`).
pub fn has_invalid_ntfs_chars(name: &str) -> bool {
    name.chars()
        .any(|c| matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') || (c as u32) < 0x20)
}

#[cfg(any(windows, test))]
const NTFS_RETRY_BACKOFF_MS: [u64; 5] = [15, 35, 75, 150, 300];

#[cfg(any(windows, test))]
fn is_ntfs_sharing_error(err: &std::io::Error) -> bool {
    err.kind() == std::io::ErrorKind::PermissionDenied || matches!(err.raw_os_error(), Some(5 | 32 | 33))
}

#[cfg(any(windows, test))]
fn clear_readonly_file(path: &Path) {
    if let Ok(meta) = fs::metadata(path) {
        let mut perms = meta.permissions();
        if perms.readonly() {
            perms.set_readonly(false);
            let _ = fs::set_permissions(path, perms);
        }
    }
}

#[cfg(any(windows, test))]
fn clear_readonly_tree(path: &Path) {
    clear_readonly_file(path);
    if let Ok(entries) = fs::read_dir(path) {
        for entry in entries.flatten() {
            let p = entry.path();
            if entry.file_type().is_ok_and(|t| t.is_dir()) {
                clear_readonly_tree(&p);
            } else {
                clear_readonly_file(&p);
            }
        }
    }
}

#[cfg(any(windows, test))]
fn retry_on_ntfs_lock<F, R>(mut op: F, mut prepare_retry: R) -> std::io::Result<()>
where
    F: FnMut() -> std::io::Result<()>,
    R: FnMut(),
{
    let mut attempt = 0usize;
    loop {
        match op() {
            Ok(()) => return Ok(()),
            Err(err) if is_ntfs_sharing_error(&err) && attempt < NTFS_RETRY_BACKOFF_MS.len() => {
                prepare_retry();
                std::thread::sleep(Duration::from_millis(NTFS_RETRY_BACKOFF_MS[attempt]));
                attempt += 1;
            }
            Err(err) => return Err(err),
        }
    }
}

/// Renames `from` to `to`, retrying transient Windows NTFS sharing/access locks with bounded backoff.
pub fn rename_retry(from: &Path, to: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        retry_on_ntfs_lock(|| fs::rename(from, to), || {})
    }
    #[cfg(not(windows))]
    {
        fs::rename(from, to)
    }
}

/// Removes a file, clearing read-only attributes and retrying transient Windows NTFS locks with bounded backoff.
pub fn remove_file_retry(path: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        retry_on_ntfs_lock(|| fs::remove_file(path), || clear_readonly_file(path))
    }
    #[cfg(not(windows))]
    {
        fs::remove_file(path)
    }
}

/// Removes a directory tree, clearing read-only attributes and retrying transient Windows NTFS locks with bounded backoff.
pub fn remove_dir_all_retry(path: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        retry_on_ntfs_lock(|| fs::remove_dir_all(path), || clear_readonly_tree(path))
    }
    #[cfg(not(windows))]
    {
        fs::remove_dir_all(path)
    }
}

/// Resolves a built-in Windows system executable under `%SystemRoot%\System32\` so spawns never
/// depend on `PATH` ordering or the current working directory.
#[cfg(windows)]
pub fn windows_system32(executable: &str) -> PathBuf {
    let root = std::env::var("SystemRoot")
        .or_else(|_| std::env::var("SYSTEMROOT"))
        .or_else(|_| std::env::var("windir"))
        .unwrap_or_else(|_| r"C:\Windows".into());
    PathBuf::from(root).join("System32").join(executable)
}

/// Expands Windows `%VAR%` placeholders using a case-insensitive environment lookup.
/// Preserves literal `%` when the name between two `%` markers is not defined (e.g. `100%;%SystemRoot%`).
pub fn expand_windows_percent_vars<F>(value: &str, mut lookup: F) -> String
where
    F: FnMut(&str) -> Option<String>,
{
    let parts: Vec<&str> = value.split('%').collect();
    if parts.len() < 3 {
        return value.to_string();
    }
    let mut out = String::with_capacity(value.len());
    out.push_str(parts[0]);
    let mut i = 1usize;
    while i < parts.len() {
        let name = parts[i];
        if i + 1 < parts.len() && !name.is_empty() {
            if let Some(val) = lookup(name) {
                out.push_str(&val);
                i += 1;
                out.push_str(parts[i]);
                i += 1;
                continue;
            }
        }
        out.push('%');
        out.push_str(name);
        i += 1;
    }
    out
}

/// Reads Machine and User `Path` entries directly from the Windows Registry (with `REG_EXPAND_SZ`
/// expansion) so newly installed CLIs are discovered immediately without spawning PowerShell.
#[cfg(target_os = "windows")]
pub fn read_windows_registry_path() -> Vec<String> {
    use std::collections::HashMap;
    use windows::core::HSTRING;
    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::System::Registry::{
        RegGetValueW, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, REG_EXPAND_SZ, REG_VALUE_TYPE,
        RRF_NOEXPAND, RRF_RT_REG_EXPAND_SZ, RRF_RT_REG_SZ,
    };

    let env_upper: HashMap<String, String> = std::env::vars()
        .map(|(k, v)| (k.to_ascii_uppercase(), v))
        .collect();
    let value_name = HSTRING::from("Path");
    let flags = RRF_NOEXPAND | RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ;
    let sources = [
        (HKEY_LOCAL_MACHINE, r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment"),
        (HKEY_CURRENT_USER, "Environment"),
    ];

    let mut out = Vec::new();
    for (root, subkey) in sources {
        let subkey_w = HSTRING::from(subkey);
        let mut kind = REG_VALUE_TYPE::default();
        let mut byte_len = 0u32;
        let probe = unsafe {
            RegGetValueW(
                root,
                &subkey_w,
                &value_name,
                flags,
                Some(&mut kind as *mut REG_VALUE_TYPE),
                None,
                Some(&mut byte_len as *mut u32),
            )
        };
        if probe != ERROR_SUCCESS || byte_len == 0 || byte_len > 256 * 1024 {
            continue;
        }
        let mut buf = vec![0u16; (byte_len as usize).div_ceil(2)];
        let read = unsafe {
            RegGetValueW(
                root,
                &subkey_w,
                &value_name,
                flags,
                Some(&mut kind as *mut REG_VALUE_TYPE),
                Some(buf.as_mut_ptr() as *mut std::ffi::c_void),
                Some(&mut byte_len as *mut u32),
            )
        };
        if read != ERROR_SUCCESS {
            continue;
        }
        let u16_len = (byte_len as usize / 2).min(buf.len());
        let trimmed = &buf[..u16_len];
        let end = trimmed.iter().position(|&c| c == 0).unwrap_or(trimmed.len());
        let raw = String::from_utf16_lossy(&trimmed[..end]);
        let expanded = if kind == REG_EXPAND_SZ {
            expand_windows_percent_vars(&raw, |name| env_upper.get(&name.to_ascii_uppercase()).cloned())
        } else {
            raw
        };
        for entry in expanded.split(';').map(str::trim).filter(|s| !s.is_empty()) {
            if !out.iter().any(|existing: &String| existing.eq_ignore_ascii_case(entry)) {
                out.push(entry.to_string());
            }
        }
    }
    out
}

/// Prevents spawned background commands from flashing a console window on Windows.
pub fn hide_console_window(cmd: &mut tokio::process::Command) {
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    let _ = cmd;
}

/// Prevents spawned `std::process::Command` background commands from flashing a console window on Windows.
pub fn hide_console_window_std(cmd: &mut std::process::Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    let _ = cmd;
}

#[cfg(target_os = "windows")]
fn assign_to_studio_job(pid: u32) {
    use std::collections::{HashMap, HashSet};
    use std::sync::OnceLock;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{CloseHandle, FILETIME, HANDLE};
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
    };
    use windows::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows::Win32::System::Threading::{
        GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SET_QUOTA, PROCESS_TERMINATE,
    };

    static JOB: OnceLock<Option<isize>> = OnceLock::new();
    let Some(raw_job) = *JOB.get_or_init(|| unsafe {
        let Ok(job) = CreateJobObjectW(None, PCWSTR::null()) else {
            return None;
        };
        let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const std::ffi::c_void,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
        .is_err()
        {
            let _ = CloseHandle(job);
            return None;
        }
        Some(job.0 as isize)
    }) else {
        return;
    };

    let job_handle = HANDLE(raw_job as *mut std::ffi::c_void);
    let creation_ticks = |handle: HANDLE| -> Option<u64> {
        let mut creation = FILETIME::default();
        let mut exit = FILETIME::default();
        let mut kernel = FILETIME::default();
        let mut user = FILETIME::default();
        unsafe { GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user).ok()? };
        Some(((creation.dwHighDateTime as u64) << 32) | (creation.dwLowDateTime as u64))
    };

    unsafe {
        let Ok(root_proc) = OpenProcess(
            PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION,
            false,
            pid,
        ) else {
            return;
        };
        let _ = AssignProcessToJobObject(job_handle, root_proc);
        let root_created = creation_ticks(root_proc);
        let _ = CloseHandle(root_proc);

        // Also capture any descendants the child already spawned before joining the job,
        // verifying creation timestamps >= root_created to guard against recycled parent PIDs.
        let Some(root_created) = root_created else {
            return;
        };
        let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else {
            return;
        };
        let mut parents: HashMap<u32, u32> = HashMap::new();
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        if Process32FirstW(snap, &mut entry).is_ok() {
            loop {
                parents.insert(entry.th32ProcessID, entry.th32ParentProcessID);
                if Process32NextW(snap, &mut entry).is_err() {
                    break;
                }
            }
        }
        let _ = CloseHandle(snap);

        let mut held = HashSet::from([pid]);
        let mut seen = HashSet::from([pid]);
        let mut grew = true;
        while grew {
            grew = false;
            for (&child_pid, &parent_pid) in &parents {
                if seen.contains(&child_pid) || !held.contains(&parent_pid) {
                    continue;
                }
                seen.insert(child_pid);
                if let Ok(child_proc) = OpenProcess(
                    PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION,
                    false,
                    child_pid,
                ) {
                    if creation_ticks(child_proc).is_some_and(|t| t >= root_created)
                        && AssignProcessToJobObject(job_handle, child_proc).is_ok()
                    {
                        held.insert(child_pid);
                        grew = true;
                    }
                    let _ = CloseHandle(child_proc);
                }
            }
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackedChild {
    pub pid: u32,
    pub start_sec: i64,
    pub start_usec: i64,
    pub kind: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeChildrenFile {
    boot_id: String,
    launcher_pid: u32,
    launcher_start_sec: i64,
    launcher_start_usec: i64,
    children: Vec<TrackedChild>,
}

fn children_file(config_dir: &Path) -> PathBuf {
    config_dir.join("runtime").join("children.json")
}

/// Returns the current OS boot session UUID on macOS (or a stable fallback elsewhere).
pub fn boot_id() -> String {
    #[cfg(target_os = "macos")]
    {
        if let Some(s) = sysctl_string("kern.bootsessionuuid") {
            return s;
        }
    }
    #[cfg(target_os = "linux")]
    {
        if let Ok(s) = fs::read_to_string("/proc/sys/kernel/random/boot_id") {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    "local".to_string()
}

/// Reads the kernel start timestamp `(sec, usec)` of `pid`, or `None` if no such process exists.
pub fn process_start_time(pid: u32) -> Option<(i64, i64)> {
    #[cfg(target_os = "macos")]
    {
        // PROC_PIDTBSDINFO = 3, struct proc_bsdinfo size = 136 bytes on macOS arm64/x86_64.
        let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
        let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
        let ret = unsafe {
            libc::proc_pidinfo(
                pid as libc::c_int,
                libc::PROC_PIDTBSDINFO,
                0,
                &mut info as *mut libc::proc_bsdinfo as *mut libc::c_void,
                size,
            )
        };
        if ret == size {
            return Some((info.pbi_start_tvsec as i64, info.pbi_start_tvusec as i64));
        }
        return None;
    }
    #[cfg(target_os = "windows")]
    {
        use windows::Win32::Foundation::{CloseHandle, FILETIME};
        use windows::Win32::System::Threading::{GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
        let Ok(handle) = (unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }) else {
            return None;
        };
        let mut creation = FILETIME::default();
        let mut exit = FILETIME::default();
        let mut kernel = FILETIME::default();
        let mut user = FILETIME::default();
        let ok = unsafe { GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user).is_ok() };
        unsafe {
            let _ = CloseHandle(handle);
        }
        if !ok {
            return None;
        }
        let ticks = ((creation.dwHighDateTime as u64) << 32) | (creation.dwLowDateTime as u64);
        // 100-nanosecond intervals since 1601-01-01 -> (seconds, microseconds)
        let sec = (ticks / 10_000_000) as i64;
        let usec = ((ticks % 10_000_000) / 10) as i64;
        return Some((sec, usec));
    }
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        #[cfg(unix)]
        {
            let alive = unsafe { libc::kill(pid as i32, 0) } == 0;
            if alive {
                return Some((0, 0));
            }
        }
        None
    }
}

/// Reaps any orphaned child processes recorded by a previous crashed Studio instance from this boot.
pub fn reap_orphans(config_dir: &Path) -> usize {
    let _guard = FILE_LOCK.lock().ok();
    let path = children_file(config_dir);
    let Ok(raw) = fs::read_to_string(&path) else {
        return 0;
    };
    let Ok(record) = serde_json::from_str::<RuntimeChildrenFile>(&raw) else {
        let _ = fs::remove_file(&path);
        return 0;
    };
    let cur_boot = boot_id();
    if record.boot_id != cur_boot {
        let _ = fs::remove_file(&path);
        return 0;
    }
    let my_pid = std::process::id();
    // Never reap if the recorded launcher is still alive with the same start time.
    if record.launcher_pid != 0 && record.launcher_pid != my_pid {
        if let Some((sec, usec)) = process_start_time(record.launcher_pid) {
            if sec == record.launcher_start_sec && usec == record.launcher_start_usec {
                return 0;
            }
        }
    }

    let mut reaped = 0usize;
    let mut to_kill: Vec<TrackedChild> = Vec::new();
    for ch in record.children {
        if ch.pid == 0 || ch.pid == my_pid {
            continue;
        }
        if let Some((sec, usec)) = process_start_time(ch.pid) {
            if sec == ch.start_sec && usec == ch.start_usec {
                #[cfg(unix)]
                unsafe {
                    // Signal process group first, then direct PID in case the child changed groups.
                    libc::kill(-(ch.pid as i32), libc::SIGTERM);
                    libc::kill(ch.pid as i32, libc::SIGTERM);
                }
                #[cfg(target_os = "windows")]
                terminate_process_group(ch.pid, 0);
                to_kill.push(ch);
                reaped += 1;
            }
        }
    }

    if !to_kill.is_empty() {
        let deadline = Instant::now() + Duration::from_millis(1500);
        while Instant::now() < deadline {
            to_kill.retain(|ch| {
                process_start_time(ch.pid)
                    .is_some_and(|(s, u)| s == ch.start_sec && u == ch.start_usec)
            });
            if to_kill.is_empty() {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        for ch in to_kill {
            if process_start_time(ch.pid)
                .is_some_and(|(s, u)| s == ch.start_sec && u == ch.start_usec)
            {
                #[cfg(unix)]
                unsafe {
                    libc::kill(-(ch.pid as i32), libc::SIGKILL);
                    libc::kill(ch.pid as i32, libc::SIGKILL);
                }
            }
        }
    }

    let _ = fs::remove_file(&path);
    reaped
}

/// Records a spawned child PID so a future launch can safely clean it up after an unclean exit.
pub fn register_child(config_dir: &Path, pid: u32, kind: &str) {
    if pid == 0 {
        return;
    }
    #[cfg(target_os = "windows")]
    assign_to_studio_job(pid);
    let Some((start_sec, start_usec)) = process_start_time(pid) else {
        return;
    };
    let _guard = FILE_LOCK.lock().ok();
    let path = children_file(config_dir);
    let my_pid = std::process::id();
    let (l_sec, l_usec) = process_start_time(my_pid).unwrap_or((0, 0));
    let cur_boot = boot_id();

    let mut data = fs::read_to_string(&path)
        .ok()
        .and_then(|r| serde_json::from_str::<RuntimeChildrenFile>(&r).ok())
        .filter(|d| d.boot_id == cur_boot && d.launcher_pid == my_pid)
        .unwrap_or_else(|| RuntimeChildrenFile {
            boot_id: cur_boot,
            launcher_pid: my_pid,
            launcher_start_sec: l_sec,
            launcher_start_usec: l_usec,
            children: Vec::new(),
        });

    data.children.retain(|c| c.pid != pid);
    data.children.push(TrackedChild {
        pid,
        start_sec,
        start_usec,
        kind: kind.to_string(),
    });
    write_children_file(&path, &data);
}

/// Removes a child PID from the crash-recovery registry once stopped normally.
pub fn unregister_child(config_dir: &Path, pid: u32) {
    if pid == 0 {
        return;
    }
    let _guard = FILE_LOCK.lock().ok();
    let path = children_file(config_dir);
    let Ok(raw) = fs::read_to_string(&path) else {
        return;
    };
    let Ok(mut data) = serde_json::from_str::<RuntimeChildrenFile>(&raw) else {
        return;
    };
    let before = data.children.len();
    data.children.retain(|c| c.pid != pid);
    if data.children.len() != before {
        if data.children.is_empty() {
            let _ = fs::remove_file(&path);
        } else {
            write_children_file(&path, &data);
        }
    }
}

/// Lists all currently tracked child processes from this session.
pub fn list_tracked_children(config_dir: &Path) -> Vec<TrackedChild> {
    let _guard = FILE_LOCK.lock().ok();
    let path = children_file(config_dir);
    let Ok(raw) = fs::read_to_string(&path) else {
        return Vec::new();
    };
    serde_json::from_str::<RuntimeChildrenFile>(&raw)
        .map(|d| d.children)
        .unwrap_or_default()
}

fn write_children_file(path: &Path, data: &RuntimeChildrenFile) {
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
        }
    }
    let tmp = path.with_extension("json.tmp");
    if let Ok(bytes) = serde_json::to_vec_pretty(data) {
        if fs::write(&tmp, bytes).is_ok() {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
            }
            let _ = rename_retry(&tmp, path);
        }
    }
}

/// Terminates a process group: `SIGTERM`, up to `grace_ms` for every member to leave, then `SIGKILL`
/// for whoever stayed. The leader leaving first does not end the wait: its children may still run.
pub fn terminate_process_group(pid: u32, grace_ms: u64) {
    if pid == 0 {
        return;
    }
    #[cfg(unix)]
    unsafe {
        let group = -(pid as i32);
        if libc::kill(group, libc::SIGTERM) != 0 {
            // No such group: the child was not made a leader, or it is already gone.
            libc::kill(pid as i32, libc::SIGTERM);
        }
        let deadline = Instant::now() + Duration::from_millis(grace_ms);
        while Instant::now() < deadline {
            if libc::kill(group, 0) != 0 && libc::kill(pid as i32, 0) != 0 {
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        libc::kill(group, libc::SIGKILL);
        libc::kill(pid as i32, libc::SIGKILL);
    }
    #[cfg(target_os = "windows")]
    {
        let _ = grace_ms;
        let mut cmd = std::process::Command::new(windows_system32("taskkill.exe"));
        hide_console_window_std(&mut cmd);
        let _ = cmd
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
    }
    #[cfg(all(not(unix), not(target_os = "windows")))]
    let _ = (pid, grace_ms);
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChildResourceInfo {
    pub pid: u32,
    pub kind: String,
    pub memory_mb: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostResources {
    pub memory_pressure: String,
    pub memory_pressure_level: u32,
    pub disk_free_gb: f64,
    pub disk_total_gb: f64,
    pub disk_low: bool,
    pub rosetta_translated: bool,
    pub studio_memory_mb: u64,
    pub children: Vec<ChildResourceInfo>,
}

/// Samples macOS VM pressure, disk free space, Rosetta status, and process memory footprints in-process.
pub fn sample_host_resources(config_dir: &Path, sites_dir: &Path) -> HostResources {
    let pressure_level = macos_vm_pressure_level();
    let memory_pressure = match pressure_level {
        4 => "critical",
        2 => "warning",
        _ => "normal",
    }
    .to_string();

    let probe_dir = if sites_dir.exists() { sites_dir } else { config_dir };
    let (disk_free_bytes, disk_total_bytes) = disk_space_bytes(probe_dir).unwrap_or((0, 0));
    let disk_free_gb = (disk_free_bytes as f64) / (1024.0 * 1024.0 * 1024.0);
    let disk_total_gb = (disk_total_bytes as f64) / (1024.0 * 1024.0 * 1024.0);
    let disk_low = disk_total_bytes > 0 && disk_free_bytes < 5 * 1024 * 1024 * 1024;

    let studio_memory_mb = process_memory_bytes(std::process::id()).unwrap_or(0) / (1024 * 1024);
    let tracked = list_tracked_children(config_dir);
    let mut children = Vec::new();
    for ch in tracked {
        if let Some((sec, usec)) = process_start_time(ch.pid) {
            if sec == ch.start_sec && usec == ch.start_usec {
                let mb = process_memory_bytes(ch.pid).unwrap_or(0) / (1024 * 1024);
                children.push(ChildResourceInfo {
                    pid: ch.pid,
                    kind: ch.kind,
                    memory_mb: mb,
                });
            }
        }
    }

    HostResources {
        memory_pressure,
        memory_pressure_level: pressure_level,
        disk_free_gb: (disk_free_gb * 10.0).round() / 10.0,
        disk_total_gb: (disk_total_gb * 10.0).round() / 10.0,
        disk_low,
        rosetta_translated: is_rosetta_translated(),
        studio_memory_mb,
        children,
    }
}

pub fn process_memory_bytes(pid: u32) -> Option<u64> {
    #[cfg(target_os = "macos")]
    {
        let mut rusage: libc::rusage_info_v4 = unsafe { std::mem::zeroed() };
        let ret = unsafe {
            libc::proc_pid_rusage(
                pid as libc::c_int,
                libc::RUSAGE_INFO_V4,
                &mut rusage as *mut libc::rusage_info_v4 as *mut libc::rusage_info_t,
            )
        };
        if ret == 0 {
            return Some(rusage.ri_phys_footprint);
        }
        return None;
    }
    #[cfg(target_os = "windows")]
    {
        use windows::Win32::Foundation::CloseHandle;
        use windows::Win32::System::ProcessStatus::{K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS};
        use windows::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
        let Ok(handle) = (unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }) else {
            return None;
        };
        let mut pmc = PROCESS_MEMORY_COUNTERS::default();
        let ok = unsafe {
            K32GetProcessMemoryInfo(handle, &mut pmc, std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32).as_bool()
        };
        unsafe {
            let _ = CloseHandle(handle);
        }
        return ok.then_some(pmc.WorkingSetSize as u64);
    }
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        let _ = pid;
        None
    }
}

fn macos_vm_pressure_level() -> u32 {
    #[cfg(target_os = "macos")]
    {
        return sysctl_u32("kern.memorystatus_vm_pressure_level").unwrap_or(1);
    }
    #[cfg(not(target_os = "macos"))]
    {
        1
    }
}

pub fn is_rosetta_translated() -> bool {
    #[cfg(target_os = "macos")]
    {
        return sysctl_u32("sysctl.proc_translated").unwrap_or(0) == 1;
    }
    #[cfg(not(target_os = "macos"))]
    {
        false
    }
}

#[cfg(target_os = "macos")]
fn sysctl_u32(name: &str) -> Option<u32> {
    let cname = std::ffi::CString::new(name).ok()?;
    let mut val: u32 = 0;
    let mut size = std::mem::size_of::<u32>();
    let ret = unsafe {
        libc::sysctlbyname(
            cname.as_ptr(),
            &mut val as *mut u32 as *mut libc::c_void,
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    };
    (ret == 0).then_some(val)
}

#[cfg(target_os = "macos")]
fn sysctl_string(name: &str) -> Option<String> {
    let cname = std::ffi::CString::new(name).ok()?;
    let mut size: usize = 0;
    let r1 = unsafe {
        libc::sysctlbyname(cname.as_ptr(), std::ptr::null_mut(), &mut size, std::ptr::null_mut(), 0)
    };
    if r1 != 0 || size == 0 || size > 256 {
        return None;
    }
    let mut buf = vec![0u8; size];
    let r2 = unsafe {
        libc::sysctlbyname(
            cname.as_ptr(),
            buf.as_mut_ptr() as *mut libc::c_void,
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    };
    if r2 != 0 {
        return None;
    }
    while buf.last() == Some(&0) {
        buf.pop();
    }
    String::from_utf8(buf).ok()
}

fn disk_space_bytes(path: &Path) -> Option<(u64, u64)> {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        let cpath = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
        let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
        let ret = unsafe { libc::statvfs(cpath.as_ptr(), &mut stat) };
        if ret != 0 {
            return None;
        }
        let frsize = stat.f_frsize as u64;
        let free = (stat.f_bavail as u64).saturating_mul(frsize);
        let total = (stat.f_blocks as u64).saturating_mul(frsize);
        return Some((free, total));
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows::core::PCWSTR;
        use windows::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
        let wide: Vec<u16> = path.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
        let mut free_avail = 0u64;
        let mut total = 0u64;
        let mut total_free = 0u64;
        let ok = unsafe {
            GetDiskFreeSpaceExW(
                PCWSTR(wide.as_ptr()),
                Some(&mut free_avail as *mut u64),
                Some(&mut total as *mut u64),
                Some(&mut total_free as *mut u64),
            )
            .is_ok()
        };
        return ok.then_some((free_avail, total));
    }
    #[cfg(all(not(unix), not(target_os = "windows")))]
    {
        let _ = path;
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_windows_verbatim_prefixes_cleanly() {
        assert_eq!(
            strip_windows_verbatim_prefix(PathBuf::from(r"\\?\C:\Users\dev\site")),
            PathBuf::from(r"C:\Users\dev\site")
        );
        assert_eq!(
            strip_windows_verbatim_prefix(PathBuf::from(r"\\?\UNC\fileserver\share\site")),
            PathBuf::from(r"\\fileserver\share\site")
        );
        assert_eq!(
            strip_windows_verbatim_prefix(PathBuf::from("/Users/dev/site")),
            PathBuf::from("/Users/dev/site")
        );
    }

    #[test]
    fn normalizes_slash_paths_and_detects_reserved_or_invalid_ntfs_names() {
        assert_eq!(to_slash_rel(Path::new(r"src\pages\index.astro")), "src/pages/index.astro");
        assert_eq!(to_slash_rel(Path::new("src/pages/index.astro")), "src/pages/index.astro");

        for reserved in ["CON", "con", "con.txt", "PRN.astro", "aux.", "nul ", "com1", "COM9.md", "lpt1", "LPT9.tar.gz"] {
            assert!(is_windows_reserved_name(reserved), "{reserved} must be reserved");
        }
        for ok in ["console.astro", "a.con", "com0", "lpt10", "index.html", ""] {
            assert!(!is_windows_reserved_name(ok), "{ok} should not be reserved");
        }

        for bad in ["a<b", "a>b", "a:b", "a\"b", "a/b", r"a\b", "a|b", "a?b", "a*b", "a\0b", "a\x1fb"] {
            assert!(has_invalid_ntfs_chars(bad), "{bad:?} must have invalid chars");
        }
        for good in ["index.astro", "my-site_01.md", "spaces ok.txt"] {
            assert!(!has_invalid_ntfs_chars(good), "{good:?} should be valid");
        }
    }

    #[test]
    fn path_comparison_and_prefix_helpers_work_across_platforms() {
        let root = std::env::temp_dir().join("studio-path-root");
        let child = root.join("src").join("index.astro");
        let sibling = std::env::temp_dir().join("studio-path-root2").join("index.astro");

        assert!(path_eq(&root, &root));
        assert!(!path_eq(&root, &sibling));
        assert!(path_starts_with(&child, &root));
        assert!(path_starts_with(&root, &root));
        assert!(!path_starts_with(&sibling, &root));
        assert_eq!(strip_prefix_ci(&child, &root), Some(PathBuf::from("src").join("index.astro")));
        assert_eq!(strip_prefix_ci(&sibling, &root), None);

        #[cfg(windows)]
        {
            assert!(path_eq(Path::new(r"\\?\C:\Users\Dev\Site"), Path::new(r"c:/users/dev/site")));
            assert!(path_starts_with(Path::new(r"C:\Users\Dev\Site\src\a.astro"), Path::new(r"c:\users\dev\site")));
            assert!(!path_starts_with(Path::new(r"C:\Users\Dev\Site2\a.astro"), Path::new(r"c:\users\dev\site")));
            assert_eq!(
                strip_prefix_ci(Path::new(r"\\?\C:\Users\Dev\Site\src\a.astro"), Path::new(r"c:\users\dev\site")),
                Some(PathBuf::from(r"src\a.astro"))
            );
        }
    }

    #[test]
    fn ntfs_retry_helper_retries_sharing_errors_with_bounded_backoff_and_stops_on_other_errors() {
        let mut attempts = 0usize;
        let mut prep_calls = 0usize;
        let res = retry_on_ntfs_lock(
            || {
                attempts += 1;
                if attempts < 3 {
                    Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "locked"))
                } else {
                    Ok(())
                }
            },
            || {
                prep_calls += 1;
            },
        );
        assert!(res.is_ok());
        assert_eq!(attempts, 3);
        assert_eq!(prep_calls, 2);

        // Non-sharing errors fail immediately without sleeping/retrying.
        let mut not_found_attempts = 0usize;
        let err = retry_on_ntfs_lock(
            || {
                not_found_attempts += 1;
                Err(std::io::Error::new(std::io::ErrorKind::NotFound, "missing"))
            },
            || {},
        )
        .unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::NotFound);
        assert_eq!(not_found_attempts, 1);

        // Raw Windows sharing errors 5, 32, 33 are recognized as transient NTFS locks.
        for code in [5, 32, 33] {
            assert!(is_ntfs_sharing_error(&std::io::Error::from_raw_os_error(code)));
        }
    }

    #[test]
    fn retry_file_and_dir_ops_work_on_disk() {
        let dir = std::env::temp_dir().join(format!("studio-pg-retry-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("sub")).unwrap();
        let src = dir.join("a.txt");
        let dst = dir.join("b.txt");
        fs::write(&src, b"hello").unwrap();
        rename_retry(&src, &dst).unwrap();
        assert!(!src.exists() && dst.is_file());

        let ro = dir.join("sub").join("ro.txt");
        fs::write(&ro, b"locked").unwrap();
        clear_readonly_tree(&dir);
        remove_file_retry(&dst).unwrap();
        assert!(!dst.exists());
        remove_dir_all_retry(&dir).unwrap();
        assert!(!dir.exists());
    }

    #[test]
    fn expands_windows_percent_vars_and_preserves_unknown_markers() {
        let lookup = |name: &str| match name.to_ascii_uppercase().as_str() {
            "SYSTEMROOT" => Some(r"C:\Windows".to_string()),
            "USERPROFILE" => Some(r"C:\Users\dev".to_string()),
            _ => None,
        };
        assert_eq!(
            expand_windows_percent_vars(r"%SystemRoot%\System32;%USERPROFILE%\.local\bin", lookup),
            r"C:\Windows\System32;C:\Users\dev\.local\bin"
        );
        // Literal percent signs before a known variable must not consume its opening %.
        assert_eq!(
            expand_windows_percent_vars(r"100%;%SystemRoot%\System32;%UNKNOWN%", lookup),
            r"100%;C:\Windows\System32;%UNKNOWN%"
        );
    }

    #[test]
    fn samples_current_process_and_disk() {
        let dir = std::env::temp_dir();
        let res = sample_host_resources(&dir, &dir);
        assert!(res.disk_total_gb > 0.0);
        assert!(matches!(res.memory_pressure.as_str(), "normal" | "warning" | "critical"));
    }

    #[test]
    fn registers_and_unregisters_tracked_child() {
        let dir = std::env::temp_dir().join(format!("studio-pg-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let pid = std::process::id();
        register_child(&dir, pid, "test");
        let list = list_tracked_children(&dir);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].pid, pid);
        unregister_child(&dir, pid);
        assert!(list_tracked_children(&dir).is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn a_child_that_outlives_its_leader_is_stopped_too() {
        use std::os::unix::process::CommandExt;
        let out = std::env::temp_dir().join(format!("studio-pg-orphan-{}", std::process::id()));
        let _ = fs::remove_file(&out);
        // The inner shell ignores SIGTERM; the leader does not, so it leaves first.
        let script = format!("sh -c 'trap \"\" TERM; echo $$ > {}; while :; do sleep 0.1; done' & wait", out.display());
        let mut leader = std::process::Command::new("sh").args(["-c", &script]).process_group(0).spawn().unwrap();
        let started = Instant::now();
        let orphan: i32 = loop {
            if let Some(pid) = fs::read_to_string(&out).ok().and_then(|s| s.trim().parse().ok()) {
                break pid;
            }
            assert!(started.elapsed() < Duration::from_secs(5));
            std::thread::sleep(Duration::from_millis(20));
        };
        let pid = leader.id();
        let reaper = std::thread::spawn(move || leader.wait());
        terminate_process_group(pid, 400);
        let _ = reaper.join();
        std::thread::sleep(Duration::from_millis(200));
        assert_ne!(unsafe { libc::kill(orphan, 0) }, 0);
        let _ = fs::remove_file(&out);
    }
}
