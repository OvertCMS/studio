//! `/desktop-api/v1/agents/…`: the AI a person is already signed in to on this computer.
//!
//! Coding agents (Claude Code, Codex, Gemini CLI…) keep their own sign-in, usually a subscription.
//! Studio drives the agent CLI directly rather than asking for an API key: it finds the
//! agent's program, asks it whether someone is signed in (passively: no session, no login), and
//! starts its own sign-in when asked. The sign-in stays the agent's; Studio never reads or stores
//! a token.
//!
//! - `GET    /agents`                 each agent: installed?, version, signed in?, how to sign in
//! - `POST   /agents/{id}/sign-in`    the agent's own sign-in: in the person's browser (Claude Code,
//!                                    Codex), else its command in Terminal
//! - `GET    /agents/{id}/sign-in`    how that is going (a browser sign-in's link, and its end)
//! - `DELETE /agents/{id}/sign-in`    stop it
//! - `POST   /agents/{id}/sign-out`
//!
//! Chatting through an agent (its turns, streaming, Studio's tools offered to it) is the next step:
//! local coding agents connected through the user's own accounts.

use super::turns::{reach_of, Touch, Turn};
use super::{error, json_response};
use crate::state::Shared;
use axum::body::Body;
use axum::http::{header, HeaderValue, Method, Request, StatusCode};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::convert::Infallible;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Mutex, OnceLock, RwLock};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

/// How an agent tells whether someone is signed in, without starting anything.
#[derive(Clone, Copy)]
#[allow(dead_code)]
enum Status {
    /// `claude auth status --json`: `{"loggedIn": true, "email": …}`.
    ClaudeJson,
    /// `codex login status`: exit 0, "Logged in using …" (with `~/.codex/auth.json` fallback).
    CodexStatus,
    /// `antigravity login --status` / `agy login --status`: exit 0 when signed in to Google Antigravity.
    AgyStatus,
    /// `~/.local/share/opencode/auth.json` (parsed JSON with at least one non-empty provider credential).
    OpenCodeAuth,
    /// `~/.gemini/oauth_creds.json` (parsed JSON with non-empty access/refresh token).
    GeminiAuth,
    /// `kiro-cli whoami --format json`: `{"account": …}` (null when signed out).
    KiroWhoami,
    /// The agent has no passive check: installed is all Studio can tell.
    Unknown,
}

/// How an agent signs in.
#[derive(Clone, Copy)]
enum SignIn {
    /// The program opens the person's browser and finishes on its own (a local callback), while
    /// keeping stdin open in case it also prompts for a pasted code.
    Browser(&'static [&'static str]),
    /// The program opens the person's browser AND accepts a one-time authorization code pasted into
    /// stdin (e.g. `claude auth login`, which uses `platform.claude.com/oauth/code/callback`).
    BrowserWithCode(&'static [&'static str]),
    /// An interactive command: Studio opens it in Terminal.
    Terminal(&'static str),
}

struct Agent {
    id: &'static str,
    name: &'static str,
    maker: &'static str,
    /// Plain one-line description so similar tools (e.g. Antigravity vs. Gemini CLI) are never confused.
    description: &'static str,
    /// True for the 4 core coding agents shown first (Claude Code, Codex, Antigravity, OpenCode).
    primary: bool,
    bins: &'static [&'static str],
    status: Status,
    sign_in: SignIn,
    sign_out: Option<SignIn>,
    install: &'static str,
    docs: &'static str,
    /// The agent's desktop app (macOS), when it has one: present without its command line, Studio
    /// says so rather than "not on this computer".
    app: Option<&'static str>,
}

/// Core coding agent providers (Claude Code, Codex, Antigravity, OpenCode 1.x).
/// Gemini CLI, Copilot CLI, and Kiro are intentionally hidden until full ACP/tool support lands.
const AGENTS: &[Agent] = &[
    Agent {
        id: "claude",
        name: "Claude Code",
        maker: "Anthropic",
        description: "Anthropic's Claude coding agent (Claude Pro/Max, Console, or SSO)",
        primary: true,
        bins: &["claude"],
        status: Status::ClaudeJson,
        sign_in: SignIn::BrowserWithCode(&["auth", "login"]),
        sign_out: Some(SignIn::Browser(&["auth", "logout"])),
        install: "curl -fsSL https://claude.ai/install.sh | bash",
        docs: "https://docs.anthropic.com/en/docs/claude-code",
        app: None,
    },
    Agent {
        id: "codex",
        name: "Codex",
        maker: "OpenAI",
        description: "OpenAI's Codex coding agent (ChatGPT Plus/Pro or API)",
        primary: true,
        bins: &["codex"],
        status: Status::CodexStatus,
        sign_in: SignIn::Browser(&["login"]),
        sign_out: Some(SignIn::Browser(&["logout"])),
        install: "npm install -g @openai/codex",
        docs: "https://developers.openai.com/codex/cli",
        app: Some("/Applications/Codex.app"),
    },
    Agent {
        id: "antigravity",
        name: "Antigravity",
        maker: "Google",
        description: "Google's Antigravity coding agent (Google sign-in)",
        primary: true,
        bins: &["agy", "antigravity"],
        status: Status::AgyStatus,
        sign_in: SignIn::Browser(&["login"]),
        sign_out: Some(SignIn::Browser(&["logout"])),
        install: "Download official Google Antigravity CLI",
        docs: "https://antigravity.google/docs/cli/reference",
        app: Some("/Applications/Antigravity.app"),
    },
    Agent {
        id: "opencode",
        name: "OpenCode",
        maker: "SST",
        description: "Open-source multi-provider coding agent (1.x)",
        primary: true,
        bins: &["opencode"],
        status: Status::OpenCodeAuth,
        sign_in: SignIn::Terminal("opencode auth login"),
        sign_out: Some(SignIn::Terminal("opencode auth logout")),
        install: "curl -fsSL https://opencode.ai/install | bash",
        docs: "https://opencode.ai/docs",
        app: Some("/Applications/OpenCode.app"),
    },
];

fn agent(id: &str) -> Option<&'static Agent> {
    AGENTS.iter().find(|a| a.id == id)
}

fn home() -> PathBuf {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(if cfg!(windows) { r"C:\" } else { "/" }))
}

#[cfg(windows)]
fn build_search_path() -> String {
    let h = home();
    let mut dirs: Vec<String> = std::env::var("PATH")
        .unwrap_or_default()
        .split(';')
        .map(str::trim)
        .filter(|d| !d.is_empty())
        .map(str::to_string)
        .collect();
    // Merge fresh Machine + User PATH from the Windows Registry so newly installed CLIs are
    // discovered immediately without restarting Studio.
    for reg_dir in crate::process_guard::read_windows_registry_path() {
        if !dirs.iter().any(|existing| existing.eq_ignore_ascii_case(&reg_dir)) {
            dirs.push(reg_dir);
        }
    }
    let mut extras: Vec<PathBuf> = Vec::new();
    if let Some(appdata) = std::env::var_os("APPDATA") {
        extras.push(PathBuf::from(&appdata).join("npm"));
    }
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        let local = PathBuf::from(local);
        extras.push(local.join("Programs").join("OpenAI").join("Codex").join("bin"));
        extras.push(local.join("agy").join("bin"));
        extras.push(local.join("Programs").join("nodejs"));
        extras.push(local.join("Volta").join("bin"));
        extras.push(local.join("Programs"));
        extras.push(local.join("pnpm"));
        extras.push(local.join("Microsoft").join("WinGet").join("Links"));
    }
    extras.extend([
        h.join(".local").join("bin"),
        h.join(".npm-global"),
        h.join(".npm-global").join("bin"),
        h.join(".claude").join("local"),
        h.join(".bun").join("bin"),
        h.join(".opencode").join("bin"),
        h.join(".volta").join("bin"),
        h.join("scoop").join("shims"),
        h.join(".antigravity").join("antigravity").join("bin"),
        h.join(".antigravity").join("bin"),
        h.join(".agy").join("bin"),
    ]);
    if let Some(bundled) = super::workspace::node_binary().and_then(|n| n.parent().map(Path::to_path_buf)) {
        extras.push(bundled);
    }
    for extra in extras {
        let d = extra.to_string_lossy().to_string();
        if !dirs.iter().any(|existing| existing.eq_ignore_ascii_case(&d)) {
            dirs.push(d);
        }
    }
    dirs.join(";")
}

/// Resolved direct target for an npm/pnpm/yarn Windows `.cmd` shim, allowing Studio to spawn
/// the real executable or Node script directly without an intermediate `cmd.exe` wrapper.
#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Debug, PartialEq, Eq)]
enum ResolvedNpmShim {
    Executable(PathBuf),
    NodeScript(PathBuf),
}

#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Debug, PartialEq, Eq)]
enum WindowsCommandTarget {
    Direct(PathBuf),
    Node { node: PathBuf, script: PathBuf },
    PowerShellScript { powershell: PathBuf, script: PathBuf },
}

#[cfg_attr(not(windows), allow(dead_code))]
fn is_safe_cmd_shim_boilerplate(line: &str) -> bool {
    let s = line.trim().trim_start_matches('@').trim();
    if s.is_empty() {
        return true;
    }
    let low = s.to_ascii_lowercase();
    matches!(
        low.as_str(),
        "echo off"
            | "goto start"
            | ":find_dp0"
            | "set dp0=%~dp0"
            | "exit /b"
            | ":start"
            | "setlocal"
            | "call :find_dp0"
            | "if exist \"%dp0%\\node.exe\" ("
            | "if exist \"%~dp0\\node.exe\" ("
            | "if exist \"%~dp0node.exe\" ("
            | "set \"_prog=%dp0%\\node.exe\""
            | "set \"_prog=%~dp0\\node.exe\""
            | "set \"_prog=%~dp0node.exe\""
            | ") else ("
            | "else ("
            | "set \"_prog=node\""
            | "set pathext=%pathext:;.js;=;%"
            | "set \"pathext=%pathext:;.js;=;%\""
            | ")"
    )
}

#[cfg_attr(not(windows), allow(dead_code))]
fn strip_cmd_shim_endlocal_prefix(line: &str) -> &str {
    let s = line.trim().trim_start_matches('@').trim();
    const ENDLOCAL_PREFIX: &str = "endlocal & goto #_undefined_# 2>nul || title %comspec% &";
    let low = s.to_ascii_lowercase();
    if low.starts_with(ENDLOCAL_PREFIX) {
        s[ENDLOCAL_PREFIX.len()..].trim_start()
    } else {
        s
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
fn strip_dp0_quoted(s: &str) -> Option<(&str, &str)> {
    let after_open = s
        .strip_prefix("\"%dp0%")
        .or_else(|| s.strip_prefix("\"%~dp0"))?;
    let (rel_raw, tail) = after_open.split_once('"')?;
    let rel = rel_raw.trim_start_matches(['\\', '/']);
    if rel.is_empty() || rel.contains(['%', '"', '&', '|', '<', '>', '^']) {
        return None;
    }
    Some((rel, tail))
}

#[cfg_attr(not(windows), allow(dead_code))]
fn join_windows_shim_rel(shim_dir: &Path, rel: &str) -> PathBuf {
    let mut p = shim_dir.to_path_buf();
    for seg in rel.split(['\\', '/']).filter(|s| !s.is_empty()) {
        p.push(seg);
    }
    p
}

#[cfg_attr(not(windows), allow(dead_code))]
fn strip_node_prog_prefix(s: &str) -> Option<&str> {
    let low = s.to_ascii_lowercase();
    for exact in ["\"%_prog%\"", "%_prog%", "\"%dp0%\\node.exe\"", "\"%~dp0\\node.exe\"", "\"%~dp0node.exe\""] {
        if low.starts_with(exact) {
            return Some(s[exact.len()..].trim_start());
        }
    }
    for bare in ["node.exe", "node"] {
        if low.starts_with(bare) && s[bare.len()..].chars().next().is_some_and(|c| c.is_ascii_whitespace()) {
            return Some(s[bare.len()..].trim_start());
        }
    }
    None
}

#[cfg_attr(not(windows), allow(dead_code))]
fn parse_cmd_shim_invocation(shim_dir: &Path, line: &str) -> Option<ResolvedNpmShim> {
    let s = strip_cmd_shim_endlocal_prefix(line);
    if let Some((rel, tail)) = strip_dp0_quoted(s) {
        if rel.to_ascii_lowercase().ends_with(".exe") && tail.trim() == "%*" {
            return Some(ResolvedNpmShim::Executable(join_windows_shim_rel(shim_dir, rel)));
        }
    }
    if let Some(after_prog) = strip_node_prog_prefix(s) {
        if let Some((rel, tail)) = strip_dp0_quoted(after_prog) {
            let lower = rel.to_ascii_lowercase();
            if (lower.ends_with(".js") || lower.ends_with(".mjs") || lower.ends_with(".cjs"))
                && tail.trim() == "%*"
            {
                return Some(ResolvedNpmShim::NodeScript(join_windows_shim_rel(shim_dir, rel)));
            }
        }
    }
    None
}

/// Parses standard npm (`%dp0%`) and pnpm/yarn (`%~dp0`) Windows `.cmd` shims (both native `.exe`
/// shims and Node `.js`/`.mjs`/`.cjs` shims) into a direct target path relative to `shim_dir`.
/// Returns `None` for any non-standard or tampered batch script so unknown `.cmd` files still run normally.
#[cfg_attr(not(windows), allow(dead_code))]
fn parse_windows_npm_cmd_shim(shim_dir: &Path, content: &str) -> Option<ResolvedNpmShim> {
    let mut invocations: Vec<ResolvedNpmShim> = Vec::new();
    for raw_line in content.split('\n') {
        let line = raw_line.trim_end_matches('\r').trim();
        if line.is_empty() {
            continue;
        }
        if is_safe_cmd_shim_boilerplate(line) {
            continue;
        }
        if let Some(inv) = parse_cmd_shim_invocation(shim_dir, line) {
            invocations.push(inv);
        } else {
            return None;
        }
    }
    match invocations.len() {
        1 => invocations.into_iter().next(),
        2 if invocations[0] == invocations[1] => invocations.into_iter().next(),
        _ => None,
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
fn resolve_windows_bin_target(
    bin: &Path,
    node_bin: Option<&Path>,
    ps_exe: &Path,
) -> WindowsCommandTarget {
    let ext = bin.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    if matches!(ext.as_str(), "js" | "mjs" | "cjs") {
        if let Some(node) = node_bin {
            return WindowsCommandTarget::Node {
                node: node.to_path_buf(),
                script: bin.to_path_buf(),
            };
        }
    }
    if ext == "ps1" {
        return WindowsCommandTarget::PowerShellScript {
            powershell: ps_exe.to_path_buf(),
            script: bin.to_path_buf(),
        };
    }
    if ext == "cmd" {
        if let (Some(dir), Ok(content)) = (bin.parent(), std::fs::read_to_string(bin)) {
            match parse_windows_npm_cmd_shim(dir, &content) {
                Some(ResolvedNpmShim::Executable(exe)) if exe.is_file() => {
                    return WindowsCommandTarget::Direct(exe);
                }
                Some(ResolvedNpmShim::NodeScript(script)) if script.is_file() => {
                    let sibling_node = dir.join("node.exe");
                    let node = sibling_node
                        .is_file()
                        .then_some(sibling_node)
                        .or_else(|| node_bin.map(Path::to_path_buf));
                    if let Some(node) = node {
                        return WindowsCommandTarget::Node { node, script };
                    }
                }
                _ => {}
            }
        }
    }
    WindowsCommandTarget::Direct(bin.to_path_buf())
}

#[cfg(windows)]
fn resolve_node_bin() -> Option<PathBuf> {
    super::workspace::node_binary().or_else(|| find_bin(&["node"]))
}

/// Builds a `tokio::process::Command` for an agent binary. On Windows, resolves npm/pnpm/yarn `.cmd`
/// shims, `.js`/`.mjs`/`.cjs` scripts, and `.ps1` shims to direct executable / `node.exe` / PowerShell
/// invocations so arguments never pass through `cmd.exe` escaping or length limits and the child joins
/// Studio's Job Object directly.
fn command_for_bin(bin: &Path) -> tokio::process::Command {
    #[cfg(windows)]
    {
        let ps = crate::process_guard::windows_system32(r"WindowsPowerShell\v1.0\powershell.exe");
        match resolve_windows_bin_target(bin, resolve_node_bin().as_deref(), &ps) {
            WindowsCommandTarget::Direct(exe) => return tokio::process::Command::new(exe),
            WindowsCommandTarget::Node { node, script } => {
                let mut cmd = tokio::process::Command::new(node);
                cmd.arg(script);
                return cmd;
            }
            WindowsCommandTarget::PowerShellScript { powershell, script } => {
                let mut cmd = tokio::process::Command::new(powershell);
                cmd.args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"]);
                cmd.arg(script);
                return cmd;
            }
        }
    }
    #[cfg(not(windows))]
    tokio::process::Command::new(bin)
}

/// Sets `PATH` while stripping case-variant `Path` keys on Windows so children never receive
/// duplicate `Path` / `PATH` entries with conflicting values.
fn set_env_path(cmd: &mut tokio::process::Command, path: &str) {
    #[cfg(windows)]
    {
        for (k, _) in std::env::vars_os() {
            if k.to_str().is_some_and(|s| s.eq_ignore_ascii_case("PATH")) {
                cmd.env_remove(&k);
            }
        }
    }
    cmd.env("PATH", path);
}

/// Removes an environment variable and, on Windows, any differently-cased inherited alias.
fn remove_env_ci(cmd: &mut tokio::process::Command, key: &str) {
    cmd.env_remove(key);
    #[cfg(windows)]
    {
        for (k, _) in std::env::vars_os() {
            if k.to_str().is_some_and(|s| s.eq_ignore_ascii_case(key)) {
                cmd.env_remove(&k);
            }
        }
    }
}

#[cfg(not(windows))]
fn build_search_path() -> String {
    let shell = std::env::var("SHELL").ok().filter(|s| s.starts_with('/')).unwrap_or_else(|| "/bin/zsh".into());
    let probe = |flag: &str, timeout_secs: u64| -> Option<String> {
        std::process::Command::new(&shell)
            .args([flag, "printf '%s' \"$PATH\""])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .ok()
            .and_then(|mut child| {
                let deadline = std::time::Instant::now() + Duration::from_secs(timeout_secs);
                loop {
                    match child.try_wait() {
                        Ok(Some(status)) => {
                            if !status.success() {
                                return None;
                            }
                            let mut out = String::new();
                            if let Some(mut stdout) = child.stdout.take() {
                                use std::io::Read;
                                let _ = stdout.read_to_string(&mut out);
                            }
                            let trimmed = out.trim().to_string();
                            return (!trimmed.is_empty()).then_some(trimmed);
                        }
                        Ok(None) => {
                            if std::time::Instant::now() >= deadline {
                                let _ = child.kill();
                                let _ = child.wait();
                                return None;
                            }
                            std::thread::sleep(Duration::from_millis(25));
                        }
                        Err(_) => {
                            let _ = child.kill();
                            let _ = child.wait();
                            return None;
                        }
                    }
                }
            })
    };
    // Try interactive login shell first (picks up nvm/mise/homebrew from .zshrc), with fast non-interactive fallback.
    let from_shell = probe("-ilc", 2).or_else(|| probe("-lc", 3)).unwrap_or_default();
    let h = home();
    let mut dirs: Vec<String> = from_shell.split(':').filter(|d| d.starts_with('/')).map(str::to_string).collect();
    // Pick up the newest nvm-managed Node bin dir if present (nvm is typically loaded only in .zshrc).
    let mut nvm_bins: Vec<PathBuf> = Vec::new();
    if let Ok(rd) = std::fs::read_dir(h.join(".nvm/versions/node")) {
        let mut versions: Vec<PathBuf> = rd.flatten().map(|e| e.path().join("bin")).filter(|p| p.is_dir()).collect();
        versions.sort();
        versions.reverse();
        nvm_bins.extend(versions.into_iter().take(2));
    }
    let mut extras = vec![
        h.join(".local/bin"),
        h.join(".claude/local"),
        h.join(".npm-global/bin"),
        h.join(".bun/bin"),
        h.join(".opencode/bin"),
        h.join(".volta/bin"),
        h.join(".local/share/mise/shims"),
        h.join(".asdf/shims"),
        h.join("Library/pnpm"),
        h.join(".local/share/pnpm"),
        h.join(".antigravity/antigravity/bin"),
        h.join(".antigravity/bin"),
        h.join(".agy/bin"),
    ];
    extras.extend(nvm_bins);
    extras.extend([
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
        PathBuf::from("/usr/bin"),
        PathBuf::from("/bin"),
    ]);
    if let Some(bundled) = super::workspace::node_binary().and_then(|n| n.parent().map(Path::to_path_buf)) {
        extras.push(bundled);
    }
    for extra in extras {
        let d = extra.to_string_lossy().to_string();
        if !dirs.contains(&d) {
            dirs.push(d);
        }
    }
    dirs.join(":")
}

static SEARCH_PATH_CACHE: OnceLock<RwLock<Option<String>>> = OnceLock::new();

/// Refreshes the cached login-shell PATH (called on "Look again" and after CLI installs).
pub(super) fn refresh_search_path() -> String {
    let fresh = build_search_path();
    let lock = SEARCH_PATH_CACHE.get_or_init(|| RwLock::new(None));
    if let Ok(mut g) = lock.write() {
        *g = Some(fresh.clone());
    }
    fresh
}

/// The PATH of the person's login shell plus common nvm/volta/mise/asdf/pnpm and bundled Node dirs.
pub(super) fn search_path() -> String {
    let lock = SEARCH_PATH_CACHE.get_or_init(|| RwLock::new(None));
    if let Ok(g) = lock.read() {
        if let Some(ref p) = *g {
            return p.clone();
        }
    }
    refresh_search_path()
}

fn is_executable_file(p: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        p.metadata().is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
    }
    #[cfg(not(unix))]
    {
        p.metadata().is_ok_and(|m| m.is_file())
    }
}

pub(super) fn find_all_bins(names: &[&str]) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for dir in search_path().split(super::workspace::PATH_SEP) {
        if dir.is_empty() {
            continue;
        }
        for n in names {
            #[cfg(windows)]
            let candidates: Vec<PathBuf> = {
                let d = Path::new(dir);
                // Prefer Windows executables and npm/pnpm/PowerShell shims before bare POSIX shell shims.
                vec![
                    d.join(format!("{n}.exe")),
                    d.join(format!("{n}.cmd")),
                    d.join(format!("{n}.bat")),
                    d.join(format!("{n}.ps1")),
                    d.join(n),
                ]
            };
            #[cfg(not(windows))]
            let candidates: Vec<PathBuf> = vec![Path::new(dir).join(n)];
            for p in candidates {
                if is_executable_file(&p) && seen.insert(p.clone()) {
                    out.push(p);
                }
            }
        }
    }
    out
}

pub(super) fn find_bin(names: &[&str]) -> Option<PathBuf> {
    find_all_bins(names).into_iter().next()
}

/// Probes every matching candidate binary on PATH with `--version` so one broken/stale executable
/// earlier on PATH never hides a working installation later on PATH.
async fn find_working_agent_bin(config_dir: &Path, a: &'static Agent) -> Option<(PathBuf, Option<String>)> {
    let mut candidates = Vec::new();
    if a.id == "antigravity" {
        if let Some(p) = find_studio_antigravity_bin(config_dir) {
            candidates.push(p);
        }
    }
    for p in find_all_bins(a.bins) {
        if !candidates.contains(&p) {
            candidates.push(p);
        }
    }
    for cand in &candidates {
        if let Some((true, out)) = run_for(config_dir, a.id, cand, &["--version"], Duration::from_secs(6)).await {
            let ver = first_line(&strip_ansi_line(&out));
            return Some((cand.clone(), (!ver.is_empty()).then_some(ver)));
        }
    }
    // Fallback to the first executable if none answered `--version` cleanly (e.g. slow first-run).
    candidates.into_iter().next().map(|p| (p, None))
}

const ANTIGRAVITY_CLI_MANIFEST_BASE: &str = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";
const ANTIGRAVITY_MAX_DOWNLOAD_BYTES: usize = 512 * 1024 * 1024;

#[derive(Clone, Debug, PartialEq)]
struct AntigravityReleaseAsset {
    version: String,
    url: String,
    sha512: String,
    executable_name: String,
    is_tar_gz: bool,
}

fn antigravity_cli_target() -> Option<(&'static str, &'static str, &'static str)> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => Some(("darwin_arm64", "darwin-arm", "cli_mac_arm64.tar.gz")),
        ("macos", "x86_64") => Some(("darwin_amd64", "darwin-x64", "cli_mac_x64.tar.gz")),
        ("linux", "aarch64") => Some(("linux_arm64", "linux-arm", "cli_linux_arm64.tar.gz")),
        ("linux", "x86_64") => Some(("linux_amd64", "linux-x64", "cli_linux_x64.tar.gz")),
        ("windows", "x86_64") => Some(("windows_amd64", "windows-x64", "cli_windows_x64.exe")),
        _ => None,
    }
}

fn parse_antigravity_release_manifest(
    v: &Value,
    folder: &str,
    asset_file: &str,
) -> Option<AntigravityReleaseAsset> {
    let version = v.get("version").and_then(Value::as_str)?.trim();
    if version.is_empty()
        || !version.split('.').enumerate().all(|(i, p)| i < 3 && !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
        || version.split('.').count() != 3
    {
        return None;
    }
    let url = v.get("url").and_then(Value::as_str)?.trim();
    let sha512 = v.get("sha512").and_then(Value::as_str)?.trim().to_ascii_lowercase();
    if sha512.len() != 128 || !sha512.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let prefix = format!("https://storage.googleapis.com/antigravity-public/antigravity-cli/{version}-");
    let rest = url.strip_prefix(&prefix)?;
    let (build_num, tail) = rest.split_once('/')?;
    if build_num.is_empty() || !build_num.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let expected_tail = format!("{folder}/{asset_file}");
    if tail != expected_tail {
        return None;
    }
    let is_tar_gz = asset_file.ends_with(".tar.gz");
    Some(AntigravityReleaseAsset {
        version: version.to_string(),
        url: url.to_string(),
        sha512,
        executable_name: if is_tar_gz { "antigravity".to_string() } else { "agy.exe".to_string() },
        is_tar_gz,
    })
}

fn studio_antigravity_tools_dir(config_dir: &Path) -> PathBuf {
    config_dir.join("tools").join("antigravity")
}

/// Studio's own isolated `GEMINI_HOME` for Antigravity so Google sign-in, token refresh, and logout
/// never collide with `~/.gemini/antigravity-unified-session` or global terminal sessions.
fn studio_antigravity_profile_dir(config_dir: &Path) -> PathBuf {
    config_dir.join("providers").join("antigravity").join("gemini-home")
}

/// Discovers Studio's own managed Antigravity CLI binary under `<config_dir>/tools/antigravity`.
/// Studio uses only its own isolated configuration directory and never reads other apps' state.
fn find_studio_antigravity_bin(config_dir: &Path) -> Option<PathBuf> {
    let root = studio_antigravity_tools_dir(config_dir);
    if let Ok(raw) = std::fs::read_to_string(root.join("active.json")) {
        if let Ok(v) = serde_json::from_str::<Value>(&raw) {
            if let Some(ver) = v.get("version").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                for exe in ["antigravity", "agy", "agy.exe", "antigravity.exe"] {
                    let cand = root.join("versions").join(ver).join(exe);
                    if is_executable_file(&cand) {
                        return Some(cand);
                    }
                }
            }
        }
    }
    let mut versions: Vec<(std::time::SystemTime, PathBuf)> = vec![];
    if let Ok(rd) = std::fs::read_dir(root.join("versions")) {
        for ent in rd.flatten() {
            let dir = ent.path();
            for exe in ["antigravity", "agy", "agy.exe", "antigravity.exe"] {
                let cand = dir.join(exe);
                if is_executable_file(&cand) {
                    let mtime = cand.metadata().and_then(|m| m.modified()).unwrap_or(std::time::UNIX_EPOCH);
                    versions.push((mtime, cand));
                }
            }
        }
    }
    versions.sort_by(|a, b| b.0.cmp(&a.0));
    versions.into_iter().next().map(|(_, best)| best)
}

fn find_agent_bin(config_dir: &Path, a: &'static Agent) -> Option<PathBuf> {
    if a.id == "antigravity" {
        // Prefer Studio's own managed CLI when installed, else fall back to a working CLI on PATH.
        if let Some(p) = find_studio_antigravity_bin(config_dir) {
            return Some(p);
        }
        return find_bin(a.bins);
    }
    find_bin(a.bins)
}

const SCRUB_ENV_PREFIXES: &[&str] = &["OVERTCMS_", "STUDIO_", "OVERT_CLOUD_"];

fn is_scrubbed_studio_env_key(key: &str) -> bool {
    let upper = key.to_ascii_uppercase();
    SCRUB_ENV_PREFIXES.iter().any(|prefix| upper.starts_with(prefix))
}

fn scrub_child_env_with<I>(cmd: &mut tokio::process::Command, keys: I)
where
    I: IntoIterator<Item = std::ffi::OsString>,
{
    // Always record explicit removal for OVERTCMS_API_KEY even when unset in the parent env.
    cmd.env_remove("OVERTCMS_API_KEY");
    for key in keys {
        if key.to_str().is_some_and(is_scrubbed_studio_env_key) {
            cmd.env_remove(&key);
        }
    }
}

/// Strips Studio, Core, and Cloud variables (`OVERTCMS_*`, `STUDIO_*`, `OVERT_CLOUD_*`) from
/// child processes while preserving OS basics and user provider keys (outside `antigravity`).
fn scrub_child_env(cmd: &mut tokio::process::Command) {
    scrub_child_env_with(cmd, std::env::vars_os().map(|(k, _)| k));
}

fn apply_agent_env(cmd: &mut tokio::process::Command, config_dir: &Path, agent_id: &str) {
    if agent_id == "claude" {
        for key in [
            "CLAUDECODE",
            "CLAUDE_CODE_ENTRYPOINT",
            "CLAUDE_CODE_SSE_PORT",
            "CLAUDE_CODE_SESSION_ID",
            "CLAUDE_CODE_TASK_LIST_ID",
            "CLAUDE_CODE_EMIT_TOOL_USE_SUMMARIES",
            "ANTHROPIC_LOG",
        ] {
            remove_env_ci(cmd, key);
        }
        return;
    }
    if agent_id != "antigravity" {
        return;
    }
    let profile = studio_antigravity_profile_dir(config_dir);
    let _ = std::fs::create_dir_all(&profile);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&profile, std::fs::Permissions::from_mode(0o700));
    }
    for key in [
        "GEMINI_API_KEY",
        "GOOGLE_API_KEY",
        "GOOGLE_APPLICATION_CREDENTIALS",
        "GOOGLE_CLOUD_PROJECT",
        "GOOGLE_CLOUD_LOCATION",
        "GOOGLE_CLOUD_QUOTA_PROJECT",
        "GOOGLE_GENAI_USE_VERTEXAI",
        "GCLOUD_PROJECT",
        "CLOUDSDK_CORE_PROJECT",
        "AGY_ACP_CCPA_PROJECT",
    ] {
        remove_env_ci(cmd, key);
    }
    cmd.env("GEMINI_HOME", &profile);
    cmd.env("AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "1");
    cmd.env("AGY_ACP_FORCE_FILE_STORAGE", "1");
    cmd.env("AGY_CLI_DISABLE_AUTO_UPDATE", "true");
    // Keeps Antigravity 1.5+ profile tokens isolated from interactive terminal/keyring sessions.
    if std::env::var("SSH_CONNECTION").ok().filter(|s| !s.trim().is_empty()).is_none() {
        cmd.env("SSH_CONNECTION", "127.0.0.1 0 127.0.0.1 0");
    }
}

/// Validates that an auto-opened sign-in URL belongs strictly to the provider's official auth hosts.
fn is_allowed_sign_in_url(agent_id: &str, raw_url: &str) -> bool {
    let Ok(u) = url::Url::parse(raw_url) else { return false };
    if u.scheme() != "https" {
        return false;
    }
    let Some(host) = u.host_str().map(|h| h.to_ascii_lowercase()) else { return false };
    let allowed: &[&str] = match agent_id {
        "claude" => &["claude.ai", "claude.com", "anthropic.com", "console.anthropic.com"],
        "codex" => &["openai.com", "chatgpt.com"],
        "antigravity" => &["accounts.google.com", "antigravity.google"],
        "opencode" => &["opencode.ai"],
        _ => &[],
    };
    allowed.iter().any(|d| host == *d || host.ends_with(&format!(".{d}")))
}

/// Parses `claude auth status --json` strictly from `loggedIn` (never inferring signed-in from `apiProvider`).
fn parse_claude_auth_status(raw: &str) -> (&'static str, Option<String>, Option<String>) {
    let v = parse_first_json_object(raw);
    if v.is_null() {
        return ("unknown", None, None);
    }
    let Some(logged_in) = v.get("loggedIn").and_then(Value::as_bool) else {
        return ("unknown", None, None);
    };
    if !logged_in {
        return ("signed-out", None, None);
    }
    let who = ["email", "account", "organization"].iter().find_map(|k| {
        v.get(*k).and_then(|x| {
            x.as_str()
                .map(str::to_string)
                .or_else(|| x.get("email").and_then(Value::as_str).map(str::to_string))
        })
    });
    let plan = v
        .get("subscriptionType")
        .or_else(|| v.get("authMethod"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("none"))
        .map(str::to_string);
    ("signed-in", who, plan)
}

/// Extracts the leading major version number (e.g. `"opencode 2.0.1"` -> `Some(2)`).
fn parse_major_version(raw: &str) -> Option<u32> {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    let re = RE.get_or_init(|| regex::Regex::new(r"(\d+)\.\d+").expect("semver major"));
    re.captures(raw)?.get(1)?.as_str().parse().ok()
}

fn validate_oauth_login_code(raw: &str) -> Option<String> {
    let trimmed = raw
        .trim()
        .trim_matches(|c| matches!(c, '"' | '\'' | '`'))
        .trim();
    if trimmed.is_empty() || trimmed.len() > 4096 {
        return None;
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return None;
    }
    Some(trimmed.to_string())
}

fn email_regex() -> &'static regex::Regex {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    RE.get_or_init(|| regex::Regex::new(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}").expect("email pattern"))
}

fn url_regex() -> &'static regex::Regex {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    RE.get_or_init(|| regex::Regex::new(r"https://[^\s'\x22<>]+").expect("url pattern"))
}

fn opencode_auth_candidate_paths(
    home_dir: &Path,
    local_app_data: Option<&Path>,
    app_data: Option<&Path>,
) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    if cfg!(windows) {
        if let Some(local) = local_app_data {
            paths.push(local.join("opencode").join("auth.json"));
        }
        if let Some(roaming) = app_data {
            paths.push(roaming.join("opencode").join("auth.json"));
        }
    }
    paths.push(home_dir.join(".local").join("share").join("opencode").join("auth.json"));
    if !cfg!(windows) {
        if let Some(local) = local_app_data {
            paths.push(local.join("opencode").join("auth.json"));
        }
        if let Some(roaming) = app_data {
            paths.push(roaming.join("opencode").join("auth.json"));
        }
    }
    paths
}

fn opencode_authenticated_providers_from(paths: &[PathBuf]) -> Vec<String> {
    for path in paths {
        let Ok(raw) = std::fs::read_to_string(path) else { continue };
        let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&raw) else { continue };
        let providers: Vec<String> = map
            .into_iter()
            .filter_map(|(k, v)| {
                let non_empty = match &v {
                    Value::Object(o) => o.values().any(|val| match val {
                        Value::String(s) => !s.trim().is_empty(),
                        Value::Bool(b) => *b,
                        Value::Number(_) => true,
                        Value::Array(a) => !a.is_empty(),
                        Value::Object(m) => !m.is_empty(),
                        Value::Null => false,
                    }),
                    Value::String(s) => !s.trim().is_empty(),
                    _ => false,
                };
                non_empty.then_some(k)
            })
            .collect();
        if !providers.is_empty() {
            return providers;
        }
    }
    vec![]
}

/// True when OpenCode has at least one non-empty provider credential in `auth.json`.
fn opencode_authenticated_providers() -> Vec<String> {
    let local = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
    let roaming = std::env::var_os("APPDATA").map(PathBuf::from);
    let paths = opencode_auth_candidate_paths(&home(), local.as_deref(), roaming.as_deref());
    opencode_authenticated_providers_from(&paths)
}

fn codex_has_local_auth() -> bool {
    let path = home().join(".codex/auth.json");
    let Ok(raw) = std::fs::read_to_string(path) else { return false };
    let Ok(v) = serde_json::from_str::<Value>(&raw) else { return false };
    let has_key = v.get("OPENAI_API_KEY").and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty());
    let has_tokens = v
        .get("tokens")
        .and_then(Value::as_object)
        .is_some_and(|t| t.get("access_token").or_else(|| t.get("id_token")).and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty()));
    has_key || has_tokens
}

fn gemini_has_local_auth() -> bool {
    let path = home().join(".gemini/oauth_creds.json");
    if let Ok(raw) = std::fs::read_to_string(path) {
        if let Ok(v) = serde_json::from_str::<Value>(&raw) {
            let has_tok = ["access_token", "refresh_token", "id_token"]
                .iter()
                .any(|k| v.get(*k).and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty()));
            if has_tok {
                return true;
            }
        }
    }
    std::env::var("GEMINI_API_KEY").ok().is_some_and(|s| !s.trim().is_empty())
}

fn run_for_command(config_dir: &Path, agent_id: &str, bin: &Path, args: &[&str]) -> tokio::process::Command {
    let mut cmd = command_for_bin(bin);
    crate::process_guard::hide_console_window(&mut cmd);
    scrub_child_env(&mut cmd);
    set_env_path(&mut cmd, &search_path());
    cmd.args(args)
        .env("NO_COLOR", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    apply_agent_env(&mut cmd, config_dir, agent_id);
    cmd
}

/// Runs a program the way the person's terminal would (their PATH), with a time limit.
async fn run_for(config_dir: &Path, agent_id: &str, bin: &Path, args: &[&str], limit: Duration) -> Option<(bool, String)> {
    let mut cmd = run_for_command(config_dir, agent_id, bin, args);
    let out = tokio::time::timeout(limit, cmd.output()).await.ok()?.ok()?;
    let text = format!("{}\n{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    Some((out.status.success(), text.trim().to_string()))
}

/// Extracts the first JSON object from noisy CLI output without ever panicking on mismatched braces.
fn parse_first_json_object(raw: &str) -> Value {
    let t = strip_ansi_line(raw);
    for (idx, ch) in t.char_indices() {
        if ch == '{' {
            if let Some(Ok(v)) = serde_json::Deserializer::from_str(&t[idx..]).into_iter::<Value>().next() {
                if v.is_object() {
                    return v;
                }
            }
        }
    }
    Value::Null
}

/// Reads lines from a child pipe without aborting on invalid UTF-8 bytes.
async fn read_lossy_line<R: tokio::io::AsyncBufRead + Unpin>(reader: &mut R, buf: &mut Vec<u8>) -> std::io::Result<Option<String>> {
    buf.clear();
    let n = reader.read_until(b'\n', buf).await?;
    if n == 0 {
        return Ok(None);
    }
    while matches!(buf.last(), Some(b'\n' | b'\r')) {
        buf.pop();
    }
    Ok(Some(String::from_utf8_lossy(buf).into_owned()))
}

fn first_line(s: &str) -> String {
    s.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or("").chars().take(160).collect()
}

async fn describe(config_dir: &Path, a: &'static Agent) -> Value {
    let mcp_support = matches!(a.id, "claude" | "codex" | "opencode" | "antigravity");
    let base = json!({
        "id": a.id, "name": a.name, "maker": a.maker, "description": a.description, "primary": a.primary, "docs": a.docs,
        "mcpSupport": mcp_support,
        "install": if a.install.is_empty() { Value::Null } else { json!(a.install) },
        "signIn": match a.sign_in {
            SignIn::Browser(_) => json!({ "kind": "browser" }),
            SignIn::BrowserWithCode(_) => json!({ "kind": "oauth-code" }),
            SignIn::Terminal(cmd) => json!({ "kind": "terminal", "command": cmd }),
        },
        "canSignOut": a.sign_out.is_some(),
    });
    let Some((bin, version)) = find_working_agent_bin(config_dir, a).await else {
        let app = a.app.is_some_and(|p| Path::new(p).is_dir());
        return merge(base, json!({ "installed": false, "appInstalled": app, "auth": "unknown" }));
    };
    let mut unsupported = false;
    let (auth, account, mut note): (&str, Option<String>, Option<String>) = match a.status {
        Status::ClaudeJson => match run_for(config_dir, a.id, &bin, &["auth", "status", "--json"], Duration::from_secs(8)).await {
            Some((_, raw)) => parse_claude_auth_status(&raw),
            None => ("unknown", None, None),
        },
        Status::CodexStatus => match run_for(config_dir, a.id, &bin, &["login", "status"], Duration::from_secs(8)).await {
            Some((ok, t)) if ok && t.to_lowercase().contains("logged in") => {
                let clean = strip_ansi_line(&t);
                let email = email_regex().find(&clean).map(|m| m.as_str().to_string());
                ("signed-in", email, Some(first_line(&clean)).filter(|s| !s.is_empty()))
            }
            Some(_) => {
                if codex_has_local_auth() {
                    ("signed-in", None, None)
                } else {
                    ("signed-out", None, None)
                }
            }
            None => {
                if codex_has_local_auth() {
                    ("signed-in", None, None)
                } else {
                    ("unknown", None, None)
                }
            }
        },
        Status::AgyStatus => match run_for(config_dir, a.id, &bin, &["login", "--status"], Duration::from_secs(12)).await {
            Some((ok, raw)) => {
                let t = strip_ansi_line(&raw);
                let lower = t.to_ascii_lowercase();
                if ok || (lower.contains("signed in") && !lower.contains("not signed in")) {
                    let email = email_regex().find(&t).map(|m| m.as_str().to_string());
                    ("signed-in", email, Some(first_line(&t)).filter(|s| !s.is_empty()))
                } else {
                    ("signed-out", None, None)
                }
            }
            None => ("unknown", None, None),
        },
        Status::OpenCodeAuth => {
            if let Some(refusal) = unsupported_version(a.id, version.as_deref()) {
                unsupported = true;
                ("unknown", None, Some(refusal.into()))
            } else {
                let provs = opencode_authenticated_providers();
                if !provs.is_empty() {
                    ("signed-in", None, Some(format!("{} provider{} connected", provs.len(), if provs.len() == 1 { "" } else { "s" })))
                } else {
                    ("signed-out", None, None)
                }
            }
        }
        Status::GeminiAuth => {
            if gemini_has_local_auth() {
                ("signed-in", None, None)
            } else {
                ("signed-out", None, None)
            }
        }
        Status::KiroWhoami => match run_for(config_dir, a.id, &bin, &["whoami", "--format", "json"], Duration::from_secs(8)).await {
            Some((_, raw)) => {
                let v = parse_first_json_object(&raw);
                match v.get("account") {
                    Some(Value::Null) => ("signed-out", None, None),
                    Some(acc) => ("signed-in", acc.get("email").and_then(Value::as_str).map(str::to_string), None),
                    None => ("unknown", None, None),
                }
            }
            None => ("unknown", None, None),
        },
        Status::Unknown => ("unknown", None, None),
    };
    // Surface when a shell-inherited provider API key is active so billing is never a surprise.
    let env_key_active = match a.id {
        "claude" => std::env::var("ANTHROPIC_API_KEY").ok().is_some_and(|s| !s.trim().is_empty()),
        "codex" => std::env::var("OPENAI_API_KEY").ok().is_some_and(|s| !s.trim().is_empty()),
        _ => false,
    };
    if env_key_active {
        let tag = "Uses an API key from your environment";
        note = Some(match note {
            Some(existing) if !existing.is_empty() => format!("{existing} · {tag}"),
            _ => tag.to_string(),
        });
    }
    merge(
        base,
        json!({
            "installed": true,
            "path": bin.to_string_lossy(),
            "version": version,
            "auth": auth,
            "account": account,
            "note": note,
            "unsupported": unsupported,
            "envKeyActive": env_key_active,
        }),
    )
}

fn merge(mut a: Value, b: Value) -> Value {
    if let (Some(o), Value::Object(extra)) = (a.as_object_mut(), b) {
        o.extend(extra);
    }
    a
}

// Sign-ins in progress ----------------------------------------------------------------------------

#[derive(Default)]
struct Run {
    url: Option<String>,
    lines: Vec<String>,
    stderr_lines: Vec<String>,
    exit: Option<i32>,
    pid: Option<u32>,
    abort: Option<tokio::task::AbortHandle>,
    needs_code: bool,
    code_submitted: bool,
    code_error: Option<String>,
    code_tx: Option<tokio::sync::mpsc::UnboundedSender<String>>,
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LastRunMeta {
    pub workspace_changed: bool,
    pub site_code_changed: bool,
    pub changed_docs: Vec<String>,
    pub core_changed: bool,
    pub prev_commit: Option<String>,
    pub commit: Option<String>,
    /// Files that changed during the turn by someone else's hand.
    pub kept_files: Vec<String>,
    pub exit_code: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default)]
    pub session_invalid: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub diff_summary: Option<Value>,
}

#[derive(Clone, Debug, serde::Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentModel {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub thinking_levels: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_thinking_level: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
}

const MODELS_CACHE_TTL: Duration = Duration::from_secs(60);

/// Process ids of the agents at work on a chat turn: what quitting stops, and what makes a save of
/// the person's own count as theirs.
#[derive(Clone, Default)]
pub struct ActiveChats(std::sync::Arc<Mutex<HashSet<u32>>>);

impl ActiveChats {
    /// Counts the process as active until the guard drops, however its turn ends.
    pub fn track(&self, pid: Option<u32>) -> ChatPidGuard {
        if let (Some(p), Ok(mut chats)) = (pid, self.0.lock()) {
            chats.insert(p);
        }
        ChatPidGuard { chats: self.clone(), pid }
    }

    pub fn is_empty(&self) -> bool {
        self.0.lock().map(|c| c.is_empty()).unwrap_or(true)
    }

    fn drain(&self) -> Vec<u32> {
        self.0.lock().map(|mut c| c.drain().collect()).unwrap_or_default()
    }
}

pub struct ChatPidGuard {
    chats: ActiveChats,
    pid: Option<u32>,
}

impl Drop for ChatPidGuard {
    fn drop(&mut self) {
        if let (Some(p), Ok(mut chats)) = (self.pid, self.chats.0.lock()) {
            chats.remove(&p);
        }
    }
}

#[derive(Default)]
pub struct Agents {
    runs: Mutex<HashMap<String, Run>>,
    installs: Mutex<HashMap<String, Run>>,
    models: Mutex<HashMap<String, (std::time::Instant, Vec<AgentModel>)>>,
    pub active_chats: ActiveChats,
    /// Which files each running agent changed, so its Undo leaves everyone else's alone.
    pub turns: super::turns::Turns,
    last_runs: Mutex<HashMap<String, LastRunMeta>>,
    /// Live active-turn steer registry for native mid-turn steering without killing CLI processes.
    pub steer_hub: super::agent_protocols::SteerHub,
}

fn kill_pgid(pid: u32, hard: bool) {
    #[cfg(unix)]
    unsafe {
        let sig = if hard { libc::SIGKILL } else { libc::SIGTERM };
        libc::kill(-(pid as i32), sig);
    }
    #[cfg(target_os = "windows")]
    {
        crate::process_guard::terminate_process_group(pid, if hard { 0 } else { 1500 });
    }
    #[cfg(all(not(unix), not(target_os = "windows")))]
    let _ = (pid, hard);
}

#[cfg(unix)]
fn pgid_alive(pid: u32) -> bool {
    unsafe { libc::kill(-(pid as i32), 0) == 0 }
}

#[cfg(target_os = "windows")]
fn pgid_alive(pid: u32) -> bool {
    crate::process_guard::process_start_time(pid).is_some()
}

#[cfg(all(not(unix), not(target_os = "windows")))]
fn pgid_alive(_pid: u32) -> bool {
    false
}

impl Agents {
    /// True when any agent chat turn or CLI installation is currently running.
    pub fn has_active_work(&self) -> bool {
        let chats = !self.active_chats.is_empty();
        let installs = self
            .installs
            .lock()
            .map(|m| m.values().any(|r| r.exit.is_none()))
            .unwrap_or(false);
        chats || installs
    }

    /// Stops all in-flight sign-in, install, and chat child process groups, waiting up to 2 seconds
    /// after SIGTERM before escalating to SIGKILL so no orphan CLI keeps editing after Studio quits.
    pub fn stop_all(&self) {
        let mut pids: Vec<u32> = Vec::new();
        if let Ok(mut runs) = self.runs.lock() {
            for (_, r) in runs.drain() {
                if let Some(a) = r.abort {
                    a.abort();
                }
                if r.exit.is_none() {
                    if let Some(pid) = r.pid {
                        pids.push(pid);
                    }
                }
            }
        }
        if let Ok(mut inst) = self.installs.lock() {
            for (_, r) in inst.drain() {
                if let Some(a) = r.abort {
                    a.abort();
                }
                if r.exit.is_none() {
                    if let Some(pid) = r.pid {
                        pids.push(pid);
                    }
                }
            }
        }
        pids.extend(self.active_chats.drain());
        for pid in &pids {
            kill_pgid(*pid, false);
        }
        if !pids.is_empty() {
            let deadline = std::time::Instant::now() + Duration::from_secs(2);
            while std::time::Instant::now() < deadline && pids.iter().any(|p| pgid_alive(*p)) {
                std::thread::sleep(Duration::from_millis(50));
            }
            for pid in &pids {
                if pgid_alive(*pid) {
                    kill_pgid(*pid, true);
                }
            }
        }
    }
}

/// Runs the agent's official CLI installer in the background (`POST /agents/{id}/install`).
fn push_install_line(st: &Shared, id: &str, line: impl Into<String>) {
    let clean = line.into();
    if let Ok(mut inst) = st.agents.installs.lock() {
        if let Some(r) = inst.get_mut(id) {
            r.lines.push(clean.chars().take(240).collect());
            if r.lines.len() > 30 {
                r.lines.remove(0);
            }
        }
    }
}

fn finish_install(st: &Shared, id: &str, code: i32) {
    if let Ok(mut inst) = st.agents.installs.lock() {
        if let Some(r) = inst.get_mut(id) {
            r.exit = Some(code);
        }
    }
    let _ = st.events.send(json!({ "type": "agent-install", "id": id, "exit": code }));
}

/// Downloads Google's official Antigravity CLI from Google's release manifest into Studio's own
/// managed tools directory (`<config_dir>/tools/antigravity`), verifying SHA-512 before unpacking.
async fn start_antigravity_managed_install(st: &Shared, a: &'static Agent) -> Response {
    let Some((target, folder, asset_file)) = antigravity_cli_target() else {
        return error(StatusCode::BAD_REQUEST, "unsupported_platform", "Antigravity CLI is not available for this platform.");
    };
    if let Ok(inst) = st.agents.installs.lock() {
        if inst.get(a.id).is_some_and(|r| r.exit.is_none()) {
            return json_response(StatusCode::OK, json!({ "started": true, "alreadyRunning": true }));
        }
    }
    let id = a.id.to_string();
    if let Ok(mut inst) = st.agents.installs.lock() {
        inst.insert(
            id.clone(),
            Run {
                lines: vec!["Fetching Antigravity release manifest…".to_string()],
                ..Run::default()
            },
        );
    }
    let st2 = st.clone();
    let id_for_abort = id.clone();
    let handle = tokio::spawn(async move {
        let res: Result<(), String> = async {
            let client = reqwest::Client::builder()
                .timeout(Duration::from_secs(600))
                .connect_timeout(Duration::from_secs(20))
                .user_agent(format!("OvertCMS-Studio-Desktop/{}", st2.version))
                .build()
                .map_err(|e| format!("HTTP client error: {e}"))?;

            let manifest_url = format!("{ANTIGRAVITY_CLI_MANIFEST_BASE}/{target}.json");
            let manifest_val: Value = client
                .get(&manifest_url)
                .send()
                .await
                .map_err(|e| format!("Could not reach Antigravity release manifest: {e}"))?
                .error_for_status()
                .map_err(|e| format!("Antigravity release manifest returned an error: {e}"))?
                .json()
                .await
                .map_err(|e| format!("Invalid Antigravity release manifest: {e}"))?;

            let asset = parse_antigravity_release_manifest(&manifest_val, folder, asset_file)
                .ok_or_else(|| "Unexpected Antigravity release manifest format.".to_string())?;

            push_install_line(&st2, &id, format!("Downloading Antigravity {}…", asset.version));
            let resp = client
                .get(&asset.url)
                .send()
                .await
                .map_err(|e| format!("Download failed: {e}"))?
                .error_for_status()
                .map_err(|e| format!("Download server error: {e}"))?;

            let root = studio_antigravity_tools_dir(&st2.config_dir);
            let tmp_dir = root.join("tmp");
            std::fs::create_dir_all(&tmp_dir).map_err(|e| format!("Could not create tools dir: {e}"))?;
            let download_path = tmp_dir.join(format!("agy-{}-{asset_file}", asset.version));

            let mut file = tokio::fs::File::create(&download_path)
                .await
                .map_err(|e| format!("Could not create temp archive: {e}"))?;
            let mut hasher = ring::digest::Context::new(&ring::digest::SHA512);
            let mut stream = resp.bytes_stream();
            let mut total: usize = 0;
            let mut last_mb: usize = 0;
            use futures_util::StreamExt;
            while let Some(chunk) = stream.next().await {
                let bytes = chunk.map_err(|e| format!("Download interrupted: {e}"))?;
                total = total.saturating_add(bytes.len());
                if total > ANTIGRAVITY_MAX_DOWNLOAD_BYTES {
                    let _ = tokio::fs::remove_file(&download_path).await;
                    return Err("Antigravity download exceeded size limit.".to_string());
                }
                hasher.update(&bytes);
                file.write_all(&bytes)
                    .await
                    .map_err(|e| format!("Disk write error: {e}"))?;
                let mb = total / (1024 * 1024);
                if mb >= last_mb + 20 {
                    last_mb = mb;
                    push_install_line(&st2, &id, format!("Downloading Antigravity {} ({mb} MB)…", asset.version));
                }
            }
            file.flush().await.map_err(|e| format!("Flush error: {e}"))?;
            drop(file);

            push_install_line(&st2, &id, "Verifying SHA-512 checksum…");
            let digest = hex::encode(hasher.finish().as_ref());
            if digest != asset.sha512 {
                let _ = tokio::fs::remove_file(&download_path).await;
                return Err("Antigravity download checksum did not match.".to_string());
            }

            let versions_root = root.join("versions");
            let stage_dir = versions_root.join(format!(".staging-{}-{}", asset.version, std::process::id()));
            let _ = crate::process_guard::remove_dir_all_retry(&stage_dir);
            std::fs::create_dir_all(&stage_dir).map_err(|e| format!("Could not create staging dir: {e}"))?;

            if asset.is_tar_gz {
                push_install_line(&st2, &id, "Extracting Antigravity CLI…");
                #[cfg(windows)]
                let mut tar_cmd = tokio::process::Command::new(crate::process_guard::windows_system32("tar.exe"));
                #[cfg(not(windows))]
                let mut tar_cmd = tokio::process::Command::new("tar");
                crate::process_guard::hide_console_window(&mut tar_cmd);
                scrub_child_env(&mut tar_cmd);
                let status = tar_cmd
                    .args(["-xzf"])
                    .arg(&download_path)
                    .arg("-C")
                    .arg(&stage_dir)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::piped())
                    .output()
                    .await
                    .map_err(|e| format!("Could not extract archive: {e}"))?;
                let _ = crate::process_guard::remove_file_retry(&download_path);
                if !status.status.success() {
                    let _ = crate::process_guard::remove_dir_all_retry(&stage_dir);
                    let err = String::from_utf8_lossy(&status.stderr);
                    return Err(format!("Extract failed: {}", first_line(&err)));
                }
            } else {
                let dest = stage_dir.join(&asset.executable_name);
                crate::process_guard::rename_retry(&download_path, &dest)
                    .map_err(|e| format!("Could not place binary: {e}"))?;
            }

            // Locate the extracted executable inside the staging folder before touching the active version.
            let mut found_bin: Option<PathBuf> = None;
            for name in ["antigravity", "agy", "agy.exe", "antigravity.exe"] {
                let direct = stage_dir.join(name);
                if direct.is_file() {
                    found_bin = Some(direct);
                    break;
                }
            }
            if found_bin.is_none() {
                if let Ok(rd) = std::fs::read_dir(&stage_dir) {
                    for ent in rd.flatten() {
                        let p = ent.path();
                        if p.is_dir() {
                            for name in ["antigravity", "agy", "agy.exe", "antigravity.exe"] {
                                let cand = p.join(name);
                                if cand.is_file() {
                                    let dest = stage_dir.join(name);
                                    let _ = crate::process_guard::rename_retry(&cand, &dest);
                                    found_bin = Some(dest);
                                    break;
                                }
                            }
                        }
                    }
                }
            }
            let staged_bin = match found_bin {
                Some(p) => p,
                None => {
                    let _ = crate::process_guard::remove_dir_all_retry(&stage_dir);
                    return Err("Antigravity binary not found after extraction.".to_string());
                }
            };
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(&staged_bin, std::fs::Permissions::from_mode(0o755));
            }

            // Smoke-test `--version` before activating so a corrupt/incompatible binary never replaces a working one.
            push_install_line(&st2, &id, "Verifying Antigravity binary…");
            let verified = run_for(&st2.config_dir, "antigravity", &staged_bin, &["--version"], Duration::from_secs(12))
                .await
                .is_some_and(|(ok, _)| ok);
            if !verified {
                let _ = crate::process_guard::remove_dir_all_retry(&stage_dir);
                return Err("Downloaded Antigravity binary failed verification (--version).".to_string());
            }

            let exe_name = staged_bin
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("antigravity")
                .to_string();
            let ver_dir = versions_root.join(&asset.version);
            let backup_dir = versions_root.join(format!("{}.prev-{}", asset.version, std::process::id()));
            let had_prev = ver_dir.exists();
            if had_prev {
                let _ = crate::process_guard::remove_dir_all_retry(&backup_dir);
                crate::process_guard::rename_retry(&ver_dir, &backup_dir).map_err(|e| {
                    let _ = crate::process_guard::remove_dir_all_retry(&stage_dir);
                    format!("Could not preserve previous version: {e}")
                })?;
            }
            if let Err(e) = crate::process_guard::rename_retry(&stage_dir, &ver_dir) {
                if had_prev {
                    let _ = crate::process_guard::rename_retry(&backup_dir, &ver_dir);
                }
                let _ = crate::process_guard::remove_dir_all_retry(&stage_dir);
                return Err(format!("Could not activate staged version: {e}"));
            }
            let active_tmp = root.join("active.json.tmp");
            let active_path = root.join("active.json");
            let active_json = serde_json::to_string_pretty(&json!({
                "version": asset.version,
                "executable": exe_name,
            }))
            .unwrap_or_default();
            std::fs::write(&active_tmp, active_json).map_err(|e| format!("Could not save active release: {e}"))?;
            crate::process_guard::rename_retry(&active_tmp, &active_path)
                .map_err(|e| format!("Could not activate release: {e}"))?;
            if had_prev {
                let _ = crate::process_guard::remove_dir_all_retry(&backup_dir);
            }
            push_install_line(&st2, &id, format!("Installed Antigravity {}", asset.version));
            Ok(())
        }
        .await;

        match res {
            Ok(()) => finish_install(&st2, &id, 0),
            Err(msg) => {
                push_install_line(&st2, &id, msg);
                finish_install(&st2, &id, 1);
            }
        }
    });
    if let Ok(mut inst) = st.agents.installs.lock() {
        if let Some(r) = inst.get_mut(&id_for_abort) {
            r.abort = Some(handle.abort_handle());
        }
    }
    json_response(StatusCode::OK, json!({ "started": true }))
}

fn platform_install_command(a: &'static Agent) -> &'static str {
    #[cfg(windows)]
    {
        match a.id {
            "claude" => "irm https://claude.ai/install.ps1 | iex",
            "codex" => "$env:CODEX_NON_INTERACTIVE='1'; irm https://chatgpt.com/codex/install.ps1 | iex",
            "opencode" => "npm install -g opencode-ai",
            _ => a.install,
        }
    }
    #[cfg(not(windows))]
    {
        a.install
    }
}

fn install_flow_command(install_cmd: &str, path_parts: &[String], npm_prefix: &Path) -> tokio::process::Command {
    let sep = super::workspace::PATH_SEP.to_string();
    #[cfg(windows)]
    let mut cmd = {
        if let Some(pkg) = install_cmd.strip_prefix("npm install -g ") {
            if let Some((npm_prog, npm_prefix_args)) = super::workspace::npm_command() {
                let mut c = command_for_bin(&npm_prog);
                c.args(npm_prefix_args).args(["install", "-g", pkg.trim()]);
                c
            } else {
                let mut c = tokio::process::Command::new(crate::process_guard::windows_system32("cmd.exe"));
                c.args(["/C", install_cmd]);
                c
            }
        } else if install_cmd.contains("irm ") || install_cmd.contains("iex") {
            let mut c = tokio::process::Command::new(crate::process_guard::windows_system32(r"WindowsPowerShell\v1.0\powershell.exe"));
            c.args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", install_cmd]);
            c
        } else {
            let mut c = tokio::process::Command::new(crate::process_guard::windows_system32("cmd.exe"));
            c.args(["/C", install_cmd]);
            c
        }
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = tokio::process::Command::new("/bin/bash");
        c.args(["-o", "pipefail", "-c", install_cmd]);
        c
    };
    crate::process_guard::hide_console_window(&mut cmd);
    scrub_child_env(&mut cmd);
    set_env_path(&mut cmd, &path_parts.join(&sep));
    cmd.env("NO_COLOR", "1")
        .env("CI", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(false);
    if install_cmd.starts_with("npm install -g ") {
        cmd.env("npm_config_prefix", npm_prefix);
    }
    #[cfg(unix)]
    cmd.process_group(0);
    cmd
}

/// Only executes the fixed, official command declared in `AGENTS`.
async fn start_install_flow(st: &Shared, a: &'static Agent) -> Response {
    if a.id == "antigravity" {
        return start_antigravity_managed_install(st, a).await;
    }
    let install_cmd = platform_install_command(a);
    if install_cmd.is_empty() {
        return error(StatusCode::BAD_REQUEST, "no_installer", &format!("{} must be installed from its website.", a.name));
    }
    if let Ok(inst) = st.agents.installs.lock() {
        if inst.get(a.id).is_some_and(|r| r.exit.is_none()) {
            return json_response(StatusCode::OK, json!({ "started": true, "alreadyRunning": true }));
        }
    }
    let mut path_parts: Vec<String> = vec![search_path()];
    if let Some(node_dir) = super::workspace::node_binary().and_then(|n| n.parent().map(|p| p.to_string_lossy().to_string())) {
        if !path_parts[0].split(super::workspace::PATH_SEP).any(|p| p == node_dir) {
            path_parts.push(node_dir);
        }
    }
    let npm_prefix = home().join(".npm-global");
    #[cfg(windows)]
    let _ = std::fs::create_dir_all(&npm_prefix);
    #[cfg(not(windows))]
    let _ = std::fs::create_dir_all(npm_prefix.join("bin"));

    let mut cmd = install_flow_command(install_cmd, &path_parts, &npm_prefix);

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return error(StatusCode::INTERNAL_SERVER_ERROR, "install_failed", &format!("Could not start installer for {}: {e}", a.name)),
    };
    let id = a.id.to_string();
    if let Ok(mut inst) = st.agents.installs.lock() {
        inst.insert(id.clone(), Run { pid: child.id(), ..Run::default() });
    }
    for stream in [
        child.stdout.take().map(|s| Box::new(s) as Box<dyn tokio::io::AsyncRead + Unpin + Send>),
        child.stderr.take().map(|s| Box::new(s) as Box<dyn tokio::io::AsyncRead + Unpin + Send>),
    ]
    .into_iter()
    .flatten()
    {
        let (st2, id2) = (st.clone(), id.clone());
        tokio::spawn(async move {
            let mut reader = BufReader::new(stream);
            let mut buf = Vec::new();
            while let Ok(Some(line)) = read_lossy_line(&mut reader, &mut buf).await {
                let clean = strip_ansi_line(&line);
                if clean.trim().is_empty() {
                    continue;
                }
                if let Ok(mut inst) = st2.agents.installs.lock() {
                    if let Some(r) = inst.get_mut(&id2) {
                        r.lines.push(clean.chars().take(240).collect());
                        if r.lines.len() > 30 {
                            r.lines.remove(0);
                        }
                    }
                }
            }
        });
    }
    let st2 = st.clone();
    tokio::spawn(async move {
        let mut code = match tokio::time::timeout(Duration::from_secs(300), child.wait()).await {
            Ok(Ok(s)) => s.code().unwrap_or(-1),
            _ => {
                let _ = child.kill().await;
                -1
            }
        };
        if code == 0 {
            refresh_search_path();
            if find_working_agent_bin(&st2.config_dir, a).await.is_none() {
                push_install_line(&st2, &id, format!("Installer finished, but {} could not be found or verified.", a.name));
                code = 1;
            }
        }
        if let Ok(mut inst) = st2.agents.installs.lock() {
            if let Some(r) = inst.get_mut(&id) {
                r.exit = Some(code);
            }
        }
        let _ = st2.events.send(json!({ "type": "agent-install", "id": id, "exit": code }));
    });
    json_response(StatusCode::OK, json!({ "started": true }))
}

#[cfg_attr(not(windows), allow(dead_code))]
fn escape_cmd_echo(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '^' => out.push_str("^^"),
            '&' => out.push_str("^&"),
            '|' => out.push_str("^|"),
            '<' => out.push_str("^<"),
            '>' => out.push_str("^>"),
            '(' => out.push_str("^("),
            ')' => out.push_str("^)"),
            '%' => out.push_str("%%"),
            _ => out.push(ch),
        }
    }
    out
}

#[cfg_attr(not(windows), allow(dead_code))]
fn sanitize_windows_batch_path_prefix(path_prefix: &str) -> String {
    let mut parts = Vec::new();
    for raw in path_prefix.split(';') {
        let entry = raw.trim();
        if entry.is_empty() || entry.contains(['"', '\r', '\n', '\0']) {
            continue;
        }
        parts.push(entry.replace('%', "%%"));
    }
    parts.join(";")
}

#[cfg_attr(not(windows), allow(dead_code))]
fn windows_terminal_script(command: &str, path_prefix: &str) -> Result<String, String> {
    if command.trim().is_empty() || command.contains(['\r', '\n', '\0']) {
        return Err("Invalid terminal command.".to_string());
    }
    let safe_prefix = sanitize_windows_batch_path_prefix(path_prefix);
    let path_line = if safe_prefix.is_empty() {
        String::new()
    } else {
        format!("set \"PATH={safe_prefix};%PATH%\"\r\n")
    };
    let echo_cmd = escape_cmd_echo(command);
    Ok(format!(
        "@echo off\r\nREM OvertCMS Studio: sign in to an AI agent you use on this computer.\r\n{path_line}echo Running: {echo_cmd}\r\necho.\r\ncall {command}\r\necho.\r\necho You can close this window and go back to OvertCMS Studio.\r\npause\r\n"
    ))
}

#[cfg_attr(not(windows), allow(dead_code))]
fn windows_terminal_cmd_raw_args(script_path: &Path) -> Result<String, String> {
    let script_str = script_path.to_string_lossy();
    if script_str.is_empty() || script_str.contains(['"', '\r', '\n', '\0']) {
        return Err("Invalid path for terminal launch.".to_string());
    }
    Ok(format!(r#"/C ""{script_str}"""#))
}

/// Opens a command in the system terminal (`.command` on macOS, `.cmd` on Windows). Only the
/// fixed commands in `AGENTS` are ever written here.
fn open_in_terminal(st: &Shared, id: &str, command: &str) -> Result<(), String> {
    let dir = std::env::temp_dir().join("overtcms-studio-agents");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;
        let _ = st;
        let file = dir.join(format!("{id}.cmd"));
        let script = windows_terminal_script(command, &search_path())?;
        std::fs::write(&file, script).map_err(|e| e.to_string())?;
        let cmd_exe = crate::process_guard::windows_system32("cmd.exe");
        let raw_args = windows_terminal_cmd_raw_args(&file)?;
        let mut cmd = std::process::Command::new(&cmd_exe);
        cmd.creation_flags(CREATE_NEW_CONSOLE)
            .raw_arg(raw_args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| e.to_string())?;
        return Ok(());
    }
    #[cfg(not(windows))]
    {
        let file = dir.join(format!("{id}.command"));
        let script = format!("#!/bin/zsh -il\n# OvertCMS Studio: sign in to an AI agent you use on this computer.\nclear\necho 'Running: {command}'\necho\n{command}\necho\necho 'You can close this window and go back to OvertCMS Studio.'\n");
        std::fs::write(&file, script).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?;
        }
        use tauri_plugin_opener::OpenerExt;
        st.app.opener().open_path(file.to_string_lossy(), None::<&str>).map_err(|e| e.to_string())
    }
}

/// Detects interactive CLI prompts asking the person to paste a one-time OAuth code on stdin
/// (including prompts printed without a trailing newline, e.g. `Paste code here if prompted > `).
fn looks_like_code_prompt(text: &str) -> bool {
    let low = text.to_ascii_lowercase();
    low.contains("paste code")
        || low.contains("paste the code")
        || low.contains("enter code")
        || low.contains("enter the code")
        || low.contains("authorization code")
        || low.contains("verification code")
}

fn looks_like_code_rejection(text: &str) -> bool {
    let low = text.to_ascii_lowercase();
    low.contains("invalid code")
        || low.contains("full code was copied")
        || low.contains("invalid authorization")
        || low.contains("please try again")
}

/// Extracts the first allowed sign-in URL from a complete CLI output line (after stripping ANSI/OSC-8).
fn extract_sign_in_url(agent_id: &str, line: &str) -> Option<String> {
    let clean = strip_ansi_line(line);
    let found = url_regex()
        .find(&clean)?
        .as_str()
        .trim_end_matches(&['.', ',', ';', ')', ']', '"', '\''][..])
        .to_string();
    is_allowed_sign_in_url(agent_id, &found).then_some(found)
}

fn oauth_flow_command(config_dir: &Path, agent_id: &str, bin: &Path, args: &[&str]) -> tokio::process::Command {
    let mut cmd = command_for_bin(bin);
    crate::process_guard::hide_console_window(&mut cmd);
    scrub_child_env(&mut cmd);
    set_env_path(&mut cmd, &search_path());
    cmd.args(args)
        .env("NO_COLOR", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    apply_agent_env(&mut cmd, config_dir, agent_id);
    #[cfg(unix)]
    cmd.process_group(0);
    cmd
}

/// Runs an agent's official OAuth sign-in flow (Claude Code, Codex, Antigravity).
/// Always keeps stdin piped so any pasted one-time authorization code can be forwarded directly
/// to the CLI, reads output chunk-by-chunk so non-newline prompts like Claude's
/// `Paste code here if prompted > ` are recognized immediately, only extracts URLs from complete
/// newline-terminated lines so long PKCE/state URLs are never truncated mid-chunk, and tracks
/// stderr separately so real login failures are never masked by a stdout prompt line.
async fn start_oauth_flow(
    st: &Shared,
    a: &'static Agent,
    args: &'static [&'static str],
    auto_open_url: bool,
    initial_needs_code: bool,
) -> Response {
    let Some(bin) = find_agent_bin(&st.config_dir, a) else {
        return error(StatusCode::NOT_FOUND, "not_installed", &format!("{} is not installed on this computer.", a.name));
    };
    if let Ok(mut runs) = st.agents.runs.lock() {
        if let Some(prev_pid) = runs.remove(a.id).and_then(|r| if r.exit.is_none() { r.pid } else { None }) {
            kill_pgid(prev_pid, false);
        }
    }
    let mut cmd = oauth_flow_command(&st.config_dir, a.id, &bin, args);
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return error(StatusCode::INTERNAL_SERVER_ERROR, "spawn_failed", &format!("Could not start {}: {e}", a.name)),
    };
    let id = a.id.to_string();
    let child_pid = child.id();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<String>();
    if let Some(mut stdin) = child.stdin.take() {
        tokio::spawn(async move {
            while let Some(code) = rx.recv().await {
                let _ = stdin.write_all(code.as_bytes()).await;
                let _ = stdin.write_all(b"\n").await;
                let _ = stdin.flush().await;
            }
        });
    }
    if let Ok(mut runs) = st.agents.runs.lock() {
        runs.insert(
            id.clone(),
            Run {
                pid: child_pid,
                needs_code: initial_needs_code,
                code_tx: Some(tx),
                ..Run::default()
            },
        );
    }
    let streams: [(bool, Option<Box<dyn tokio::io::AsyncRead + Unpin + Send>>); 2] = [
        (false, child.stdout.take().map(|s| Box::new(s) as Box<dyn tokio::io::AsyncRead + Unpin + Send>)),
        (true, child.stderr.take().map(|s| Box::new(s) as Box<dyn tokio::io::AsyncRead + Unpin + Send>)),
    ];
    for (is_stderr, maybe_stream) in streams {
        let Some(mut stream) = maybe_stream else { continue };
        let (st2, id2) = (st.clone(), id.clone());
        tokio::spawn(async move {
            use tokio::io::AsyncReadExt;
            let mut raw = [0u8; 4096];
            let mut pending = String::new();
            let mut prompted_this_pending = false;
            let process_piece = |piece: &str, record_line: bool| {
                let clean = strip_ansi_line(piece);
                let trimmed = clean.trim();
                if trimmed.is_empty() {
                    return;
                }
                let mut open_url: Option<String> = None;
                if let Ok(mut runs) = st2.agents.runs.lock() {
                    if let Some(r) = runs.get_mut(&id2) {
                        if r.pid != child_pid {
                            return;
                        }
                        // Only extract the sign-in URL from a complete line (never an incomplete chunk)
                        // so long OAuth URLs with PKCE code_challenge/state are never truncated mid-read.
                        if record_line && r.url.is_none() {
                            if let Some(found) = extract_sign_in_url(&id2, &clean) {
                                r.url = Some(found.clone());
                                if auto_open_url {
                                    open_url = Some(found);
                                }
                            }
                        }
                        let is_prompt = looks_like_code_prompt(trimmed);
                        if is_prompt {
                            r.needs_code = true;
                            if r.code_submitted && record_line {
                                // A fresh complete prompt line arrived after a submitted code: allow retry.
                                r.code_submitted = false;
                            }
                        }
                        if is_stderr && record_line && looks_like_code_rejection(trimmed) {
                            r.needs_code = true;
                            r.code_submitted = false;
                            r.code_error = Some(trimmed.chars().take(240).collect());
                        }
                        if record_line {
                            if is_stderr {
                                r.stderr_lines.push(trimmed.chars().take(300).collect());
                                if r.stderr_lines.len() > 30 {
                                    r.stderr_lines.remove(0);
                                }
                            } else if !is_prompt {
                                r.lines.push(trimmed.chars().take(300).collect());
                                if r.lines.len() > 30 {
                                    r.lines.remove(0);
                                }
                            }
                        }
                    }
                }
                if let Some(u) = open_url {
                    use tauri_plugin_opener::OpenerExt;
                    let _ = st2.app.opener().open_url(&u, None::<&str>);
                }
            };
            while let Ok(n) = stream.read(&mut raw).await {
                if n == 0 {
                    break;
                }
                pending.push_str(&String::from_utf8_lossy(&raw[..n]));
                while let Some(pos) = pending.find(['\n', '\r']) {
                    let line: String = pending.drain(..pos).collect();
                    let _ = pending.remove(0);
                    prompted_this_pending = false;
                    process_piece(&line, true);
                }
                // Detect non-newline prompts like `Paste code here if prompted > ` once per pending line,
                // without extracting partial URLs or resetting `code_submitted`.
                if !prompted_this_pending && !pending.trim().is_empty() {
                    let clean_pending = strip_ansi_line(&pending);
                    if looks_like_code_prompt(&clean_pending) {
                        prompted_this_pending = true;
                        process_piece(&pending, false);
                    }
                }
            }
            if !pending.trim().is_empty() {
                process_piece(&pending, true);
            }
        });
    }
    let st2 = st.clone();
    tokio::spawn(async move {
        let code = match tokio::time::timeout(Duration::from_secs(600), child.wait()).await {
            Ok(Ok(s)) => s.code().unwrap_or(-1),
            _ => {
                if let Some(p) = child_pid {
                    kill_pgid(p, false);
                }
                let _ = child.kill().await;
                -1
            }
        };
        if let Ok(mut runs) = st2.agents.runs.lock() {
            if let Some(r) = runs.get_mut(&id) {
                if r.pid == child_pid {
                    r.exit = Some(code);
                    r.code_tx = None;
                }
            }
        }
        if code == 0 {
            crate::reveal_main_window(&st2.app);
        }
        let _ = st2.events.send(json!({ "type": "agent-sign-in", "id": id, "exit": code }));
    });
    json_response(StatusCode::OK, json!({ "started": true, "kind": "browser", "needsCode": initial_needs_code }))
}

#[derive(Deserialize)]
struct SignInCodeBody {
    code: String,
}

async fn submit_sign_in_code(st: &Shared, a: &'static Agent, req: Request<Body>) -> Response {
    let bytes = match axum::body::to_bytes(req.into_body(), 16 * 1024).await {
        Ok(b) => b,
        Err(_) => return error(StatusCode::BAD_REQUEST, "invalid_body", "Could not read code."),
    };
    let body: SignInCodeBody = match serde_json::from_slice(&bytes) {
        Ok(b) => b,
        Err(_) => return error(StatusCode::BAD_REQUEST, "invalid_json", "Send {\"code\": \"...\"}."),
    };
    let Some(clean) = validate_oauth_login_code(&body.code) else {
        return error(StatusCode::BAD_REQUEST, "invalid_code", "Paste the single-line code shown on the sign-in page.");
    };
    let tx = {
        let Ok(mut runs) = st.agents.runs.lock() else {
            return error(StatusCode::INTERNAL_SERVER_ERROR, "lock_failed", "Could not access sign-in state.");
        };
        let Some(r) = runs.get_mut(a.id) else {
            return error(StatusCode::NOT_FOUND, "no_sign_in", "No sign-in is waiting for a code. Start Sign in again.");
        };
        if r.exit.is_some() || r.code_tx.is_none() {
            return error(StatusCode::CONFLICT, "not_waiting", "This sign-in is no longer waiting for a code.");
        }
        r.needs_code = true;
        r.code_submitted = true;
        r.code_error = None;
        r.code_tx.clone()
    };
    let Some(tx) = tx else {
        return error(StatusCode::CONFLICT, "stdin_closed", "The sign-in process closed before receiving the code.");
    };
    if tx.send(clean).is_err() {
        return error(StatusCode::CONFLICT, "stdin_closed", "The sign-in process exited. Start Sign in again.");
    }
    json_response(StatusCode::OK, json!({ "ok": true }))
}

pub async fn handle(st: &Shared, method: &Method, rest: &[&str], req: Request<Body>) -> Response {
    match (method.clone(), rest) {
        (Method::GET, []) => {
            if req.uri().query().is_some_and(|q| q.split('&').any(|p| p == "refresh=1" || p == "refresh=true")) {
                refresh_search_path();
            }
            let cfg = st.config_dir.clone();
            let all = futures_util::future::join_all(AGENTS.iter().map(|a| describe(&cfg, a))).await;
            json_response(StatusCode::OK, json!({ "agents": all, "chat": true }))
        }
        (Method::GET, [id, "last-run"]) => {
            let Some(_) = agent(id) else { return error(StatusCode::NOT_FOUND, "unknown_agent", "No such agent.") };
            let run_id = req
                .uri()
                .query()
                .and_then(|q| q.split('&').find_map(|p| p.strip_prefix("runId=")))
                .unwrap_or("");
            let meta = st
                .agents
                .last_runs
                .lock()
                .ok()
                .and_then(|m| m.get(run_id).cloned());
            match meta {
                Some(m) => json_response(StatusCode::OK, serde_json::to_value(m).unwrap_or(Value::Null)),
                None => error(StatusCode::NOT_FOUND, "no_last_run", "No recorded run for this id."),
            }
        }
        (Method::POST, [id, "sign-in", "code"]) => {
            let Some(a) = agent(id) else { return error(StatusCode::NOT_FOUND, "unknown_agent", "No such agent.") };
            submit_sign_in_code(st, a, req).await
        }
        (Method::GET, [id, "models"]) => {
            let Some(a) = agent(id) else { return error(StatusCode::NOT_FOUND, "unknown_agent", "No such agent.") };
            let refresh = req
                .uri()
                .query()
                .is_some_and(|q| q.split('&').any(|p| p == "refresh=1" || p == "refresh=true"));
            let models = list_agent_models(st, a, refresh).await;
            let default_model = models.first().map(|m| m.id.clone()).unwrap_or_default();
            json_response(
                StatusCode::OK,
                json!({
                    "agentId": a.id,
                    "defaultModel": default_model,
                    "models": models,
                }),
            )
        }
        // The person's click on a card a running agent waits for.
        (Method::POST, [_, "answer"]) => {
            #[derive(Deserialize)]
            struct Reply {
                ask: String,
                #[serde(flatten)]
                answer: super::agent_mcp::Answer,
            }
            let bytes = axum::body::to_bytes(req.into_body(), 64 * 1024).await.unwrap_or_default();
            match serde_json::from_slice::<Reply>(&bytes) {
                Ok(r) => {
                    if st.agent_mcp.answer(&r.ask, r.answer) {
                        json_response(StatusCode::OK, json!({ "ok": true }))
                    } else {
                        error(StatusCode::GONE, "not_waiting", "The agent is no longer waiting for this answer.")
                    }
                }
                Err(e) => error(StatusCode::BAD_REQUEST, "invalid_json", &e.to_string()),
            }
        }
        (Method::POST, [id, "chat"]) => {
            let Some(a) = agent(id) else { return error(StatusCode::NOT_FOUND, "unknown_agent", "No such agent.") };
            chat(st, a, req).await
        }
        (Method::POST, [id, "steer"]) => {
            let Some(_) = agent(id) else { return error(StatusCode::NOT_FOUND, "unknown_agent", "No such agent.") };
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct SteerBody {
                run_id: String,
                prompt: String,
            }
            let bytes = axum::body::to_bytes(req.into_body(), 64 * 1024).await.unwrap_or_default();
            let body: SteerBody = match serde_json::from_slice(&bytes) {
                Ok(b) => b,
                Err(e) => return error(StatusCode::BAD_REQUEST, "invalid_json", &e.to_string()),
            };
            let delivered = st.agents.steer_hub.steer(body.run_id.trim(), body.prompt.trim().to_string()).await;
            json_response(StatusCode::OK, json!({ "delivered": delivered }))
        }
        (m, [id, action]) => {
            let Some(a) = agent(id) else { return error(StatusCode::NOT_FOUND, "unknown_agent", "No such agent.") };
            match (m, *action) {
                (Method::POST, "install") => start_install_flow(st, a).await,
                (Method::GET, "install") => {
                    let inst = st.agents.installs.lock();
                    let r = inst.as_ref().ok().and_then(|m| m.get(a.id));
                    json_response(
                        StatusCode::OK,
                        match r {
                            Some(r) => json!({ "running": r.exit.is_none(), "exitCode": r.exit, "lastLine": r.lines.last() }),
                            None => json!({ "running": false }),
                        },
                    )
                }
                (Method::DELETE, "install") => {
                    if let Ok(mut inst) = st.agents.installs.lock() {
                        if let Some(r) = inst.remove(a.id) {
                            if let Some(ab) = r.abort {
                                ab.abort();
                            }
                            if r.exit.is_none() {
                                if let Some(pid) = r.pid {
                                    kill_pgid(pid, false);
                                }
                            }
                        }
                    }
                    json_response(StatusCode::OK, json!({ "ok": true }))
                }
                (Method::POST, "sign-in") => match a.sign_in {
                    SignIn::Browser(args) => start_oauth_flow(st, a, args, false, false).await,
                    SignIn::BrowserWithCode(args) => start_oauth_flow(st, a, args, false, true).await,
                    SignIn::Terminal(cmd) => match open_in_terminal(st, a.id, cmd) {
                        Ok(()) => json_response(StatusCode::OK, json!({ "started": true, "kind": "terminal", "command": cmd })),
                        Err(e) => error(StatusCode::INTERNAL_SERVER_ERROR, "open_failed", &format!("Could not open Terminal: {e}")),
                    },
                },
                (Method::GET, "sign-in") => {
                    let runs = st.agents.runs.lock();
                    let r = runs.as_ref().ok().and_then(|r| r.get(a.id));
                    json_response(
                        StatusCode::OK,
                        match r {
                            Some(r) => {
                                let last_line = if r.exit.is_some_and(|c| c != 0) {
                                    r.stderr_lines.last().or_else(|| r.lines.last())
                                } else {
                                    r.lines.last().or_else(|| r.stderr_lines.last())
                                };
                                json!({
                                    "running": r.exit.is_none(),
                                    "exitCode": r.exit,
                                    "url": r.url,
                                    "needsCode": r.needs_code,
                                    "codeSubmitted": r.code_submitted,
                                    "codeError": r.code_error,
                                    "lastLine": last_line,
                                })
                            }
                            None => json!({ "running": false }),
                        },
                    )
                }
                (Method::DELETE, "sign-in") => {
                    if let Ok(mut runs) = st.agents.runs.lock() {
                        if let Some(pid) = runs.remove(a.id).and_then(|r| if r.exit.is_none() { r.pid } else { None }) {
                            kill_pgid(pid, false);
                        }
                    }
                    json_response(StatusCode::OK, json!({ "ok": true }))
                }
                (Method::POST, "sign-out") => match a.sign_out {
                    Some(SignIn::Browser(args)) | Some(SignIn::BrowserWithCode(args)) => match find_agent_bin(&st.config_dir, a) {
                        Some(bin) => match run_for(&st.config_dir, a.id, &bin, args, Duration::from_secs(20)).await {
                            Some((true, _)) => json_response(StatusCode::OK, json!({ "ok": true })),
                            Some((false, t)) => error(StatusCode::BAD_GATEWAY, "sign_out_failed", &first_line(&t)),
                            None => error(StatusCode::GATEWAY_TIMEOUT, "sign_out_failed", "The agent did not answer."),
                        },
                        None => error(StatusCode::NOT_FOUND, "not_installed", &format!("{} is not installed on this computer.", a.name)),
                    },
                    Some(SignIn::Terminal(cmd)) => match open_in_terminal(st, a.id, cmd) {
                        Ok(()) => json_response(StatusCode::OK, json!({ "ok": true, "kind": "terminal", "command": cmd })),
                        Err(e) => error(StatusCode::INTERNAL_SERVER_ERROR, "open_failed", &e),
                    },
                    None => error(StatusCode::BAD_REQUEST, "no_sign_out", &format!("Sign out of {} from {} itself.", a.name, a.name)),
                },
                _ => error(StatusCode::NOT_FOUND, "not_found", "Unknown agent route"),
            }
        }
        _ => error(StatusCode::NOT_FOUND, "not_found", "Unknown agent route"),
    }
}

// Model & thinking-level discovery for local AI accounts ------------------------------------------

const THINKING_ORDER: &[&str] = &["minimal", "low", "medium", "high", "xhigh", "max"];

fn sort_thinking_levels(levels: Vec<String>) -> Vec<String> {
    let mut out: Vec<String> = vec![];
    for canon in THINKING_ORDER {
        if levels.iter().any(|l| l.eq_ignore_ascii_case(canon)) {
            out.push((*canon).to_string());
        }
    }
    for l in levels {
        let low = l.trim().to_ascii_lowercase();
        if !low.is_empty() && THINKING_ORDER.contains(&low.as_str()) && !out.contains(&low) {
            out.push(low);
        }
    }
    out
}

fn pick_default_thinking(levels: &[String]) -> Option<String> {
    for pref in ["medium", "high", "low"] {
        if levels.iter().any(|l| l == pref) {
            return Some(pref.to_string());
        }
    }
    levels.first().cloned()
}

fn title_case_group(raw: &str) -> String {
    match raw.to_ascii_lowercase().as_str() {
        "opencode" => "OpenCode".into(),
        "opencode-go" => "OpenCode Go".into(),
        "anthropic" => "Anthropic".into(),
        "openai" => "OpenAI".into(),
        "google" | "gemini" => "Google".into(),
        "deepseek" => "DeepSeek".into(),
        "openrouter" => "OpenRouter".into(),
        "moonshotai" => "Moonshot AI".into(),
        "moonshotai-cn" => "Moonshot AI (CN)".into(),
        "xai" => "xAI".into(),
        "github-copilot" | "copilot" => "GitHub Copilot".into(),
        other if !other.is_empty() => {
            let mut ch = other.chars();
            match ch.next() {
                Some(first) => first.to_uppercase().collect::<String>() + ch.as_str(),
                None => String::new(),
            }
        }
        _ => String::new(),
    }
}

/// Strips `//` and `/* ... */` comments outside JSON string literals so `.jsonc` files parse cleanly.
fn strip_jsonc_comments(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let chars: Vec<char> = input.chars().collect();
    let mut i = 0;
    let mut in_str = false;
    let mut esc = false;
    while i < chars.len() {
        let c = chars[i];
        if in_str {
            out.push(c);
            if esc {
                esc = false;
            } else if c == '\\' {
                esc = true;
            } else if c == '"' {
                in_str = false;
            }
            i += 1;
            continue;
        }
        if c == '"' {
            in_str = true;
            out.push(c);
            i += 1;
            continue;
        }
        if c == '/' && i + 1 < chars.len() && chars[i + 1] == '/' {
            i += 2;
            while i < chars.len() && chars[i] != '\n' {
                i += 1;
            }
            continue;
        }
        if c == '/' && i + 1 < chars.len() && chars[i + 1] == '*' {
            i += 2;
            while i + 1 < chars.len() && !(chars[i] == '*' && chars[i + 1] == '/') {
                i += 1;
            }
            i = (i + 2).min(chars.len());
            continue;
        }
        out.push(c);
        i += 1;
    }
    out
}

fn opencode_config_candidate_dirs(
    home_dir: &Path,
    local_app_data: Option<&Path>,
    app_data: Option<&Path>,
) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if cfg!(windows) {
        if let Some(roaming) = app_data {
            dirs.push(roaming.join("opencode"));
        }
        if let Some(local) = local_app_data {
            dirs.push(local.join("opencode"));
        }
    }
    dirs.push(home_dir.join(".config").join("opencode"));
    if !cfg!(windows) {
        if let Some(roaming) = app_data {
            dirs.push(roaming.join("opencode"));
        }
        if let Some(local) = local_app_data {
            dirs.push(local.join("opencode"));
        }
    }
    dirs
}

fn opencode_configured_default_model_from(dirs: &[PathBuf]) -> Option<String> {
    for dir in dirs {
        for name in ["opencode.json", "opencode.jsonc"] {
            let p = dir.join(name);
            if let Ok(raw) = std::fs::read_to_string(p) {
                let cleaned = if name.ends_with(".jsonc") { strip_jsonc_comments(&raw) } else { raw };
                if let Ok(v) = serde_json::from_str::<Value>(&cleaned) {
                    if let Some(m) = v.get("model").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
                        return Some(m.to_string());
                    }
                }
            }
        }
    }
    None
}

fn opencode_configured_default_model() -> Option<String> {
    let local = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
    let roaming = std::env::var_os("APPDATA").map(PathBuf::from);
    let dirs = opencode_config_candidate_dirs(&home(), local.as_deref(), roaming.as_deref());
    opencode_configured_default_model_from(&dirs)
}

fn opencode_provider_rank(provider: &str) -> u8 {
    match provider {
        "opencode" => 0,
        "opencode-go" => 1,
        "anthropic" => 2,
        "openai" => 3,
        "google" | "gemini" => 4,
        "deepseek" => 5,
        "xai" => 6,
        "moonshotai" => 7,
        "github-copilot" => 8,
        "openrouter" => 90,
        "moonshotai-cn" => 95,
        _ => 50,
    }
}

fn is_noisy_model_id(id: &str) -> bool {
    let low = id.to_ascii_lowercase();
    let tail = low.rsplit('/').next().unwrap_or(&low);
    // Drop non-coding utility models, dated snapshots, experimental/free duplicates, and nano/guard variants.
    const SKIP_PARTS: &[&str] = &[
        "embed", "rerank", "moderation", "guard", "whisper", "tts", "audio", "speech",
        "realtime", "image", "dall-e", "flux", "sora", "veo", "lyria",
        "-exp", "-alpha", "-beta", "-preview", "-free", ":free", "-contributor",
        "2024-", "2025-", "20240", "20250",
    ];
    SKIP_PARTS.iter().any(|p| tail.contains(p))
}

fn is_flagship_openrouter(id: &str) -> bool {
    let rest = id.strip_prefix("openrouter/").unwrap_or(id).to_ascii_lowercase();
    // OpenRouter `~vendor/*-latest` aliases are clean, curated flagship pointers.
    if rest.starts_with('~') && rest.ends_with("-latest") {
        return !rest.contains("unbiased/") && !rest.contains("mini-latest");
    }
    const PREFIXES: &[&str] = &[
        "anthropic/claude-sonnet-5", "anthropic/claude-opus-5", "anthropic/claude-sonnet-4.6", "anthropic/claude-opus-4.6",
        "openai/gpt-6", "openai/gpt-5.5", "openai/gpt-5.4",
        "google/gemini-4", "google/gemini-3.5", "google/gemini-3.1-pro",
        "deepseek/deepseek-v4", "deepseek/deepseek-r1",
        "x-ai/grok-4", "moonshotai/kimi-k3", "z-ai/glm-5",
    ];
    PREFIXES.iter().any(|p| rest.starts_with(p)) && !is_noisy_model_id(&rest)
}

fn is_older_opencode_family(tail: &str) -> bool {
    // Trim older minor releases when OpenCode exposes 80+ historical snapshots.
    const LEGACY: &[&str] = &[
        "claude-opus-4-5", "claude-opus-4-6", "claude-opus-4-7", "claude-opus-4-8",
        "claude-sonnet-4", "claude-sonnet-4-5", "claude-haiku-4-5",
        "claude-fable-5-0", "gpt-5-nano", "gpt-5.1", "gpt-5.2", "gpt-5.3", "gpt-5.4-nano",
        "gemini-2.5", "gemini-3.5-flash-lite", "gemini-3.6", "gemini-3.7",
        "glm-5.0", "glm-5.1", "glm-5.2", "big-pickle",
    ];
    LEGACY.iter().any(|p| tail == *p || tail.starts_with(&format!("{p}-")))
}

/// Curates OpenCode's raw model catalog (often 500+ entries when OpenRouter is connected) down to
/// a crisp, high-signal set of coding-capable models ordered by direct provider first.
fn curate_opencode_models(models: Vec<AgentModel>, pinned: Option<&str>) -> Vec<AgentModel> {
    if models.len() <= 35 {
        return models;
    }
    let mut kept: Vec<AgentModel> = vec![];
    let mut counts: HashMap<String, usize> = HashMap::new();

    // Always keep the user's configured default model first if present.
    if let Some(pin) = pinned {
        if let Some(m) = models.iter().find(|m| m.id == pin) {
            kept.push(m.clone());
        }
    }

    let mut sorted = models;
    sorted.sort_by(|a, b| {
        let pa = a.id.split('/').next().unwrap_or("");
        let pb = b.id.split('/').next().unwrap_or("");
        opencode_provider_rank(pa)
            .cmp(&opencode_provider_rank(pb))
            .then_with(|| b.thinking_levels.len().cmp(&a.thinking_levels.len()))
            .then_with(|| a.name.cmp(&b.name))
    });

    for m in sorted {
        if kept.iter().any(|k| k.id == m.id) {
            continue;
        }
        let prov = m.id.split('/').next().unwrap_or("").to_string();
        let tail = m.id.split_once('/').map(|(_, t)| t).unwrap_or(&m.id).to_ascii_lowercase();

        // Skip duplicate regional mirror (`moonshotai-cn`) if `moonshotai` is already connected.
        if prov == "moonshotai-cn" && counts.contains_key("moonshotai") {
            continue;
        }

        if prov == "openrouter" {
            if !is_flagship_openrouter(&m.id) {
                continue;
            }
            let c = counts.entry(prov).or_insert(0);
            if *c >= 14 {
                continue;
            }
            *c += 1;
            kept.push(m);
            continue;
        }

        if is_noisy_model_id(&m.id) {
            continue;
        }
        if prov == "opencode" && is_older_opencode_family(&tail) {
            continue;
        }
        let cap = match prov.as_str() {
            "opencode" => 24,
            "opencode-go" => 12,
            _ => 10,
        };
        let c = counts.entry(prov).or_insert(0);
        if *c >= cap {
            continue;
        }
        *c += 1;
        kept.push(m);
    }
    kept
}

/// Parses `opencode models --verbose` output: alternating `provider/model` header lines and
/// indented JSON blocks describing each model's name, capabilities, context limit, and variants.
fn parse_opencode_verbose_models(raw: &str) -> Vec<AgentModel> {
    let mut out = Vec::new();
    let lines: Vec<&str> = raw.lines().collect();
    let mut i = 0;
    while i < lines.len() {
        let header = strip_ansi_line(lines[i]).trim().to_string();
        if header.is_empty() || header.starts_with('{') || header.starts_with('}') || !header.contains('/') || header.contains(' ') {
            i += 1;
            continue;
        }
        let mut j = i + 1;
        while j < lines.len() && lines[j].trim().is_empty() {
            j += 1;
        }
        if j < lines.len() && lines[j].trim_start().starts_with('{') {
            let mut depth: i32 = 0;
            let mut in_str = false;
            let mut esc = false;
            let mut buf = String::new();
            let mut k = j;
            while k < lines.len() {
                let line = lines[k];
                buf.push_str(line);
                buf.push('\n');
                for ch in line.chars() {
                    if in_str {
                        if esc {
                            esc = false;
                        } else if ch == '\\' {
                            esc = true;
                        } else if ch == '"' {
                            in_str = false;
                        }
                    } else {
                        match ch {
                            '"' => in_str = true,
                            '{' => depth += 1,
                            '}' => depth -= 1,
                            _ => {}
                        }
                    }
                }
                k += 1;
                if depth <= 0 {
                    break;
                }
            }
            if let Ok(v) = serde_json::from_str::<Value>(&buf) {
                let status = v.get("status").and_then(Value::as_str).unwrap_or("active");
                let toolcall_ok = v
                    .get("capabilities")
                    .and_then(|c| c.get("toolcall"))
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                if !status.eq_ignore_ascii_case("deprecated") && toolcall_ok {
                    let name = v
                        .get("name")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                        .unwrap_or_else(|| header.split_once('/').map(|(_, m)| m).unwrap_or(&header).to_string());
                    let provider_id = v
                        .get("providerID")
                        .and_then(Value::as_str)
                        .or_else(|| header.split_once('/').map(|(p, _)| p))
                        .unwrap_or("");
                    let group = (!provider_id.is_empty()).then(|| title_case_group(provider_id));
                    let mut raw_levels: Vec<String> = v
                        .get("variants")
                        .and_then(Value::as_object)
                        .map(|obj| obj.keys().cloned().collect())
                        .unwrap_or_default();
                    let reasoning = v
                        .get("capabilities")
                        .and_then(|c| c.get("reasoning"))
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    let mut thinking_levels = sort_thinking_levels(raw_levels.drain(..).collect());
                    if thinking_levels.is_empty() && reasoning {
                        thinking_levels = vec!["low".into(), "medium".into(), "high".into()];
                    }
                    let default_thinking_level = pick_default_thinking(&thinking_levels);
                    let context_window = v.get("limit").and_then(|l| l.get("context")).and_then(Value::as_u64);
                    out.push(AgentModel {
                        id: header,
                        name,
                        group,
                        thinking_levels,
                        default_thinking_level,
                        context_window,
                    });
                }
            }
            i = k;
        } else {
            // Plain line fallback (non-verbose `opencode models`)
            let (prov, short) = header.split_once('/').unwrap_or(("", &header));
            out.push(AgentModel {
                id: header.clone(),
                name: short.to_string(),
                group: (!prov.is_empty()).then(|| title_case_group(prov)),
                thinking_levels: vec![],
                default_thinking_level: None,
                context_window: None,
            });
            i += 1;
        }
    }
    out
}

fn parse_codex_models_cache(raw: &str) -> Vec<AgentModel> {
    let Ok(v) = serde_json::from_str::<Value>(raw) else { return vec![] };
    let Some(arr) = v.get("models").and_then(Value::as_array).or_else(|| v.as_array()) else {
        return vec![];
    };
    let mut out = Vec::new();
    for item in arr {
        let Some(id) = item
            .get("slug")
            .or_else(|| item.get("id"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        if item.get("visibility").and_then(Value::as_str) == Some("hide") {
            continue;
        }
        let name = item
            .get("display_name")
            .or_else(|| item.get("name"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(id)
            .to_string();
        let raw_levels: Vec<String> = item
            .get("supported_reasoning_levels")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|x| {
                        x.as_str()
                            .or_else(|| x.get("effort").and_then(Value::as_str))
                            .map(str::to_string)
                    })
                    .collect()
            })
            .unwrap_or_default();
        let thinking_levels = sort_thinking_levels(raw_levels);
        let default_thinking_level = item
            .get("default_reasoning_level")
            .and_then(Value::as_str)
            .map(|s| s.to_ascii_lowercase())
            .filter(|s| thinking_levels.contains(s))
            .or_else(|| pick_default_thinking(&thinking_levels));
        let context_window = item.get("context_window").and_then(Value::as_u64);
        out.push(AgentModel {
            id: id.to_string(),
            name,
            group: Some("OpenAI".into()),
            thinking_levels,
            default_thinking_level,
            context_window,
        });
    }
    out
}

fn curated_models_for_agent(agent_id: &str) -> Vec<AgentModel> {
    let mk = |id: &str, name: &str, group: &str, levels: &[&str], def: Option<&str>| AgentModel {
        id: id.into(),
        name: name.into(),
        group: Some(group.into()),
        thinking_levels: levels.iter().map(|s| (*s).into()).collect(),
        default_thinking_level: def.map(str::to_string),
        context_window: None,
    };
    match agent_id {
        "claude" => vec![
            mk("default", "Default (chosen by Claude Code)", "Claude Code", &["low", "medium", "high", "xhigh", "max"], Some("medium")),
            mk("claude-sonnet-5-6", "Claude Sonnet 5.6", "Anthropic", &["low", "medium", "high", "xhigh", "max"], Some("medium")),
            mk("claude-opus-5-6", "Claude Opus 5.6", "Anthropic", &["low", "medium", "high", "xhigh", "max"], Some("high")),
            mk("claude-sonnet-5-5", "Claude Sonnet 5.5", "Anthropic", &["low", "medium", "high", "max"], Some("medium")),
            mk("claude-opus-5-5", "Claude Opus 5.5", "Anthropic", &["low", "medium", "high", "max"], Some("high")),
            mk("claude-haiku-5-5", "Claude Haiku 5.5", "Anthropic", &[], None),
            mk("claude-sonnet-4-6", "Claude Sonnet 4.6", "Anthropic", &["low", "medium", "high", "max"], Some("medium")),
            mk("claude-opus-4-6", "Claude Opus 4.6", "Anthropic", &["low", "medium", "high", "max"], Some("high")),
        ],
        "codex" => vec![
            mk("default", "Default (chosen by Codex)", "Codex", &["low", "medium", "high", "xhigh"], Some("high")),
            mk("gpt-6.3-astra", "GPT-6.3 Astra", "OpenAI", &["low", "medium", "high", "xhigh"], Some("high")),
            mk("gpt-5.4", "GPT-5.4", "OpenAI", &["low", "medium", "high", "xhigh"], Some("high")),
            mk("gpt-5.3-codex", "GPT-5.3 Codex", "OpenAI", &["low", "medium", "high", "xhigh"], Some("high")),
            mk("gpt-5.2-codex", "GPT-5.2 Codex", "OpenAI", &["low", "medium", "high", "xhigh"], Some("high")),
            mk("gpt-5.1-codex", "GPT-5.1 Codex", "OpenAI", &["low", "medium", "high"], Some("medium")),
        ],
        "antigravity" => vec![
            mk("default", "Default (chosen by Antigravity)", "Antigravity", &["low", "medium", "high", "xhigh"], Some("high")),
            mk("gemini-4-neon-high", "Gemini 4 Neon", "Google", &["low", "medium", "high", "xhigh"], Some("high")),
            mk("gemini-3.5-pro", "Gemini 3.5 Pro", "Google", &["low", "medium", "high", "xhigh"], Some("medium")),
            mk("gemini-3.5-flash", "Gemini 3.5 Flash", "Google", &["low", "medium", "high"], Some("medium")),
            mk("claude-sonnet-5-6", "Claude Sonnet 5.6", "Anthropic", &["low", "medium", "high", "xhigh", "max"], Some("medium")),
            mk("claude-opus-5-6", "Claude Opus 5.6", "Anthropic", &["low", "medium", "high", "xhigh", "max"], Some("high")),
        ],
        _ => vec![],
    }
}

fn split_antigravity_effort_suffix(id: &str) -> Option<(&str, &'static str)> {
    for suffix in ["xhigh", "medium", "high", "low", "max"] {
        if let Some(base) = id.strip_suffix(&format!("-{suffix}")) {
            if !base.is_empty() {
                return Some((base, suffix));
            }
        }
    }
    None
}

fn strip_antigravity_effort_paren(display: &str) -> String {
    let trimmed = display.trim();
    for label in ["(Low)", "(Medium)", "(High)", "(XHigh)", "(Max)"] {
        if let Some(base) = trimmed.strip_suffix(label) {
            let b = base.trim();
            if !b.is_empty() {
                return b.to_string();
            }
        }
    }
    trimmed.to_string()
}

pub fn resolve_antigravity_model_for_effort(model: &str, level: Option<&str>) -> String {
    let Some(lvl) = level else { return model.to_string() };
    let eff = if lvl == "minimal" { "low" } else { lvl };
    if let Some((base, _)) = split_antigravity_effort_suffix(model) {
        format!("{base}-{eff}")
    } else {
        model.to_string()
    }
}

fn parse_antigravity_models_output(raw: &str) -> Vec<AgentModel> {
    let clean = strip_ansi_line(raw);
    let mut out: Vec<AgentModel> = Vec::new();
    let mut family_idx: HashMap<String, usize> = HashMap::new();
    let mut seen_ids = HashSet::new();

    for raw_line in clean.lines() {
        // Spinner output uses `\r` before printing the first real row; keep only the final segment.
        let line = raw_line.rsplit('\r').next().unwrap_or(raw_line);
        let trimmed = line.trim();
        if trimmed.is_empty()
            || trimmed.starts_with("Available")
            || trimmed.starts_with("Model")
            || trimmed.starts_with("Fetching")
            || trimmed.starts_with("---")
            || trimmed.starts_with("===")
        {
            continue;
        }
        let stripped = trimmed.trim_start_matches(['*', '-', '•', ' ']);
        let mut parts = stripped.split_whitespace();
        let Some(id_raw) = parts.next() else { continue };
        let id = id_raw.trim_matches(|c: char| !c.is_ascii_alphanumeric() && !matches!(c, '-' | '.' | '_' | '/' | ':'));
        if id.len() < 4 || !id.contains('-') || !seen_ids.insert(id.to_string()) {
            continue;
        }
        let rest: String = parts.collect::<Vec<_>>().join(" ");
        let display = rest
            .trim()
            .trim_start_matches(|c: char| matches!(c, '-' | ':' | '–' | '—' | ' '))
            .trim();
        let group = if id.starts_with("claude") {
            "Anthropic"
        } else if id.starts_with("gpt") || id.starts_with("o1") || id.starts_with("o3") || id.starts_with("o4") {
            "OpenAI"
        } else {
            "Google"
        };

        // Collapse effort variants (`gemini-4-neon-high/xhigh/medium/low`) into one model row
        // whose Thinking column lets the user choose the exact effort level.
        if let Some((base_id, level)) = split_antigravity_effort_suffix(id) {
            let name = if display.is_empty() {
                base_id
                    .split('-')
                    .map(|w| {
                        let mut c = w.chars();
                        match c.next() {
                            Some(first) => format!("{}{}", first.to_ascii_uppercase(), c.as_str()),
                            None => String::new(),
                        }
                    })
                    .collect::<Vec<_>>()
                    .join(" ")
            } else {
                strip_antigravity_effort_paren(display)
            };
            if let Some(&idx) = family_idx.get(base_id) {
                let entry = &mut out[idx];
                if !entry.thinking_levels.iter().any(|l| l == level) {
                    entry.thinking_levels.push(level.to_string());
                    entry.thinking_levels = sort_thinking_levels(std::mem::take(&mut entry.thinking_levels));
                }
                // Prefer `-high` as the canonical default variant when available, else `-medium`.
                if level == "high" || (level == "medium" && entry.default_thinking_level.as_deref() != Some("high")) {
                    entry.id = id.to_string();
                    entry.default_thinking_level = Some(level.to_string());
                }
            } else {
                let idx = out.len();
                family_idx.insert(base_id.to_string(), idx);
                out.push(AgentModel {
                    id: id.to_string(),
                    name,
                    group: Some(group.into()),
                    thinking_levels: vec![level.to_string()],
                    default_thinking_level: Some(level.to_string()),
                    context_window: None,
                });
            }
            continue;
        }

        // Standalone model without effort variants (e.g. `Orchestrator (Neon)`): keep full display name.
        let name = if display.is_empty() {
            id.to_string()
        } else {
            display.to_string()
        };
        out.push(AgentModel {
            id: id.to_string(),
            name,
            group: Some(group.into()),
            thinking_levels: vec![],
            default_thinking_level: None,
            context_window: None,
        });
    }
    out
}

async fn discover_agent_models(config_dir: &Path, a: &'static Agent) -> Vec<AgentModel> {
    match a.id {
        "opencode" => {
            let pinned = opencode_configured_default_model();
            if let Some(bin) = find_agent_bin(config_dir, a) {
                if let Some((true, out)) = run_for(config_dir, a.id, &bin, &["models", "--verbose"], Duration::from_secs(12)).await {
                    let parsed = parse_opencode_verbose_models(&out);
                    if !parsed.is_empty() {
                        return curate_opencode_models(parsed, pinned.as_deref());
                    }
                }
                if let Some((true, out)) = run_for(config_dir, a.id, &bin, &["models"], Duration::from_secs(8)).await {
                    let parsed = parse_opencode_verbose_models(&out);
                    if !parsed.is_empty() {
                        return curate_opencode_models(parsed, pinned.as_deref());
                    }
                }
            }
            vec![]
        }
        "codex" => {
            let cache_path = home().join(".codex/models_cache.json");
            if let Ok(raw) = std::fs::read_to_string(&cache_path) {
                let parsed = parse_codex_models_cache(&raw);
                if !parsed.is_empty() {
                    return parsed;
                }
            }
            curated_models_for_agent("codex")
        }
        "antigravity" => {
            if let Some(bin) = find_agent_bin(config_dir, a) {
                if let Some((true, out)) = run_for(config_dir, a.id, &bin, &["models"], Duration::from_secs(12)).await {
                    let parsed = parse_antigravity_models_output(&out);
                    if !parsed.is_empty() {
                        return parsed;
                    }
                }
            }
            curated_models_for_agent("antigravity")
        }
        other => curated_models_for_agent(other),
    }
}

async fn list_agent_models(st: &Shared, a: &'static Agent, refresh: bool) -> Vec<AgentModel> {
    if !refresh {
        if let Ok(cache) = st.agents.models.lock() {
            if let Some((at, list)) = cache.get(a.id) {
                if at.elapsed() < MODELS_CACHE_TTL {
                    return list.clone();
                }
            }
        }
    }
    let models = discover_agent_models(&st.config_dir, a).await;
    // Never cache empty failed results for 60s.
    if !models.is_empty() {
        if let Ok(mut cache) = st.agents.models.lock() {
            cache.insert(a.id.to_string(), (std::time::Instant::now(), models.clone()));
        }
    }
    models
}

fn sanitize_model_arg(raw: Option<&str>) -> Option<String> {
    let s = raw?.trim();
    if s.is_empty() || s.eq_ignore_ascii_case("default") || s.len() > 120 || s.starts_with('-') {
        return None;
    }
    if s.chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '/' | ':' | '@' | '~' | '[' | ']'))
    {
        Some(s.to_string())
    } else {
        None
    }
}

fn sanitize_thinking_level(raw: Option<&str>) -> Option<String> {
    let s = raw?.trim().to_ascii_lowercase();
    THINKING_ORDER.contains(&s.as_str()).then_some(s)
}

// Chatting through local AI accounts --------------------------------------------------------------

#[derive(Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase")]
struct SkillFile {
    #[serde(default)]
    id: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    summary: String,
    #[serde(default)]
    body: String,
}

#[derive(Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase")]
struct ChatAttachment {
    #[serde(default)]
    filename: String,
    #[serde(default)]
    media_type: String,
    #[serde(default)]
    data_base64: String,
}

#[derive(Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase")]
struct ChatFileAttachment {
    #[serde(default)]
    filename: String,
    #[serde(default)]
    local_path: Option<String>,
    #[serde(default)]
    text_content: Option<String>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ChatBody {
    #[serde(default)]
    run_id: Option<String>,
    /// The chat this turn is part of: its snapshots are noted as that chat's.
    #[serde(default)]
    chat_id: Option<String>,
    #[serde(default)]
    site: Option<String>,
    #[serde(default)]
    system: String,
    #[serde(default)]
    prompt: String,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    thinking_level: Option<String>,
    #[serde(default)]
    skills: Vec<SkillFile>,
    #[serde(default)]
    attachments: Vec<ChatAttachment>,
    #[serde(default)]
    file_attachments: Vec<ChatFileAttachment>,
    /// "auto" runs schema changes at once; anything else asks first, as in Settings.
    #[serde(default)]
    schema_tier: String,
    /// "ask" (default) or "full" (auto-approves routine workspace edits and non-secret local file reads).
    #[serde(default)]
    permission_mode: String,
    /// Native provider session/thread ID to resume cleanly across turns.
    #[serde(default)]
    resume_session_id: Option<String>,
    /// Files and folders outside the site the person allowed this chat to read.
    #[serde(default)]
    extra_dirs: Vec<String>,
}

fn sanitize_skill_id(raw: &str) -> Option<String> {
    let trimmed = raw.trim().to_ascii_lowercase();
    if trimmed.is_empty() || trimmed.len() > 64 {
        return None;
    }
    if trimmed.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-') && !trimmed.starts_with('-') && !trimmed.ends_with('-') {
        Some(trimmed)
    } else {
        None
    }
}

/// Materializes Studio's active skill playbooks into `<workspace>/.overtcms/skills/` (ignored by
/// Astro builds and workspace sync) so local CLI agents can read any full skill directly from disk.
fn materialize_workspace_skills(workspace: &Path, skills: &[SkillFile]) -> usize {
    if skills.is_empty() || !workspace.is_dir() {
        return 0;
    }
    let dir = workspace.join(".overtcms").join("skills");
    if std::fs::create_dir_all(&dir).is_err() {
        return 0;
    }
    let mut index_lines = vec![
        "# OvertCMS Studio Skills".to_string(),
        String::new(),
        "Read the relevant playbook file in this folder before designing, structuring content models, wiring forms, optimizing Core Web Vitals, adding motion, or configuring SEO/AEO Visibility.".to_string(),
        String::new(),
    ];
    let mut written = 0usize;
    let mut keep: HashSet<String> = HashSet::new();
    keep.insert("INDEX.md".into());
    for s in skills.iter().take(48) {
        let Some(id) = sanitize_skill_id(&s.id) else { continue };
        let body = s.body.trim();
        if body.is_empty() || body.len() > 32 * 1024 {
            continue;
        }
        let filename = format!("{id}.md");
        keep.insert(filename.clone());
        let title = if s.title.trim().is_empty() { id.as_str() } else { s.title.trim() };
        let summary = s.summary.trim();
        index_lines.push(if summary.is_empty() {
            format!("- `.overtcms/skills/{filename}` — **{title}**")
        } else {
            format!("- `.overtcms/skills/{filename}` — **{title}**. {summary}")
        });
        let content = format!("# {title}\n\n{body}\n");
        let path = dir.join(&filename);
        let unchanged = std::fs::read_to_string(&path).ok().is_some_and(|cur| cur == content);
        if !unchanged && std::fs::write(&path, content).is_ok() {
            written += 1;
        }
    }
    let index_content = format!("{}\n", index_lines.join("\n"));
    let index_path = dir.join("INDEX.md");
    if std::fs::read_to_string(&index_path).ok().as_deref() != Some(index_content.as_str()) {
        let _ = std::fs::write(&index_path, index_content);
    }
    // Prune stale skill files that are no longer enabled.
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.ends_with(".md") && !keep.contains(&name) {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
    written
}

struct TempFileGuard(Option<PathBuf>);
impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if let Some(p) = self.0.take() {
            let _ = crate::process_guard::remove_file_retry(&p);
        }
    }
}

fn write_ephemeral_json_file_at(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts.open(path)?;
    f.write_all(bytes)
}

fn write_ephemeral_json_file(prefix: &str, cfg: &Value) -> Option<TempFileGuard> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let bytes = serde_json::to_vec(cfg).ok()?;
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    for _ in 0..8 {
        let seq = SEQ.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!("{prefix}-{}-{stamp}-{seq}.json", std::process::id()));
        match write_ephemeral_json_file_at(&path, &bytes) {
            Ok(()) => return Some(TempFileGuard(Some(path))),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(_) => return None,
        }
    }
    None
}

struct McpEndpoints<'a> {
    core_url: Option<&'a str>,
    core_key: Option<&'a str>,
    site_slug: &'a str,
    studio_url: &'a str,
    studio_token: &'a str,
}

fn write_ephemeral_claude_mcp_config(ep: &McpEndpoints<'_>) -> Option<TempFileGuard> {
    let mut servers = serde_json::Map::new();
    if let (Some(mcp_url), Some(api_key)) = (ep.core_url, ep.core_key) {
        servers.insert(
            "overtcms".into(),
            json!({
                "type": "http",
                "url": mcp_url,
                "headers": {
                    "Authorization": format!("Bearer {api_key}"),
                    "X-OvertCMS-Site": ep.site_slug,
                }
            }),
        );
    }
    servers.insert(
        "studio".into(),
        json!({
            "type": "http",
            "url": ep.studio_url,
            "headers": {
                "Authorization": format!("Bearer {}", ep.studio_token),
            }
        }),
    );
    write_ephemeral_json_file("overtcms-claude-mcp", &json!({ "mcpServers": servers }))
}

/// What OpenCode asks about in Ask mode; left to itself it runs commands and opens addresses unasked.
const OPENCODE_ASKS: [&str; 4] = ["bash", "webfetch", "websearch", "external_directory"];

/// The files that decide what runs when the site is shown or built, which Studio's own tools never
/// write. In Ask mode OpenCode asks before it changes one, and Claude Code, which has no way to ask
/// here, does not.
const SETUP_FILES: [&str; 7] = ["astro.config.*", "package.json", ".npmrc", "postcss.config.*", "tailwind.config.*", "vite.config.*", "node_modules/**"];

/// The rules of a new OpenCode session. They come after the person's own settings, so they decide.
fn opencode_session_rules(full_access: bool) -> Value {
    let rule = |permission: &str, action: &str| json!({ "permission": permission, "pattern": "*", "action": action });
    let mut rules = vec![rule("plan_enter", "deny"), rule("plan_exit", "deny")];
    if !full_access {
        rules.extend(OPENCODE_ASKS.iter().map(|p| rule(p, "ask")));
        rules.extend(SETUP_FILES.iter().map(|f| json!({ "permission": "edit", "pattern": format!("*{f}"), "action": "ask" })));
    }
    Value::Array(rules)
}

/// Claude Code's own file tools may read what the person allowed outside the site, and only read it:
/// `--add-dir` would open it to edits too. A path the rule syntax cannot hold is left to Studio's tool.
fn claude_read_rules(approved: &[PathBuf]) -> Vec<String> {
    approved
        .iter()
        .take(12)
        .filter_map(|p| {
            let raw = p.to_str()?;
            if raw.starts_with(r"\\") {
                return None;
            }
            let normalized = raw.replace('\\', "/");
            if normalized.starts_with("//") {
                return None;
            }
            let bytes = normalized.as_bytes();
            let is_abs = normalized.starts_with('/')
                || (bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'/');
            if !is_abs || normalized.contains(['(', ')', ',', '*', '?', '[', ']', '{', '}', '!']) {
                return None;
            }
            let clean = if normalized == "/" { "/" } else { normalized.trim_end_matches('/') };
            Some(if p.is_dir() {
                if clean == "/" { "Read(/**)".to_string() } else { format!("Read({clean}/**)") }
            } else {
                format!("Read({clean})")
            })
        })
        .collect()
}

fn claude_permission_args(full_access: bool) -> Vec<String> {
    if full_access {
        vec!["--dangerously-skip-permissions".to_string()]
    } else {
        let mut args = vec![
            "--permission-mode".to_string(),
            "acceptEdits".to_string(),
            "--disallowedTools".to_string(),
        ];
        for f in SETUP_FILES {
            args.push(format!("Edit({f})"));
            args.push(format!("Write({f})"));
        }
        args
    }
}

fn gemini_cli_args(full_access: bool, model: Option<&str>) -> Vec<String> {
    let mut args = vec![
        "-p".to_string(),
        String::new(),
        "--output-format".to_string(),
        "stream-json".to_string(),
    ];
    if full_access {
        args.push("--yolo".to_string());
    }
    if let Some(m) = model {
        args.push("-m".to_string());
        args.push(m.to_string());
    }
    args
}

fn build_opencode_mcp_config_json(ep: &McpEndpoints<'_>, full_access: bool) -> Option<String> {
    build_opencode_mcp_config_json_merged(ep, full_access, std::env::var("OPENCODE_CONFIG_CONTENT").ok().as_deref())
}

/// Merges Studio's `overtcms` and `studio` MCP servers into any existing `OPENCODE_CONFIG_CONTENT`
/// without discarding the user's other OpenCode settings or MCP servers.
fn build_opencode_mcp_config_json_merged(ep: &McpEndpoints<'_>, full_access: bool, existing: Option<&str>) -> Option<String> {
    let mut root = existing
        .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    let obj = root.as_object_mut()?;
    if !full_access {
        // Here too, for the sessions a subagent opens, a resumed one and the plain `opencode run`.
        let mut rules = match obj.remove("permission") {
            Some(Value::Object(m)) => m,
            Some(Value::String(all)) => serde_json::Map::from_iter([("*".to_string(), json!(all))]),
            _ => serde_json::Map::new(),
        };
        for p in OPENCODE_ASKS {
            // Last, where a rule counts most; what the person's settings deny stays denied.
            if rules.remove(p).as_ref() != Some(&json!("deny")) {
                rules.insert(p.into(), json!("ask"));
            } else {
                rules.insert(p.into(), json!("deny"));
            }
        }
        if ![Some(&json!("ask")), Some(&json!("deny"))].contains(&rules.get("edit")) {
            let mut edit = match rules.remove("edit") {
                Some(Value::Object(m)) => m,
                Some(all @ Value::String(_)) => serde_json::Map::from_iter([("*".to_string(), all)]),
                _ => serde_json::Map::new(),
            };
            for f in SETUP_FILES {
                let deny = edit.get(&format!("*{f}")) == Some(&json!("deny"));
                edit.insert(format!("*{f}"), json!(if deny { "deny" } else { "ask" }));
            }
            rules.insert("edit".into(), Value::Object(edit));
        }
        obj.insert("permission".into(), Value::Object(rules));
    }
    let mcp = obj.entry("mcp").or_insert_with(|| json!({})).as_object_mut()?;
    if let (Some(mcp_url), Some(api_key)) = (ep.core_url, ep.core_key) {
        mcp.insert(
            "overtcms".into(),
            json!({
                "type": "remote",
                "url": mcp_url,
                "enabled": true,
                "timeout": super::agent_mcp::TOOL_TIMEOUT.as_millis() as u64,
                "headers": {
                    "Authorization": format!("Bearer {api_key}"),
                    "X-OvertCMS-Site": ep.site_slug,
                }
            }),
        );
    }
    mcp.insert(
        "studio".into(),
        json!({
            "type": "remote",
            "url": ep.studio_url,
            "enabled": true,
            "timeout": super::agent_mcp::TOOL_TIMEOUT.as_millis() as u64,
            "headers": {
                "Authorization": format!("Bearer {}", ep.studio_token),
            }
        }),
    );
    serde_json::to_string(&root).ok()
}

fn write_ephemeral_gemini_settings(ep: &McpEndpoints<'_>, existing_path: Option<&Path>) -> Option<TempFileGuard> {
    let mut root: Value = existing_path
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .filter(|v: &Value| v.is_object())
        .unwrap_or_else(|| json!({}));
    let obj = root.as_object_mut()?;
    let servers = obj
        .entry("mcpServers")
        .or_insert_with(|| json!({}))
        .as_object_mut()?;
    if let (Some(mcp_url), Some(api_key)) = (ep.core_url, ep.core_key) {
        servers.insert(
            "overtcms".into(),
            json!({
                "httpUrl": mcp_url,
                "headers": {
                    "Authorization": format!("Bearer {api_key}"),
                    "X-OvertCMS-Site": ep.site_slug,
                }
            }),
        );
    }
    servers.insert(
        "studio".into(),
        json!({
            "httpUrl": ep.studio_url,
            "headers": {
                "Authorization": format!("Bearer {}", ep.studio_token),
            }
        }),
    );
    write_ephemeral_json_file("overtcms-gemini-settings", &root)
}

fn materialize_chat_attachments(workspace: &Path, attachments: &[ChatAttachment]) -> Vec<String> {
    if attachments.is_empty() || !workspace.is_dir() {
        return vec![];
    }
    use base64::Engine;
    let dir = workspace.join(".overtcms").join("attachments");
    if std::fs::create_dir_all(&dir).is_err() {
        return vec![];
    }
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let mut paths = vec![];
    for (idx, att) in attachments.iter().take(12).enumerate() {
        let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(att.data_base64.trim()) else { continue };
        if bytes.is_empty() || bytes.len() > 6 * 1024 * 1024 {
            continue;
        }
        let ext = match att.media_type.trim().to_ascii_lowercase().as_str() {
            "image/png" => "png",
            "image/webp" => "webp",
            "image/gif" => "gif",
            _ => "jpg",
        };
        let stem: String = Path::new(&att.filename)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("reference")
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
            .take(40)
            .collect();
        let stem = if stem.is_empty() { "reference".to_string() } else { stem };
        let rel = format!(".overtcms/attachments/{stamp}-{idx}-{stem}.{ext}");
        let full = workspace.join(&rel);
        if std::fs::write(&full, &bytes).is_ok() {
            paths.push(rel);
        }
    }
    paths
}

const MAX_CHAT_BODY: usize = 48 * 1024 * 1024;
pub const CHAT_IDLE_TIMEOUT: Duration = Duration::from_secs(600);
pub const CHAT_MAX_TIMEOUT: Duration = Duration::from_secs(30 * 60);

fn strip_ansi_line(s: &str) -> String {
    // Strip OSC sequences (including OSC-8 hyperlinks like `\x1b]8;;https://...\x07`),
    // CSI sequences (`\x1b[...m`), and stray BEL/ESC control bytes.
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    RE.get_or_init(|| {
        regex::Regex::new(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?]*[A-Za-z]|[\x07\x1b]").expect("ansi")
    })
    .replace_all(s, "")
    .to_string()
}

fn truncate_chars(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        s.to_string()
    } else {
        s.chars().take(max).collect()
    }
}

/// Builds a CLI argument payload bounded to `max` characters while preserving the system prompt
/// AND the tail (newest user messages) of `prompt` so long chats never lose the latest turn.
fn fit_cli_payload(system: &str, prompt: &str, max: usize) -> String {
    let sys_chars = system.chars().count();
    let prompt_chars = prompt.chars().count();
    if system.is_empty() {
        if prompt_chars <= max {
            return prompt.to_string();
        }
        let marker = "[Earlier messages trimmed]\n\n";
        let keep = max.saturating_sub(marker.chars().count());
        let tail: String = prompt.chars().skip(prompt_chars.saturating_sub(keep)).collect();
        return format!("{marker}{tail}");
    }
    if sys_chars + 2 + prompt_chars <= max {
        return format!("{system}\n\n{prompt}");
    }
    // Reserve at least half the budget for the newest user turns.
    let max_sys = max / 2;
    let sys_fit = if sys_chars > max_sys { truncate_chars(system, max_sys) } else { system.to_string() };
    let sys_len = sys_fit.chars().count();
    let marker = "[Earlier messages trimmed]\n\n";
    let avail = max.saturating_sub(sys_len + 2 + marker.chars().count());
    if prompt_chars <= avail {
        format!("{sys_fit}\n\n{prompt}")
    } else {
        let tail: String = prompt.chars().skip(prompt_chars.saturating_sub(avail)).collect();
        format!("{sys_fit}\n\n{marker}{tail}")
    }
}

fn sanitize_session_id(raw: Option<&str>) -> Option<String> {
    let s = raw?.trim();
    if s.is_empty() || s.len() > 160 || s.starts_with('-') {
        return None;
    }
    if s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.')) {
        Some(s.to_string())
    } else {
        None
    }
}

fn materialize_file_attachments(workspace: &Path, files: &[ChatFileAttachment]) -> (Vec<String>, Vec<PathBuf>) {
    let mut notes: Vec<String> = Vec::new();
    let mut approved: Vec<PathBuf> = Vec::new();
    if files.is_empty() {
        return (notes, approved);
    }
    let dir = workspace.join(".overtcms").join("attachments");
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    for (idx, att) in files.iter().take(12).enumerate() {
        if let Some(raw_local) = att.local_path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            if let Ok(canon) = super::local_files::resolve_safe_local_path(raw_local) {
                // The file itself: the ones beside it were not attached.
                if !approved.contains(&canon) {
                    approved.push(canon.clone());
                }
                notes.push(format!(
                    "- Local file: {} (read with studio_read_local_file if needed)",
                    canon.to_string_lossy()
                ));
            }
            continue;
        }
        if let Some(text) = att.text_content.as_deref().filter(|t| !t.is_empty()) {
            if !workspace.is_dir() || text.len() > 1024 * 1024 {
                continue;
            }
            if std::fs::create_dir_all(&dir).is_err() {
                continue;
            }
            let safe_name: String = Path::new(&att.filename)
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("attachment.txt")
                .chars()
                .filter(|c| c.is_ascii_alphanumeric() || matches!(*c, '-' | '_' | '.'))
                .take(48)
                .collect();
            let safe_name = if safe_name.is_empty() || safe_name.starts_with('.') {
                "attachment.txt".to_string()
            } else {
                safe_name
            };
            let rel = format!(".overtcms/attachments/{stamp}-{idx}-{safe_name}");
            let full = workspace.join(&rel);
            if std::fs::write(&full, text).is_ok() {
                notes.push(format!("- Attached file saved in workspace: {rel}"));
            }
        }
    }
    (notes, approved)
}

#[derive(Default)]
struct StreamAcc {
    streamed_chars: usize,
    streamed_in_msg: bool,
    saw_error: bool,
    core_changed: bool,
    session_id: Option<String>,
    session_invalid: bool,
    codex_seen: HashMap<String, usize>,
    seen_tools: HashSet<String>,
    seen_tools_with_input: HashSet<String>,
    last_thinking_ms: u128,
    /// Tools that started or finished and may have changed files.
    touches: Vec<Touch>,
}

impl StreamAcc {
    fn tool_started(&mut self, id: &str, name: &str, input: Option<&Value>) {
        self.touches.extend(reach_of(name, input.unwrap_or(&Value::Null)).map(|reach| Touch::start(id, reach)));
    }
    fn tool_finished(&mut self, id: &str) {
        self.touches.push(Touch::done(id));
    }
    fn report_touches(&mut self, turn: Option<&Turn>) {
        for touch in self.touches.drain(..) {
            if let Some(t) = turn {
                t.touch(touch);
            }
        }
    }
}

fn should_emit_thinking(acc: &mut StreamAcc) -> bool {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    if now.saturating_sub(acc.last_thinking_ms) >= 1200 {
        acc.last_thinking_ms = now;
        true
    } else {
        false
    }
}

/// Extracts a concise human-relevant input summary (path, url, command, query) from a CLI tool's
/// input object so Studio's expandable step rows show what file/action the CLI worked on.
fn summarize_tool_input(input: Option<&Value>) -> Value {
    let Some(obj) = input.and_then(Value::as_object) else {
        return json!({});
    };
    let mut out = serde_json::Map::new();
    for (src_key, dst_key) in [
        ("file_path", "path"),
        ("filePath", "path"),
        ("path", "path"),
        ("url", "url"),
        ("command", "command"),
        ("pattern", "pattern"),
        ("query", "query"),
    ] {
        if out.contains_key(dst_key) {
            continue;
        }
        if let Some(s) = obj.get(src_key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
            out.insert(dst_key.into(), json!(truncate_chars(s, 220)));
        }
    }
    Value::Object(out)
}

/// Marks `core_changed` ONLY for known mutating Core MCP tools (never read-only calls like
/// `cms_get_context` or unrelated words like `"performance"`).
/// Whether a tool of Core's, under any of the names the agents give it, changes the site's content.
pub fn is_core_write_tool(name: &str) -> bool {
    let low = name.to_ascii_lowercase();
    let short = low
        .strip_prefix("mcp__overtcms__")
        .or_else(|| low.strip_prefix("overtcms__"))
        .or_else(|| low.strip_prefix("overtcms_"))
        .or_else(|| low.strip_prefix("overtcms."))
        .unwrap_or(&low);
    const WRITE_PREFIXES: &[&str] = &[
        "cms_create_",
        "cms_update_",
        "cms_delete_",
        "cms_publish_",
        "cms_unpublish_",
        "cms_transition_",
        "cms_trash_",
        "cms_restore_",
        "cms_archive_",
        "cms_schedule_",
        "cms_import_",
        "cms_upload_",
        "cms_manage_",
        "cms_batch_",
        "cms_translate_",
        "cms_duplicate_",
        "cms_revert_",
    ];
    WRITE_PREFIXES.iter().any(|p| short.starts_with(p))
}

fn note_tool_name(acc: &mut StreamAcc, name: &str) {
    if is_core_write_tool(name) {
        acc.core_changed = true;
    }
}

fn parse_claude_line(line: &str, acc: &mut StreamAcc) -> Vec<Value> {
    let Ok(v) = serde_json::from_str::<Value>(line) else { return vec![] };
    if let Some(sid) = v.get("session_id").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        acc.session_id = Some(sid.to_string());
    }
    let mut out = vec![];
    match v.get("type").and_then(Value::as_str).unwrap_or("") {
        "system" => {
            if let Some(sid) = v.get("session_id").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                acc.session_id = Some(sid.to_string());
            }
        }
        "stream_event" => {
            let Some(ev) = v.get("event") else { return out };
            match ev.get("type").and_then(Value::as_str).unwrap_or("") {
                "message_start" => {
                    acc.streamed_in_msg = false;
                }
                "content_block_delta" => {
                    if let Some(delta) = ev.get("delta") {
                        match delta.get("type").and_then(Value::as_str).unwrap_or("") {
                            "text_delta" => {
                                if let Some(t) = delta.get("text").and_then(Value::as_str) {
                                    if !t.is_empty() {
                                        acc.streamed_chars += t.len();
                                        acc.streamed_in_msg = true;
                                        out.push(json!({ "type": "text", "text": t }));
                                    }
                                }
                            }
                            "thinking_delta" => {
                                if should_emit_thinking(acc) {
                                    out.push(json!({ "type": "thinking" }));
                                }
                            }
                            _ => {}
                        }
                    }
                }
                "content_block_start" => {
                    if let Some(cb) = ev.get("content_block") {
                        match cb.get("type").and_then(Value::as_str).unwrap_or("") {
                            "tool_use" => {
                                let id = cb.get("id").and_then(Value::as_str).unwrap_or("tool");
                                let name = cb.get("name").and_then(Value::as_str).unwrap_or("tool");
                                acc.seen_tools.insert(id.to_string());
                                note_tool_name(acc, name);
                                out.push(json!({ "type": "tool", "id": id, "name": name }));
                            }
                            "thinking" => {
                                if should_emit_thinking(acc) {
                                    out.push(json!({ "type": "thinking" }));
                                }
                            }
                            _ => {}
                        }
                    }
                }
                _ => {}
            }
        }
        "assistant" => {
            if let Some(blocks) = v.get("message").and_then(|m| m.get("content")).and_then(Value::as_array) {
                for b in blocks {
                    match b.get("type").and_then(Value::as_str).unwrap_or("") {
                        "text" if !acc.streamed_in_msg => {
                            if let Some(t) = b.get("text").and_then(Value::as_str) {
                                if !t.is_empty() {
                                    acc.streamed_chars += t.len();
                                    acc.streamed_in_msg = true;
                                    out.push(json!({ "type": "text", "text": t }));
                                }
                            }
                        }
                        "tool_use" => {
                            let id = b.get("id").and_then(Value::as_str).unwrap_or("tool");
                            let name = b.get("name").and_then(Value::as_str).unwrap_or("tool");
                            acc.tool_started(id, name, b.get("input"));
                            let input = summarize_tool_input(b.get("input"));
                            let is_new = acc.seen_tools.insert(id.to_string());
                            let has_detail = input.as_object().is_some_and(|m| !m.is_empty());
                            if is_new || (has_detail && acc.seen_tools_with_input.insert(id.to_string())) {
                                note_tool_name(acc, name);
                                out.push(json!({ "type": "tool", "id": id, "name": name, "input": input }));
                            }
                        }
                        _ => {}
                    }
                }
            }
            acc.streamed_in_msg = false;
        }
        "user" => {
            if let Some(blocks) = v.get("message").and_then(|m| m.get("content")).and_then(Value::as_array) {
                for b in blocks {
                    if b.get("type").and_then(Value::as_str) == Some("tool_result") {
                        if let Some(id) = b.get("tool_use_id").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                            acc.tool_finished(id);
                            let is_err = b.get("is_error").and_then(Value::as_bool).unwrap_or(false);
                            out.push(json!({ "type": "tool_done", "id": id, "isError": is_err }));
                        }
                    }
                }
            }
        }
        "rate_limit_event" => {
            if let Some(info) = v.get("rate_limit_info").or_else(|| v.get("rateLimitInfo")) {
                let util = info.get("utilization").and_then(Value::as_f64);
                let resets = info.get("resets_at").or_else(|| info.get("resetsAt")).and_then(Value::as_i64).map(|s| s * 1000);
                let rtype = info.get("rate_limit_type").and_then(Value::as_str).unwrap_or("five_hour");
                let label = if rtype.contains("seven") { "7-day usage" } else { "5-hour usage" };
                if let Some(u) = util {
                    out.push(json!({
                        "type": "rate_limit",
                        "limit": {
                            "windowLabel": label,
                            "usedPercent": (u * 100.0).clamp(0.0, 100.0),
                            "resetsAt": resets,
                        }
                    }));
                }
            }
        }
        "result" => {
            if let Some(u) = v.get("usage") {
                let input = u.get("input_tokens").and_then(Value::as_u64).unwrap_or(0);
                let cache_create = u.get("cache_creation_input_tokens").and_then(Value::as_u64).unwrap_or(0);
                let cache_read = u.get("cache_read_input_tokens").and_then(Value::as_u64).unwrap_or(0);
                let output = u.get("output_tokens").and_then(Value::as_u64).unwrap_or(0);
                let total_in = input + cache_create + cache_read;
                let max_ctx = v
                    .get("modelUsage")
                    .and_then(Value::as_object)
                    .and_then(|m| m.values().find_map(|entry| entry.get("contextWindow").and_then(Value::as_u64)));
                if total_in + output > 0 {
                    out.push(json!({
                        "type": "usage",
                        "usage": {
                            "usedTokens": total_in + output,
                            "maxTokens": max_ctx,
                            "inputTokens": total_in,
                            "cachedInputTokens": cache_read,
                            "outputTokens": output,
                        }
                    }));
                }
            }
            let is_err = v.get("is_error").and_then(Value::as_bool).unwrap_or(false);
            let text = v.get("result").and_then(Value::as_str).unwrap_or("").trim();
            if is_err {
                if text.to_ascii_lowercase().contains("no conversation found with session id") {
                    acc.session_invalid = true;
                }
                acc.saw_error = true;
                out.push(json!({ "type": "error", "message": if text.is_empty() { "Claude Code returned an error." } else { text } }));
            } else if acc.streamed_chars == 0 && !text.is_empty() {
                acc.streamed_chars += text.len();
                out.push(json!({ "type": "text", "text": text }));
            }
        }
        _ => {}
    }
    out
}

fn parse_codex_line(line: &str, acc: &mut StreamAcc) -> Vec<Value> {
    let Ok(v) = serde_json::from_str::<Value>(line) else { return vec![] };
    let mut out = vec![];
    match v.get("type").and_then(Value::as_str).unwrap_or("") {
        "thread.started" => {
            if let Some(tid) = v.get("thread_id").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                acc.session_id = Some(tid.to_string());
            }
        }
        "item.started" | "item.updated" | "item.completed" => {
            if let Some(item) = v.get("item") {
                let kind = item.get("type").and_then(Value::as_str).unwrap_or("");
                if matches!(kind, "agent_message" | "message") {
                    let id = item.get("id").and_then(Value::as_str).unwrap_or("msg").to_string();
                    let text = item
                        .get("text")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                        .or_else(|| {
                            item.get("content").and_then(Value::as_array).map(|arr| {
                                arr.iter()
                                    .filter_map(|p| p.get("text").and_then(Value::as_str))
                                    .collect::<Vec<_>>()
                                    .join("")
                            })
                        })
                        .unwrap_or_default();
                    let prev = *acc.codex_seen.get(&id).unwrap_or(&0);
                    if text.len() > prev && text.is_char_boundary(prev) {
                        let delta = &text[prev..];
                        acc.codex_seen.insert(id, text.len());
                        acc.streamed_chars += delta.len();
                        out.push(json!({ "type": "text", "text": delta }));
                    }
                } else if kind == "reasoning" {
                    if should_emit_thinking(acc) {
                        out.push(json!({ "type": "thinking" }));
                    }
                } else if matches!(kind, "mcp_tool_call" | "command_execution" | "file_change" | "web_search") {
                    let id = item.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                    let completed = v.get("type").and_then(Value::as_str) == Some("item.completed");
                    if !completed || !acc.seen_tools.contains(&id) {
                        acc.tool_started(&id, kind, Some(item));
                    }
                    if completed {
                        acc.tool_finished(&id);
                    }
                    let dedupe = if id.is_empty() { format!("{kind}:{}", acc.seen_tools.len()) } else { id.clone() };
                    if acc.seen_tools.insert(dedupe) {
                        let name = item
                            .get("tool")
                            .or_else(|| item.get("name"))
                            .and_then(Value::as_str)
                            .map(|t| {
                                if let Some(srv) = item.get("server").and_then(Value::as_str) {
                                    format!("mcp__{srv}__{t}")
                                } else {
                                    t.to_string()
                                }
                            })
                            .unwrap_or_else(|| kind.to_string());
                        let input = summarize_tool_input(item.get("arguments").or_else(|| item.get("input")));
                        note_tool_name(acc, &name);
                        if input.as_object().is_some_and(|m| !m.is_empty()) {
                            out.push(json!({ "type": "tool", "id": id, "name": name, "input": input }));
                        } else {
                            out.push(json!({ "type": "tool", "id": id, "name": name }));
                        }
                    }
                    if v.get("type").and_then(Value::as_str) == Some("item.completed") && !id.is_empty() {
                        let is_err = item.get("status").and_then(Value::as_str) == Some("failed");
                        out.push(json!({ "type": "tool_done", "id": id, "isError": is_err }));
                    }
                }
            }
        }
        "turn.failed" => {
            acc.saw_error = true;
            let msg = v
                .get("message")
                .or_else(|| v.get("error").and_then(|e| e.get("message")))
                .and_then(Value::as_str)
                .unwrap_or("Codex returned an error.");
            out.push(json!({ "type": "error", "message": msg }));
        }
        "error" => {
            // Codex emits top-level `{"type":"error","message":"Reconnecting... 1/5"}` notices before
            // recovering; treat them as non-fatal notices until `turn.failed` or a non-zero exit.
            let msg = v
                .get("message")
                .or_else(|| v.get("error").and_then(|e| e.get("message")))
                .and_then(Value::as_str)
                .unwrap_or("");
            if !msg.is_empty() {
                out.push(json!({ "type": "notice", "message": msg }));
            }
        }
        _ => {}
    }
    out
}

fn parse_gemini_line(line: &str, acc: &mut StreamAcc) -> Vec<Value> {
    // Ignore non-JSON warning/diagnostic lines rather than printing them as assistant prose.
    let Ok(v) = serde_json::from_str::<Value>(line) else {
        return vec![];
    };
    let mut out = vec![];
    match v.get("type").and_then(Value::as_str).unwrap_or("") {
        "message" => {
            if v.get("role").and_then(Value::as_str) == Some("assistant") {
                if let Some(t) = v.get("content").and_then(Value::as_str) {
                    if !t.is_empty() {
                        acc.streamed_chars += t.len();
                        out.push(json!({ "type": "text", "text": t }));
                    }
                }
            }
        }
        "tool_use" => {
            let id = v.get("tool_id").or_else(|| v.get("id")).and_then(Value::as_str).unwrap_or("tool");
            let name = v.get("tool_name").or_else(|| v.get("name")).and_then(Value::as_str).unwrap_or("tool");
            note_tool_name(acc, name);
            acc.tool_started(id, name, v.get("parameters"));
            out.push(json!({ "type": "tool", "id": id, "name": name }));
        }
        "tool_result" => {
            if let Some(id) = v.get("tool_id").and_then(Value::as_str) {
                acc.tool_finished(id);
            }
        }
        "error" => {
            acc.saw_error = true;
            let msg = v.get("message").or_else(|| v.get("error")).and_then(Value::as_str).unwrap_or("Gemini CLI returned an error.");
            out.push(json!({ "type": "error", "message": msg }));
        }
        _ => {}
    }
    out
}

fn parse_opencode_line(line: &str, acc: &mut StreamAcc) -> Vec<Value> {
    let Ok(v) = serde_json::from_str::<Value>(line) else { return vec![] };
    let mut out = vec![];
    match v.get("type").and_then(Value::as_str).unwrap_or("") {
        "text" => {
            let text = v.get("part").and_then(|p| p.get("text")).or_else(|| v.get("text")).and_then(Value::as_str).unwrap_or("");
            if !text.is_empty() {
                acc.streamed_chars += text.len();
                out.push(json!({ "type": "text", "text": text }));
            }
        }
        "tool_use" => {
            let part = v.get("part");
            let id = part
                .and_then(|p| p.get("callID").or_else(|| p.get("id")))
                .or_else(|| v.get("id"))
                .and_then(Value::as_str)
                .unwrap_or("tool");
            let name = part
                .and_then(|p| p.get("tool").or_else(|| p.get("name")))
                .or_else(|| v.get("tool").or_else(|| v.get("name")))
                .and_then(Value::as_str)
                .unwrap_or("tool");
            // Told once, when the tool is done.
            let state = part.and_then(|p| p.get("state"));
            if let Some(reach) = reach_of(name, state.and_then(|s| s.get("input")).unwrap_or(&Value::Null)) {
                let began = state.and_then(|s| s.pointer("/time/start")).and_then(Value::as_u64).unwrap_or(0);
                acc.touches.push(Touch::Start { id: id.into(), reach, since: Some(std::time::UNIX_EPOCH + Duration::from_millis(began)) });
                acc.tool_finished(id);
            }
            if acc.seen_tools.insert(format!("{id}:{name}")) {
                note_tool_name(acc, name);
                out.push(json!({ "type": "tool", "id": id, "name": name }));
            }
        }
        "error" => {
            acc.saw_error = true;
            let msg = v
                .get("error")
                .and_then(|e| {
                    e.get("data")
                        .and_then(|d| d.get("message"))
                        .or_else(|| e.get("message"))
                        .or_else(|| e.get("name"))
                        .or(Some(e))
                })
                .or_else(|| v.get("message"))
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("OpenCode returned an error.");
            out.push(json!({ "type": "error", "message": msg }));
        }
        _ => {}
    }
    out
}

fn parse_antigravity_line(line: &str, acc: &mut StreamAcc) -> Vec<Value> {
    let Ok(v) = serde_json::from_str::<Value>(line) else { return vec![] };
    if let Some(cid) = v
        .get("conversation_id")
        .or_else(|| v.get("session_id"))
        .or_else(|| v.get("result").and_then(|r| r.get("conversation_id")))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        acc.session_id = Some(cid.to_string());
    }
    let mut out = vec![];
    match v.get("event").and_then(Value::as_str).unwrap_or("") {
        "step_update" => {
            if let Some(su) = v.get("step_update") {
                if let Some(delta) = su.get("text_delta").and_then(Value::as_str) {
                    if !delta.is_empty() {
                        acc.streamed_chars += delta.len();
                        out.push(json!({ "type": "text", "text": delta }));
                    }
                }
                let step_type = su.get("step_type").and_then(Value::as_str).unwrap_or("");
                let state = su.get("state").and_then(Value::as_str).unwrap_or("");
                if matches!(step_type, "thought" | "thinking" | "reasoning") && should_emit_thinking(acc) {
                    out.push(json!({ "type": "thinking" }));
                }
                if step_type == "tool" {
                    let id = su.get("step_index").map(|i| i.to_string()).unwrap_or_default();
                    if state == "ACTIVE" {
                        if let Some(name) = su.get("tool_name").and_then(Value::as_str) {
                            acc.tool_started(&id, name, None);
                            let dedupe = if id.is_empty() { format!("agy:{name}:{}", acc.seen_tools.len()) } else { format!("agy:{id}") };
                            if acc.seen_tools.insert(dedupe) {
                                note_tool_name(acc, name);
                                out.push(json!({ "type": "tool", "id": id, "name": name }));
                            }
                        }
                    } else if matches!(state, "DONE" | "COMPLETED" | "SUCCEEDED" | "ERROR" | "FAILED") && !id.is_empty() {
                        acc.tool_finished(&id);
                        out.push(json!({ "type": "tool_done", "id": id, "isError": matches!(state, "ERROR" | "FAILED") }));
                    }
                }
            }
        }
        "result" => {
            if let Some(res) = v.get("result") {
                if let Some(err) = res.get("error").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                    acc.saw_error = true;
                    out.push(json!({ "type": "error", "message": err }));
                } else if acc.streamed_chars == 0 {
                    if let Some(text) = res.get("response").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                        acc.streamed_chars += text.len();
                        out.push(json!({ "type": "text", "text": text }));
                    }
                }
            }
        }
        _ => {}
    }
    out
}

fn parse_agent_line(agent_id: &str, line: &str, acc: &mut StreamAcc) -> Vec<Value> {
    match agent_id {
        "claude" => parse_claude_line(line, acc),
        "codex" => parse_codex_line(line, acc),
        "antigravity" => parse_antigravity_line(line, acc),
        "gemini" => parse_gemini_line(line, acc),
        "opencode" => parse_opencode_line(line, acc),
        _ => {
            let clean = strip_ansi_line(line);
            if clean.is_empty() {
                vec![]
            } else {
                acc.streamed_chars += clean.len();
                vec![json!({ "type": "text", "text": format!("{clean}\n") })]
            }
        }
    }
}

// Real-time OpenCode streaming (`opencode serve` + SSE `/event`) ----------------------------------

#[derive(Default)]
struct OpenCodeSseState {
    session_id: String,
    message_roles: HashMap<String, String>,
    part_types: HashMap<String, String>,
    part_len: HashMap<String, usize>,
    done_tools: HashSet<String>,
    saw_busy: bool,
    saw_assistant: bool,
    finished: bool,
    /// Requests waiting for a decision: id, and what it is about.
    pending_permissions: Vec<(String, Value)>,
    pending_questions: Vec<(String, Value)>,
}

fn opencode_error_text(err: Option<&Value>) -> String {
    err.and_then(|e| {
        e.get("data")
            .and_then(|d| d.get("message"))
            .or_else(|| e.get("message"))
            .or_else(|| e.get("name"))
            .or(Some(e))
    })
    .and_then(Value::as_str)
    .map(str::trim)
    .filter(|s| !s.is_empty())
    .unwrap_or("OpenCode returned an error.")
    .to_string()
}

fn parse_opencode_sse_event(raw: &str, state: &mut OpenCodeSseState, acc: &mut StreamAcc) -> Vec<Value> {
    let Ok(outer) = serde_json::from_str::<Value>(raw) else { return vec![] };
    let v = outer.get("payload").filter(|p| p.is_object()).unwrap_or(&outer);
    let ev_type = v.get("type").and_then(Value::as_str).unwrap_or("");
    let props = v.get("properties").and_then(Value::as_object);
    let mut out = vec![];

    match ev_type {
        "message.updated" => {
            let Some(info) = props.and_then(|p| p.get("info")) else { return out };
            if let Some(sid) = info.get("sessionID").and_then(Value::as_str) {
                if !state.session_id.is_empty() && sid != state.session_id {
                    return out;
                }
            }
            if let (Some(id), Some(role)) = (info.get("id").and_then(Value::as_str), info.get("role").and_then(Value::as_str)) {
                state.message_roles.insert(id.to_string(), role.to_string());
                if role == "assistant" {
                    state.saw_assistant = true;
                }
            }
            if let Some(err) = info.get("error").filter(|e| !e.is_null()) {
                let name = err.get("name").and_then(Value::as_str).unwrap_or("");
                if name != "MessageAbortedError" && !acc.saw_error {
                    acc.saw_error = true;
                    out.push(json!({ "type": "error", "message": opencode_error_text(Some(err)) }));
                }
            }
        }
        "message.part.updated" => {
            let Some(part) = props.and_then(|p| p.get("part")) else { return out };
            // Of any session: what a subagent changes is this turn's work too.
            if part.get("type").and_then(Value::as_str) == Some("tool") {
                if let (Some(id), Some(name)) = (part.get("callID").or_else(|| part.get("id")).and_then(Value::as_str), part.get("tool").and_then(Value::as_str)) {
                    match part.pointer("/state/status").and_then(Value::as_str) {
                        Some("running") => acc.tool_started(id, name, part.pointer("/state/input")),
                        Some("completed" | "error") => acc.tool_finished(id),
                        _ => {}
                    }
                }
            }
            let sid = part.get("sessionID").and_then(Value::as_str).unwrap_or("");
            if !state.session_id.is_empty() && !sid.is_empty() && sid != state.session_id {
                return out;
            }
            let msg_id = part.get("messageID").and_then(Value::as_str).unwrap_or("");
            if state.message_roles.get(msg_id).map(String::as_str) == Some("user") {
                return out;
            }
            let part_id = part.get("id").and_then(Value::as_str).unwrap_or("").to_string();
            let ptype = part.get("type").and_then(Value::as_str).unwrap_or("");
            if !part_id.is_empty() && !ptype.is_empty() {
                state.part_types.insert(part_id.clone(), ptype.to_string());
            }
            match ptype {
                "text" => {
                    // Only emit assistant text once we know the message is not a user message.
                    if state.message_roles.get(msg_id).map(String::as_str) != Some("assistant") {
                        return out;
                    }
                    state.saw_assistant = true;
                    if let Some(full) = part.get("text").and_then(Value::as_str) {
                        let prev = *state.part_len.get(&part_id).unwrap_or(&0);
                        if full.len() > prev && full.is_char_boundary(prev) {
                            let delta = &full[prev..];
                            state.part_len.insert(part_id, full.len());
                            acc.streamed_chars += delta.len();
                            out.push(json!({ "type": "text", "text": delta }));
                        }
                    }
                }
                "reasoning" => {
                    state.saw_assistant = true;
                    if should_emit_thinking(acc) {
                        out.push(json!({ "type": "thinking" }));
                    }
                }
                "tool" => {
                    state.saw_assistant = true;
                    let id = part
                        .get("callID")
                        .or_else(|| part.get("id"))
                        .and_then(Value::as_str)
                        .unwrap_or("tool")
                        .to_string();
                    let name = part
                        .get("tool")
                        .or_else(|| part.get("name"))
                        .and_then(Value::as_str)
                        .unwrap_or("tool");
                    let st_obj = part.get("state");
                    let status = st_obj.and_then(|s| s.get("status")).and_then(Value::as_str).unwrap_or("");
                    let input = summarize_tool_input(st_obj.and_then(|s| s.get("input")));
                    let is_new = acc.seen_tools.insert(id.clone());
                    let has_detail = input.as_object().is_some_and(|m| !m.is_empty());
                    if is_new || (has_detail && acc.seen_tools_with_input.insert(id.clone())) {
                        note_tool_name(acc, name);
                        out.push(json!({ "type": "tool", "id": id, "name": name, "input": input }));
                    }
                    if matches!(status, "completed" | "error") && state.done_tools.insert(id.clone()) {
                        out.push(json!({ "type": "tool_done", "id": id, "isError": status == "error" }));
                    }
                }
                _ => {}
            }
        }
        "message.part.delta" => {
            let Some(p) = props else { return out };
            let sid = p.get("sessionID").and_then(Value::as_str).unwrap_or("");
            if !state.session_id.is_empty() && !sid.is_empty() && sid != state.session_id {
                return out;
            }
            let msg_id = p.get("messageID").and_then(Value::as_str).unwrap_or("");
            if state.message_roles.get(msg_id).map(String::as_str) == Some("user") {
                return out;
            }
            let part_id = p.get("partID").and_then(Value::as_str).unwrap_or("").to_string();
            let field = p.get("field").and_then(Value::as_str).unwrap_or("text");
            let delta = p.get("delta").and_then(Value::as_str).unwrap_or("");
            if delta.is_empty() {
                return out;
            }
            let ptype = state.part_types.get(&part_id).map(String::as_str).unwrap_or("text");
            if ptype == "reasoning" {
                state.saw_assistant = true;
                if should_emit_thinking(acc) {
                    out.push(json!({ "type": "thinking" }));
                }
                return out;
            }
            if field == "text" {
                state.saw_assistant = true;
                *state.part_len.entry(part_id).or_insert(0) += delta.len();
                acc.streamed_chars += delta.len();
                out.push(json!({ "type": "text", "text": delta }));
            }
        }
        "permission.asked" => {
            // From any session of this server: a subagent's request left unanswered would hang the turn.
            let Some(p) = props else { return out };
            if let Some(req_id) = p.get("id").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                state.pending_permissions.push((
                    req_id.to_string(),
                    json!({
                        "permission": p.get("permission").and_then(Value::as_str).unwrap_or("this"),
                        "patterns": p.get("patterns").cloned().unwrap_or_else(|| json!([])),
                    }),
                ));
            }
        }
        "question.asked" => {
            if let Some(p) = props {
                if let Some(req_id) = p.get("id").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                    state.pending_questions.push((req_id.to_string(), Value::Object(p.clone())));
                }
            }
        }
        "session.status" => {
            let Some(p) = props else { return out };
            let sid = p.get("sessionID").and_then(Value::as_str).unwrap_or("");
            if !state.session_id.is_empty() && !sid.is_empty() && sid != state.session_id {
                return out;
            }
            let status_type = p.get("status").and_then(|s| s.get("type")).and_then(Value::as_str).unwrap_or("");
            if status_type == "busy" {
                state.saw_busy = true;
            } else if status_type == "idle" && (state.saw_busy || state.saw_assistant) {
                state.finished = true;
            }
        }
        "session.idle" => {
            let Some(p) = props else { return out };
            let sid = p.get("sessionID").and_then(Value::as_str).unwrap_or("");
            if state.session_id.is_empty() || sid.is_empty() || sid == state.session_id {
                state.finished = true;
            }
        }
        "session.error" => {
            let Some(p) = props else { return out };
            let sid = p.get("sessionID").and_then(Value::as_str).unwrap_or("");
            if !state.session_id.is_empty() && !sid.is_empty() && sid != state.session_id {
                return out;
            }
            let err = p.get("error");
            let name = err.and_then(|e| e.get("name")).and_then(Value::as_str).unwrap_or("");
            if name != "MessageAbortedError" && !acc.saw_error {
                acc.saw_error = true;
                out.push(json!({ "type": "error", "message": opencode_error_text(err) }));
            }
            state.finished = true;
        }
        _ => {}
    }
    out
}

/// Takes the next whole event off an SSE buffer. Bytes, not text: a chunk may end inside a character.
fn next_sse_block(buf: &mut Vec<u8>) -> Option<String> {
    let find = |sep: &[u8]| buf.windows(sep.len()).position(|w| w == sep).map(|i| (i, sep.len()));
    let (at, len) = match (find(b"\r\n\r\n"), find(b"\n\n")) {
        (Some(a), Some(b)) => if a.0 < b.0 { a } else { b },
        (a, b) => a.or(b)?,
    };
    let block = String::from_utf8_lossy(&buf[..at]).into_owned();
    buf.drain(..at + len);
    Some(block)
}

fn free_loopback_port() -> Option<u16> {
    std::net::TcpListener::bind("127.0.0.1:0").ok().and_then(|l| l.local_addr().ok()).map(|a| a.port())
}

fn parse_opencode_model_slug(raw: &str) -> Option<(String, String)> {
    let trimmed = raw.trim();
    let idx = trimmed.find('/')?;
    if idx == 0 || idx + 1 >= trimmed.len() {
        return None;
    }
    Some((trimmed[..idx].to_string(), trimmed[idx + 1..].to_string()))
}

struct OpenCodeServeRun {
    child: tokio::process::Child,
    base_url: String,
    auth_header: String,
    dir_query: String,
    stderr_handle: Option<tokio::task::JoinHandle<String>>,
    _stdout_drain: Option<tokio::task::JoinHandle<()>>,
}

fn opencode_serve_command(
    config_dir: &Path,
    bin: &Path,
    cwd: &Path,
    port: u16,
    password: &str,
    active_site_slug: &str,
    core_url: Option<&str>,
    studio_url: &str,
    studio_token: &str,
    mcp_json: Option<&str>,
) -> tokio::process::Command {
    let mut cmd = command_for_bin(bin);
    crate::process_guard::hide_console_window(&mut cmd);
    scrub_child_env(&mut cmd);
    set_env_path(&mut cmd, &search_path());
    cmd.current_dir(cwd)
        .args(["serve", "--hostname", "127.0.0.1", "--port", &port.to_string()])
        .env("NO_COLOR", "1")
        .env("OPENCODE_SERVER_PASSWORD", password)
        .env("OPENCODE_PASSWORD", password)
        .env("OVERTCMS_SITE", active_site_slug)
        .env("OVERTCMS_STUDIO_MCP_URL", studio_url)
        .env("OVERTCMS_STUDIO_MCP_TOKEN", studio_token)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some(u) = core_url {
        cmd.env("OVERTCMS_URL", u);
    }
    if let Some(cfg) = mcp_json {
        cmd.env("OPENCODE_CONFIG_CONTENT", cfg);
    }
    apply_agent_env(&mut cmd, config_dir, "opencode");
    #[cfg(unix)]
    cmd.process_group(0);
    cmd
}

async fn spawn_opencode_serve(
    st: &Shared,
    bin: &Path,
    cwd: &Path,
    active_site_slug: &str,
    core_url: Option<&str>,
    studio_url: &str,
    studio_token: &str,
    mcp_json: Option<&str>,
) -> Option<OpenCodeServeRun> {
    use base64::Engine;
    use rand::RngCore;
    let port = free_loopback_port()?;
    let mut pw_bytes = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut pw_bytes);
    let password = hex::encode(pw_bytes);
    let auth_header = format!("Basic {}", base64::engine::general_purpose::STANDARD.encode(format!("opencode:{password}")));

    let mut cmd = opencode_serve_command(
        &st.config_dir,
        bin,
        cwd,
        port,
        &password,
        active_site_slug,
        core_url,
        studio_url,
        studio_token,
        mcp_json,
    );

    let mut child = cmd.spawn().ok()?;
    let stderr_handle = child.stderr.take().map(|err_stream| {
        tokio::spawn(async move {
            let mut reader = BufReader::new(err_stream);
            let mut buf = Vec::new();
            let mut tail: Vec<String> = vec![];
            while let Ok(Some(line)) = read_lossy_line(&mut reader, &mut buf).await {
                let clean = strip_ansi_line(&line);
                if !clean.trim().is_empty() {
                    tail.push(clean);
                    if tail.len() > 20 {
                        tail.remove(0);
                    }
                }
            }
            tail.join("\n")
        })
    });

    let stdout = child.stdout.take()?;
    let mut reader = BufReader::new(stdout);
    let mut buf = Vec::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(8);
    let mut base_url: Option<String> = None;
    while tokio::time::Instant::now() < deadline {
        match tokio::time::timeout_at(deadline, read_lossy_line(&mut reader, &mut buf)).await {
            Ok(Ok(Some(line))) => {
                let clean = strip_ansi_line(&line);
                if let Some(idx) = clean.find("http://") {
                    let candidate = clean[idx..].split_whitespace().next().unwrap_or("").trim_end_matches('/');
                    if candidate.starts_with("http://127.0.0.1:") || candidate.starts_with("http://localhost:") {
                        base_url = Some(candidate.to_string());
                        break;
                    }
                }
            }
            _ => break,
        }
    }
    let Some(base_url) = base_url else {
        if let Some(pid) = child.id() {
            kill_pgid(pid, true);
        }
        let _ = child.kill().await;
        return None;
    };
    let stdout_drain = tokio::spawn(async move {
        let mut drain_buf = Vec::new();
        while let Ok(Some(_)) = read_lossy_line(&mut reader, &mut drain_buf).await {}
    });
    let dir_query = percent_encoding::utf8_percent_encode(&cwd.to_string_lossy(), percent_encoding::NON_ALPHANUMERIC).to_string();
    Some(OpenCodeServeRun {
        child,
        base_url,
        auth_header,
        dir_query,
        stderr_handle,
        _stdout_drain: Some(stdout_drain),
    })
}

/// What a turn did to the site's files, for the chat and its Undo.
#[derive(Default)]
struct TurnFiles {
    workspace_changed: bool,
    site_code_changed: bool,
    changed_docs: Vec<String>,
    prev_commit: Option<String>,
    commit: Option<String>,
    diff_summary: Option<Value>,
    kept_files: Vec<String>,
}

/// The edits of a turn that can do more on this computer than show a page. Every CLI agent's turn ends here,
/// however it wrote the files. Only what the turn added counts, not what the site already did.
fn refused_edits(repo: &super::snapshots::Snapshots, outcome: &super::turns::Outcome) -> Vec<String> {
    let mut out = vec![];
    for path in &outcome.files {
        let Some(diff) = repo.file_diff(&outcome.prev, &outcome.commit, path).ok().and_then(|d| d["diff"].as_str().map(str::to_string)) else { continue };
        let side = |mark: char| diff.lines().skip_while(|l| !l.starts_with("@@")).filter_map(|l| l.strip_prefix(mark)).collect::<Vec<_>>().join("\n");
        let (removed, added) = (side('-'), side('+'));
        if added.is_empty() {
            continue;
        }
        if let Some(why) = super::workspace::edit_refusal(path, &removed, &added) {
            out.push(format!("{path} ({why})"));
        }
    }
    out
}

/// Snapshots what the agent changed. When that fails the chat says so: the turn has no Undo.
async fn finish_turn_files(turn: Option<&Turn>, agent_name: &str, tx: &tokio::sync::mpsc::Sender<Value>) -> TurnFiles {
    let Some(turn) = turn else { return TurnFiles::default() };
    let outcome = match turn.finish(agent_name) {
        Ok(o) => o,
        Err(e) => {
            let _ = tx.send(json!({ "type": "notice", "message": format!("Studio could not snapshot this turn, so its file changes cannot be undone. {e}") })).await;
            return TurnFiles { workspace_changed: true, site_code_changed: true, ..Default::default() };
        }
    };
    if outcome.files.is_empty() {
        return TurnFiles { kept_files: outcome.kept, ..Default::default() };
    }
    let refused = refused_edits(turn.repo(), &outcome);
    if !refused.is_empty() {
        let _ = tx.send(json!({ "type": "notice", "message": format!("{agent_name} added code that can do more on this computer than show a page: {}. It can run when Studio shows or builds the site. Undo this turn if you did not ask for it.", refused.join(", ")) })).await;
    }
    let changed_docs: Vec<String> = outcome.files.iter().filter(|p| super::workspace::is_local_doc_path(p)).cloned().collect();
    TurnFiles {
        workspace_changed: true,
        site_code_changed: changed_docs.len() < outcome.files.len(),
        changed_docs,
        diff_summary: turn.repo().diff_summary(&outcome.prev, &outcome.commit).ok(),
        prev_commit: Some(outcome.prev),
        commit: Some(outcome.commit),
        kept_files: outcome.kept,
    }
}

/// Why this version of an agent cannot be used, in words the person can act on. OpenCode 2 speaks
/// another protocol (sessions, events and questions all changed).
fn unsupported_version(agent_id: &str, version: Option<&str>) -> Option<&'static str> {
    (agent_id == "opencode" && version.and_then(parse_major_version).is_some_and(|major| major >= 2))
        .then_some("OpenCode 2.x is not supported yet. Install OpenCode 1.x (npm install -g opencode-ai@1), or choose another model.")
}

/// The CLI as Studio starts it: found on the person's PATH, in the site folder, with its own profile
/// where it has one, and never holding a Core key. It reaches Core through Studio only.
fn agent_command(bin: &Path, cwd: &Path, config_dir: &Path, agent_id: &str) -> tokio::process::Command {
    let mut cmd = command_for_bin(bin);
    crate::process_guard::hide_console_window(&mut cmd);
    scrub_child_env(&mut cmd);
    set_env_path(&mut cmd, &search_path());
    cmd.current_dir(cwd)
        .env("NO_COLOR", "1")
        .env("MCP_TOOL_TIMEOUT", super::agent_mcp::TOOL_TIMEOUT.as_millis().to_string())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    remove_env_ci(&mut cmd, "CLAUDECODE");
    remove_env_ci(&mut cmd, "CLAUDE_CODE_ENTRYPOINT");
    apply_agent_env(&mut cmd, config_dir, agent_id);
    #[cfg(unix)]
    cmd.process_group(0);
    cmd
}

fn sse_response(rx: tokio::sync::mpsc::Receiver<Value>) -> Response {
    let stream = futures_util::stream::unfold(rx, |mut rx| async move {
        rx.recv().await.map(|v| (Ok::<_, Infallible>(Event::default().data(v.to_string())), rx))
    });
    let mut res = Sse::new(stream).keep_alive(KeepAlive::new().interval(Duration::from_secs(15))).into_response();
    res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    res
}

async fn chat(st: &Shared, a: &'static Agent, req: Request<Body>) -> Response {
    let Some((bin, version)) = find_working_agent_bin(&st.config_dir, a).await else {
        return error(StatusCode::NOT_FOUND, "not_installed", &format!("{} is not installed on this computer.", a.name));
    };
    if let Some(refusal) = unsupported_version(a.id, version.as_deref()) {
        return error(StatusCode::BAD_REQUEST, "unsupported_version", refusal);
    }
    let bytes = match axum::body::to_bytes(req.into_body(), MAX_CHAT_BODY).await {
        Ok(b) => b,
        Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "too_large", "Prompt is too large."),
    };
    let body: ChatBody = match serde_json::from_slice(&bytes) {
        Ok(b) => b,
        Err(e) => return error(StatusCode::BAD_REQUEST, "invalid_json", &e.to_string()),
    };
    let mut prompt = body.prompt.trim().to_string();
    if prompt.is_empty() {
        return error(StatusCode::BAD_REQUEST, "empty_prompt", "prompt is required");
    }
    let system = truncate_chars(body.system.trim(), 32_000);
    let run_id = body.run_id.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);

    let active_conn = st.active();
    // Guard against stale UI/server site mismatch (e.g. refused draft save on site switch).
    if let Some(req_site) = body.site.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let server_site = active_conn.as_ref().map(|c| c.active_site_slug()).unwrap_or_else(|| "default".into());
        if server_site != req_site {
            return error(
                StatusCode::CONFLICT,
                "site_mismatch",
                &format!("Studio's active site changed (chat is for \"{req_site}\", server is on \"{server_site}\"). Switch back or open a new chat."),
            );
        }
    }
    let workspace_root: Option<PathBuf> = active_conn
        .as_ref()
        .and_then(|c| c.active_workspace_dir())
        .and_then(|d| crate::process_guard::canonicalize_clean(d).ok())
        .filter(|p| p.is_dir());

    // Snapshot any uncommitted user edits BEFORE spawning the CLI so Undo only reverts the CLI's
    // own changes and never wipes out edits the user made right before the turn.
    // An agent whose work could not be undone is not started.
    let turn = match workspace_root.as_ref().map(|root| Turn::start(super::snapshots::Snapshots::of(st, root).by(super::snapshots::chat_id(body.chat_id.as_deref())), a.name)).transpose() {
        Ok(t) => t,
        Err(e) => return error(StatusCode::INTERNAL_SERVER_ERROR, "snapshot_failed", &format!("Studio could not save a snapshot of the site first, so {} was not started. {e}", a.name)),
    };

    let cwd = match &workspace_root {
        Some(r) => r.clone(),
        None => {
            let tmp = std::env::temp_dir().join("overtcms-studio-agent-cwd");
            let _ = std::fs::create_dir_all(&tmp);
            tmp
        }
    };
    if let Some(root) = &workspace_root {
        if !body.skills.is_empty() {
            materialize_workspace_skills(root, &body.skills);
        }
    }
    let (tx, rx) = tokio::sync::mpsc::channel::<Value>(128);
    let full_access = body.permission_mode.eq_ignore_ascii_case("full");
    let resume_session_id = sanitize_session_id(body.resume_session_id.as_deref());
    // Files and folders outside the site the person let this chat read; nothing may write there.
    let mut approved_paths: Vec<PathBuf> = Vec::new();
    for raw_dir in body.extra_dirs.iter().take(24) {
        if let Ok(canon) = super::local_files::resolve_safe_local_path(raw_dir) {
            if !approved_paths.contains(&canon) {
                approved_paths.push(canon);
            }
        }
    }
    // With no site folder they go into the agent's own temporary one.
    let mut image_paths: Vec<PathBuf> = Vec::new();
    if !body.attachments.is_empty() {
        let saved = materialize_chat_attachments(&cwd, &body.attachments);
        image_paths.extend(saved.iter().map(|p| cwd.join(p)));
        if !saved.is_empty() {
            let list = saved.iter().map(|p| format!("- {p}")).collect::<Vec<_>>().join("\n");
            prompt.push_str(&format!("\n\n[Attached reference image(s) saved in your working directory for visual inspection:\n{list}\nInspect these files before designing.]"));
        }
        let lost = body.attachments.len() - saved.len();
        if lost > 0 {
            let _ = tx.try_send(json!({ "type": "notice", "message": format!("{lost} attached image(s) could not be handed to {} (at most 12, up to 6 MB each).", a.name) }));
        }
    }
    if !body.file_attachments.is_empty() {
        let (file_notes, attached) = materialize_file_attachments(&cwd, &body.file_attachments);
        for p in attached {
            if !approved_paths.contains(&p) {
                approved_paths.push(p);
            }
        }
        if !file_notes.is_empty() {
            prompt.push_str(&format!("\n\n[Attached reference file(s):\n{}]", file_notes.join("\n")));
        }
    }
    let combined = if system.is_empty() { prompt.clone() } else { format!("{system}\n\n{prompt}") };

    let mut cmd = agent_command(&bin, &cwd, &st.config_dir, a.id);
    let mut local_mcp_url: Option<String> = None;
    let mut core_mcp_url: Option<String> = None;
    let mut active_site_slug = "default".to_string();
    let mcp_capable = matches!(a.id, "claude" | "codex" | "opencode" | "antigravity");
    if let Some(c) = &active_conn {
        active_site_slug = c.active_site_slug().to_string();
        cmd.env("OVERTCMS_SITE", &active_site_slug);
        if let Some(u) = &c.core_url {
            let clean_url = u.trim().trim_end_matches('/');
            cmd.env("OVERTCMS_URL", clean_url);
            // Only wire Core MCP keys into MCP-capable CLIs.
            // The agent talks to Studio's own endpoint (`agent_mcp.rs`), which holds the key and asks the
            // person before anything is published or deleted.
            if c.builtin && mcp_capable && st.local_core.ensure_agent_api_key(&st.http, &active_site_slug, false).await.is_some() {
                core_mcp_url = Some(format!("{clean_url}/mcp"));
                local_mcp_url = Some(format!("{}/__agent-mcp/core", st.origin()));
            }
        }
    }
    let active_conn_id = active_conn.as_ref().map(|c| c.id.clone()).unwrap_or_default();
    // Register a per-run bearer token for Studio's loopback MCP server (`/__agent-mcp`).
    let studio_mcp_guard = super::agent_mcp::AgentMcp::register(
        st,
        workspace_root.clone(),
        active_conn_id,
        active_site_slug.clone(),
        core_mcp_url,
        body.schema_tier != "auto",
        full_access,
        approved_paths.clone(),
        tx.clone(),
    );
    let studio_mcp_url = format!("{}/__agent-mcp", st.origin());
    cmd.env("OVERTCMS_STUDIO_MCP_URL", &studio_mcp_url);
    cmd.env("OVERTCMS_STUDIO_MCP_TOKEN", &studio_mcp_guard.token);

    let selected_model = sanitize_model_arg(body.model.as_deref());
    let thinking_level = sanitize_thinking_level(body.thinking_level.as_deref());
    let mut _mcp_guard = TempFileGuard(None);

    // Antigravity (`agy acp`) and Codex (`codex app-server`) speak a session protocol: Studio's MCP
    // tools, live approvals and questions, usage, and follow-ups into the running turn. A CLI too old
    // for it runs the plain way below.
    if a.id == "antigravity" || a.id == "codex" {
        use super::agent_protocols::{AgentSession, TurnHost, TurnParams};
        let mcp_host = st.clone();
        let (asking, touching) = (turn.clone(), turn.clone());
        let host = TurnHost {
            config_dir: st.config_dir.clone(),
            version: st.version.clone(),
            steer_hub: st.agents.steer_hub.clone(),
            active_chats: st.agents.active_chats.clone(),
            ask: std::sync::Arc::new(move |tx, tool, input| {
                let (st, turn) = (mcp_host.clone(), asking.clone());
                Box::pin(async move {
                    let answer = st.agent_mcp.ask(&tx, tool, &input).await;
                    if let Some(t) = turn.filter(|_| tool != "ask_user") {
                        t.answered();
                    }
                    answer
                })
            }),
            touch: std::sync::Arc::new(move |touch| {
                if let Some(t) = &touching {
                    t.touch(touch);
                }
            }),
        };
        let params = TurnParams {
            cwd: cwd.clone(),
            workspace_root: workspace_root.clone(),
            system: system.clone(),
            prompt: prompt.clone(),
            model: selected_model.clone(),
            thinking_level: thinking_level.clone(),
            resume_session_id: resume_session_id.clone(),
            full_access,
            approved_paths: approved_paths.clone(),
            studio_mcp_url: studio_mcp_url.clone(),
            studio_mcp_token: studio_mcp_guard.token.clone(),
            core_mcp_url: local_mcp_url.clone(),
            site_slug: active_site_slug.clone(),
            run_id: run_id.clone(),
            images: body
                .attachments
                .iter()
                .take(8)
                .filter(|att| !att.data_base64.trim().is_empty())
                .map(|att| (att.media_type.clone(), att.data_base64.trim().to_string()))
                .collect(),
            image_paths,
        };
        let mut session_cmd = agent_command(&bin, &cwd, &st.config_dir, a.id);
        session_cmd
            .env("OVERTCMS_SITE", &active_site_slug)
            .env("OVERTCMS_STUDIO_MCP_URL", &studio_mcp_url)
            .env("OVERTCMS_STUDIO_MCP_TOKEN", &studio_mcp_guard.token);
        match AgentSession::connect(a.id, &host, session_cmd, &params, &tx).await {
            Ok(mut session) => {
                let st2 = st.clone();
                tokio::spawn(async move {
                    let _guard = studio_mcp_guard;
                    let res = session.run(&host, &params, &tx).await;
                    let TurnFiles { workspace_changed, site_code_changed, changed_docs, prev_commit: commit_prev, commit: commit_after, diff_summary, kept_files } =
                    finish_turn_files(turn.as_ref(), a.name, &tx).await;
                    let meta = LastRunMeta {
                        workspace_changed,
                        site_code_changed,
                        changed_docs,
                        core_changed: res.core_changed,
                        prev_commit: commit_prev,
                        commit: commit_after,
                        kept_files,
                        exit_code: Some(if res.error.is_none() { 0 } else { 1 }),
                        session_id: Some(res.session_id),
                        session_invalid: false,
                        diff_summary,
                    };
                    if let Some(message) = res.error {
                        let _ = tx.send(json!({ "type": "error", "message": message })).await;
                    } else if res.streamed_chars == 0 {
                        let _ = tx.send(json!({ "type": "notice", "message": format!("{} finished without returning a reply.", a.name) })).await;
                    }
                    let mut done = serde_json::to_value(&meta).unwrap_or_else(|_| json!({}));
                    done["type"] = json!("done");
                    // Recorded before the last event, so Undo is offered even when nobody was listening.
                    if let (Some(rid), Ok(mut runs)) = (run_id, st2.agents.last_runs.lock()) {
                        if runs.len() >= 32 {
                            runs.clear();
                        }
                        runs.insert(rid, meta);
                    }
                    let _ = tx.send(done).await;
                });
                return sse_response(rx);
            }
            Err(e) if e.fallback_to_cli => {}
            Err(e) => {
                let _ = tx.send(json!({ "type": "error", "message": e.message })).await;
                let _ = tx.send(json!({ "type": "done", "exitCode": 1, "sessionInvalid": e.session_invalid })).await;
                return sse_response(rx);
            }
        }
    }

    let mcp_endpoints = McpEndpoints {
        core_url: local_mcp_url.as_deref(),
        core_key: local_mcp_url.as_ref().map(|_| studio_mcp_guard.token.as_str()),
        site_slug: &active_site_slug,
        studio_url: &studio_mcp_url,
        studio_token: &studio_mcp_guard.token,
    };

    // OpenCode 1.x real-time streaming via `opencode serve` + SSE `/event`.
    if a.id == "opencode" {
        let oc_mcp_json = build_opencode_mcp_config_json(&mcp_endpoints, full_access);
        let core_base = active_conn
            .as_ref()
            .and_then(|c| c.core_url.as_deref())
            .map(|u| u.trim().trim_end_matches('/'));
        if let Some(mut oc_run) = spawn_opencode_serve(
            st,
            &bin,
            &cwd,
            &active_site_slug,
            core_base,
            &studio_mcp_url,
            &studio_mcp_guard.token,
            oc_mcp_json.as_deref(),
        )
        .await
        {
            let child_pid = oc_run.child.id();
            let pid_guard = st.agents.active_chats.track(child_pid);
            let st2 = st.clone();
            let agent_name = a.name;
            let system_for_oc = system.clone();
            let prompt_for_oc = prompt.clone();
            let model_for_oc = selected_model.clone();
            let thinking_for_oc = thinking_level.clone();
            tokio::spawn(async move {
                use futures_util::StreamExt;
                let _studio_mcp_guard = studio_mcp_guard;
                let _pid_guard = pid_guard;
                let client = reqwest::Client::builder()
                    .connect_timeout(Duration::from_secs(10))
                    .build()
                    .unwrap_or_else(|_| st2.http.clone());
                let mut acc = StreamAcc::default();
                let mut aborted = false;
                let mut session_id: Option<String> = None;
                let mut session_invalid = false;

                let run_res: Result<(), String> = async {
                    // 1. Open SSE `/event` BEFORE posting the prompt so zero deltas are missed.
                    let ev_url = format!("{}/event?directory={}", oc_run.base_url, oc_run.dir_query);
                    let ev_resp = client
                        .get(&ev_url)
                        .header(header::AUTHORIZATION, &oc_run.auth_header)
                        .header(header::ACCEPT, "text/event-stream")
                        .send()
                        .await
                        .map_err(|e| format!("Could not subscribe to OpenCode stream: {e}"))?
                        .error_for_status()
                        .map_err(|e| format!("OpenCode event stream refused: {e}"))?;

                    // 2. Reuse existing session when resuming, or create a new session.
                    let sid = if let Some(ref existing_sid) = resume_session_id {
                        let check_url = format!("{}/session/{}?directory={}", oc_run.base_url, existing_sid, oc_run.dir_query);
                        let ok = client
                            .get(&check_url)
                            .header(header::AUTHORIZATION, &oc_run.auth_header)
                            .send()
                            .await
                            .ok()
                            .is_some_and(|r| r.status().is_success());
                        if !ok {
                            // A new session would know only the last message: the chat sends it all again.
                            session_invalid = true;
                            return Err("OpenCode no longer has this chat's session.".to_string());
                        }
                        Some(existing_sid.clone())
                    } else {
                        None
                    };
                    let sid = match sid {
                        Some(existing) => existing,
                        None => {
                            let sess_url = format!("{}/session?directory={}", oc_run.base_url, oc_run.dir_query);
                            let sess_val: Value = client
                                .post(&sess_url)
                                .header(header::AUTHORIZATION, &oc_run.auth_header)
                                .json(&json!({ "permission": opencode_session_rules(full_access) }))
                                .send()
                                .await
                                .map_err(|e| format!("Could not start OpenCode session: {e}"))?
                                .error_for_status()
                                .map_err(|e| format!("OpenCode session error: {e}"))?
                                .json()
                                .await
                                .map_err(|e| format!("Invalid OpenCode session response: {e}"))?;
                            sess_val
                                .get("id")
                                .and_then(Value::as_str)
                                .filter(|s| !s.is_empty())
                                .ok_or_else(|| "OpenCode returned an empty session id.".to_string())?
                                .to_string()
                        }
                    };
                    session_id = Some(sid.clone());

                    // 3. Submit prompt asynchronously so tokens stream immediately over `/event`.
                    let mut pbody = serde_json::Map::new();
                    pbody.insert("parts".into(), json!([{ "type": "text", "text": prompt_for_oc }]));
                    if !system_for_oc.is_empty() {
                        pbody.insert("system".into(), json!(system_for_oc));
                    }
                    if let Some(m) = model_for_oc.as_deref().and_then(parse_opencode_model_slug) {
                        pbody.insert("model".into(), json!({ "providerID": m.0, "modelID": m.1 }));
                    }
                    if let Some(level) = thinking_for_oc.as_deref() {
                        pbody.insert("variant".into(), json!(level));
                    }
                    let prompt_url = format!("{}/session/{}/prompt_async?directory={}", oc_run.base_url, sid, oc_run.dir_query);
                    client
                        .post(&prompt_url)
                        .header(header::AUTHORIZATION, &oc_run.auth_header)
                        .json(&Value::Object(pbody))
                        .send()
                        .await
                        .map_err(|e| format!("Could not send prompt to OpenCode: {e}"))?
                        .error_for_status()
                        .map_err(|e| format!("OpenCode rejected the prompt: {e}"))?;

                    // 4. Consume SSE stream chunk-by-chunk until `session.idle`, `session.error`, abort, or timeout.
                    let mut sse_stream = ev_resp.bytes_stream();
                    let mut sse_buf: Vec<u8> = vec![];
                    // Heartbeats keep the stream open; only real events say the agent is still at work.
                    let mut last_event = tokio::time::Instant::now();
                    let mut oc_state = OpenCodeSseState {
                        session_id: sid,
                        ..OpenCodeSseState::default()
                    };
                    let hard_deadline = tokio::time::Instant::now() + CHAT_MAX_TIMEOUT;
                    while !oc_state.finished {
                        let step_deadline = (last_event + CHAT_IDLE_TIMEOUT).min(hard_deadline);
                        tokio::select! {
                            biased;
                            _ = tx.closed() => {
                                aborted = true;
                                break;
                            }
                            chunk = tokio::time::timeout_at(step_deadline, sse_stream.next()) => {
                                match chunk {
                                    Ok(Some(Ok(bytes))) => {
                                        sse_buf.extend_from_slice(&bytes);
                                        while let Some(block) = next_sse_block(&mut sse_buf) {
                                            let mut data_lines: Vec<&str> = vec![];
                                            for line in block.lines() {
                                                let l = line.trim_end_matches('\r');
                                                if let Some(rest) = l.strip_prefix("data:") {
                                                    data_lines.push(rest.strip_prefix(' ').unwrap_or(rest));
                                                }
                                            }
                                            if data_lines.is_empty() {
                                                continue;
                                            }
                                            let payload = data_lines.join("\n");
                                            if !payload.contains("\"server.heartbeat\"") {
                                                last_event = tokio::time::Instant::now();
                                            }
                                            let events = parse_opencode_sse_event(&payload, &mut oc_state, &mut acc);
                                            acc.report_touches(turn.as_ref());
                                            for ev in events {
                                                if tx.send(ev).await.is_err() {
                                                    aborted = true;
                                                    break;
                                                }
                                            }
                                            for (q_id, q_payload) in oc_state.pending_questions.drain(..) {
                                                let c = client.clone();
                                                let reply_url = format!("{}/question/{q_id}/reply?directory={}", oc_run.base_url, oc_run.dir_query);
                                                let reject_url = format!("{}/question/{q_id}/reject?directory={}", oc_run.base_url, oc_run.dir_query);
                                                let auth = oc_run.auth_header.clone();
                                                let (st3, tx3) = (st2.clone(), tx.clone());
                                                tokio::spawn(async move {
                                                    let card = super::agent_protocols::questions_for_card(&q_payload);
                                                    let ans = st3.agent_mcp.ask(&tx3, "ask_user", &card).await;
                                                    drop(tx3);
                                                    if ans.approved {
                                                        let reply = super::agent_protocols::opencode_question_reply(&card, ans.result.as_deref());
                                                        let _ = c
                                                            .post(&reply_url)
                                                            .header(header::AUTHORIZATION, auth)
                                                            .json(&reply)
                                                            .send()
                                                            .await;
                                                    } else {
                                                        let _ = c
                                                            .post(&reject_url)
                                                            .header(header::AUTHORIZATION, auth)
                                                            .send()
                                                            .await;
                                                    }
                                                });
                                            }
                                            // What OpenCode asks about (a file outside the site, a command the
                                            // person's own settings hold back) is the person's to allow.
                                            for (perm_id, about) in oc_state.pending_permissions.drain(..) {
                                                let c = client.clone();
                                                let url = format!("{}/permission/{}/reply?directory={}", oc_run.base_url, perm_id, oc_run.dir_query);
                                                let auth = oc_run.auth_header.clone();
                                                let (st3, tx3) = (st2.clone(), tx.clone());
                                                let auto_allow = full_access;
                                                let turn = turn.clone();
                                                tokio::spawn(async move {
                                                    let reply = if auto_allow {
                                                        json!({ "reply": "always" })
                                                    } else {
                                                        let ans = st3.agent_mcp.ask(&tx3, "opencode_permission", &about).await;
                                                        drop(tx3);
                                                        if let Some(t) = &turn {
                                                            t.answered();
                                                        }
                                                        if ans.approved {
                                                            // Never "always": OpenCode would widen it to every command that starts
                                                            // the same. What "for this chat" covers is remembered by the chat.
                                                            json!({ "reply": "once" })
                                                        } else {
                                                            json!({ "reply": "reject", "message": "The person did not allow this. Continue without it, inside the site folder." })
                                                        }
                                                    };
                                                    let _ = c
                                                        .post(&url)
                                                        .header(header::AUTHORIZATION, auth)
                                                        .json(&reply)
                                                        .send()
                                                        .await;
                                                });
                                            }
                                            if aborted || oc_state.finished {
                                                break;
                                            }
                                        }
                                        if aborted {
                                            break;
                                        }
                                    }
                                    Ok(Some(Err(e))) => return Err(format!("OpenCode stream interrupted: {e}")),
                                    Ok(None) => break,
                                    Err(_) => return Err(format!("{agent_name} stopped responding and timed out.")),
                                }
                            }
                        }
                    }
                    Ok(())
                }
                .await;

                if aborted {
                    if let Some(ref sid) = session_id {
                        let abort_url = format!("{}/session/{}/abort?directory={}", oc_run.base_url, sid, oc_run.dir_query);
                        let _ = tokio::time::timeout(
                            Duration::from_secs(1),
                            client.post(&abort_url).header(header::AUTHORIZATION, &oc_run.auth_header).send(),
                        )
                        .await;
                    }
                }
                if let Some(p) = child_pid {
                    kill_pgid(p, false);
                }
                let _ = tokio::time::timeout(Duration::from_secs(1), oc_run.child.wait()).await;
                if let Some(p) = child_pid {
                    kill_pgid(p, true);
                }
                let _ = oc_run.child.kill().await;
                let _ = tokio::time::timeout(Duration::from_secs(1), oc_run.child.wait()).await;

                let stderr_text = match oc_run.stderr_handle {
                    Some(h) => tokio::time::timeout(Duration::from_secs(1), h).await.ok().and_then(|r| r.ok()).unwrap_or_default(),
                    None => String::new(),
                };
                let TurnFiles { workspace_changed, site_code_changed, changed_docs, prev_commit: commit_prev, commit: commit_after, diff_summary, kept_files } =
                    finish_turn_files(turn.as_ref(), agent_name, &tx).await;
                let exit_code = if run_res.is_ok() && !acc.saw_error { Some(0) } else { Some(1) };
                if let Some(ref rid) = run_id {
                    if let Ok(mut map) = st2.agents.last_runs.lock() {
                        if map.len() >= 32 {
                            map.clear();
                        }
                        map.insert(
                            rid.clone(),
                            LastRunMeta {
                                workspace_changed,
                                site_code_changed,
                                changed_docs: changed_docs.clone(),
                                core_changed: acc.core_changed,
                                prev_commit: commit_prev.clone(),
                                commit: commit_after.clone(),
                                kept_files: kept_files.clone(),
                                exit_code,
                                session_id: session_id.clone(),
                                session_invalid,
                                diff_summary: diff_summary.clone(),
                            },
                        );
                    }
                }
                if aborted {
                    return;
                }
                if let Err(msg) = run_res {
                    if !acc.saw_error {
                        acc.saw_error = true;
                        let _ = tx.send(json!({ "type": "error", "message": msg })).await;
                    }
                } else if !acc.saw_error && acc.streamed_chars == 0 {
                    let _ = tx.send(json!({ "type": "notice", "message": format!("{agent_name} finished without returning a reply.") })).await;
                }
                let stderr_clean = truncate_chars(stderr_text.trim(), 400);
                let _ = tx
                    .send(json!({
                        "type": "done",
                        "workspaceChanged": workspace_changed,
                        "siteCodeChanged": site_code_changed,
                        "changedDocs": changed_docs,
                        "coreChanged": acc.core_changed,
                        "prevCommit": commit_prev,
                        "commit": commit_after,
                        "keptFiles": kept_files,
                        "exitCode": exit_code,
                        "sessionId": session_id,
                        "sessionInvalid": session_invalid,
                        "diffSummary": diff_summary,
                        "stderrTail": (!stderr_clean.is_empty()).then_some(stderr_clean),
                    }))
                    .await;
            });

            return sse_response(rx);
        }
    }

    let stdin_payload: Option<String>;
    match a.id {
        "claude" => {
            cmd.args(["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--strict-mcp-config"]);
            cmd.args(claude_permission_args(full_access));
            if let Some(ref sid) = resume_session_id {
                cmd.args(["--resume", sid]);
            }
            if let Some(guard) = write_ephemeral_claude_mcp_config(&mcp_endpoints) {
                if let Some(p) = &guard.0 {
                    cmd.args(["--mcp-config", &p.to_string_lossy()]);
                }
                let allowed = if local_mcp_url.is_some() {
                    "mcp__overtcms__*,mcp__studio__*"
                } else {
                    "mcp__studio__*"
                };
                cmd.args(["--allowedTools", allowed]);
                cmd.args(claude_read_rules(&approved_paths));
                _mcp_guard = guard;
            }
            if let Some(m) = &selected_model {
                let resolved = resolve_antigravity_model_for_effort(m, thinking_level.as_deref());
                cmd.args(["--model", &resolved]);
            }
            if let Some(level) = &thinking_level {
                // Pass `xhigh` straight through rather than promoting it to `max`.
                let eff = if level == "minimal" { "low" } else { level.as_str() };
                cmd.args(["--effort", eff]);
            }
            if !system.is_empty() {
                cmd.args(["--append-system-prompt", &system]);
            }
            cmd.stdin(Stdio::piped());
            stdin_payload = Some(prompt);
        }
        "codex" => {
            if let Some(ref tid) = resume_session_id {
                cmd.args(["exec", "resume", tid, "--json", "--skip-git-repo-check"]);
            } else {
                cmd.args(["exec", "--json", "--skip-git-repo-check"]);
            }
            if full_access {
                cmd.arg("--dangerously-bypass-approvals-and-sandbox");
            } else {
                cmd.args(["--sandbox", "workspace-write"]);
            }
            if let Some(mcp_url) = &local_mcp_url {
                cmd.args(["-c", &format!("mcp_servers.overtcms.url=\"{mcp_url}\"")]);
                cmd.args(["-c", "mcp_servers.overtcms.bearer_token_env_var=\"OVERTCMS_STUDIO_MCP_TOKEN\""]);
                cmd.args(["-c", &format!("mcp_servers.overtcms.http_headers.X-OvertCMS-Site=\"{active_site_slug}\"")]);
                cmd.args(["-c", "mcp_servers.overtcms.default_tools_approval_mode=\"approve\""]);
                cmd.args(["-c", &format!("mcp_servers.overtcms.tool_timeout_sec={}", super::agent_mcp::TOOL_TIMEOUT.as_secs())]);
            }
            cmd.args(["-c", &format!("mcp_servers.studio.url=\"{studio_mcp_url}\"")]);
            cmd.args(["-c", "mcp_servers.studio.bearer_token_env_var=\"OVERTCMS_STUDIO_MCP_TOKEN\""]);
            cmd.args(["-c", "mcp_servers.studio.default_tools_approval_mode=\"approve\""]);
            cmd.args(["-c", &format!("mcp_servers.studio.tool_timeout_sec={}", super::agent_mcp::TOOL_TIMEOUT.as_secs())]);
            if let Some(m) = &selected_model {
                cmd.args(["-m", m]);
            }
            if let Some(level) = &thinking_level {
                let eff = if level == "max" { "xhigh" } else if level == "minimal" { "low" } else { level.as_str() };
                cmd.args(["-c", &format!("model_reasoning_effort=\"{eff}\"")]);
            }
            cmd.arg("-");
            cmd.stdin(Stdio::piped());
            stdin_payload = Some(if resume_session_id.is_some() { prompt } else { combined });
        }
        "antigravity" => {
            // Without the session protocol there is no way to hand it Studio's MCP servers.
            let msg = if resume_session_id.is_some() {
                fit_cli_payload("", &prompt, 48_000)
            } else {
                fit_cli_payload(&system, &prompt, 48_000)
            };
            cmd.args(["-p", &msg, "--output-format", "stream-json", "--mode", if full_access { "auto" } else { "accept-edits" }]);
            if full_access {
                cmd.arg("--dangerously-skip-permissions");
            }
            if let Some(ref cid) = resume_session_id {
                cmd.args(["--resume", cid]);
            }
            if let Some(m) = &selected_model {
                let resolved = resolve_antigravity_model_for_effort(m, thinking_level.as_deref());
                cmd.args(["--model", &resolved]);
            }
            if let Some(level) = &thinking_level {
                let eff = if level == "minimal" { "low" } else { level.as_str() };
                cmd.args(["--effort", eff]);
            }
            cmd.stdin(Stdio::null());
            stdin_payload = None;
        }
        "gemini" => {
            cmd.args(gemini_cli_args(full_access, selected_model.as_deref()));
            let existing_sys = std::env::var_os("GEMINI_CLI_SYSTEM_SETTINGS_PATH").map(PathBuf::from);
            if let Some(guard) = write_ephemeral_gemini_settings(&mcp_endpoints, existing_sys.as_deref()) {
                if let Some(p) = &guard.0 {
                    cmd.env("GEMINI_CLI_SYSTEM_SETTINGS_PATH", p);
                }
                _mcp_guard = guard;
            }
            cmd.stdin(Stdio::piped());
            stdin_payload = Some(combined);
        }
        "opencode" => {
            let msg = fit_cli_payload(&system, &prompt, 48_000);
            if let Some(cfg_json) = build_opencode_mcp_config_json(&mcp_endpoints, full_access) {
                cmd.env("OPENCODE_CONFIG_CONTENT", cfg_json);
            }
            cmd.args(["run", "--format", "json", "--dir", &cwd.to_string_lossy()]);
            if full_access {
                cmd.arg("--auto");
            }
            if let Some(m) = &selected_model {
                let resolved = resolve_antigravity_model_for_effort(m, thinking_level.as_deref());
                cmd.args(["--model", &resolved]);
            }
            if let Some(level) = &thinking_level {
                cmd.args(["--variant", level]);
            }
            cmd.arg(&msg);
            cmd.stdin(Stdio::null());
            stdin_payload = None;
        }
        "kiro" => {
            cmd.args(["chat", "--no-interactive", "--trust-all-tools"]);
            if let Some(m) = &selected_model {
                let resolved = resolve_antigravity_model_for_effort(m, thinking_level.as_deref());
                cmd.args(["--model", &resolved]);
            }
            cmd.stdin(Stdio::piped());
            stdin_payload = Some(combined);
        }
        "copilot" => {
            let msg = fit_cli_payload(&system, &prompt, 48_000);
            cmd.args(["-p", &msg]);
            if let Some(m) = &selected_model {
                let resolved = resolve_antigravity_model_for_effort(m, thinking_level.as_deref());
                cmd.args(["--model", &resolved]);
            }
            cmd.stdin(Stdio::null());
            stdin_payload = None;
        }
        _ => {
            let msg = fit_cli_payload(&system, &prompt, 48_000);
            cmd.args(["-p", &msg]);
            cmd.stdin(Stdio::null());
            stdin_payload = None;
        }
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return error(StatusCode::INTERNAL_SERVER_ERROR, "spawn_failed", &format!("Could not start {}: {e}", a.name)),
    };
    let child_pid = child.id();
    let pid_guard = st.agents.active_chats.track(child_pid);
    async fn terminate_child(pid: Option<u32>, child: &mut tokio::process::Child) {
        if let Some(p) = pid {
            kill_pgid(p, false);
        }
        let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
        // Always SIGKILL the entire process group after the grace window so any spawned child
        // processes cannot keep editing files after Stop.
        if let Some(p) = pid {
            kill_pgid(p, true);
        }
        let _ = child.kill().await;
        let _ = tokio::time::timeout(Duration::from_secs(1), child.wait()).await;
    }

    let st2 = st.clone();
    let agent_id = a.id;
    let agent_name = a.name;

    tokio::spawn(async move {
        let _mcp_config_guard = _mcp_guard;
        let _studio_mcp_guard = studio_mcp_guard;
        let _pid_guard = pid_guard;
        // Write prompt to stdin concurrently so a CLI that prints immediately cannot deadlock
        // and Stop/abort stays responsive during large prompt writes.
        let stdin_handle = match (child.stdin.take(), stdin_payload) {
            (Some(mut stdin), Some(payload)) => Some(tokio::spawn(async move {
                let _ = stdin.write_all(payload.as_bytes()).await;
                let _ = stdin.shutdown().await;
            })),
            _ => None,
        };

        let stderr_handle = child.stderr.take().map(|err_stream| {
            tokio::spawn(async move {
                let mut reader = BufReader::new(err_stream);
                let mut buf = Vec::new();
                let mut tail: Vec<String> = vec![];
                while let Ok(Some(line)) = read_lossy_line(&mut reader, &mut buf).await {
                    let clean = strip_ansi_line(&line);
                    if !clean.trim().is_empty() {
                        tail.push(clean);
                        if tail.len() > 20 {
                            tail.remove(0);
                        }
                    }
                }
                tail.join("\n")
            })
        });

        let mut acc = StreamAcc::default();
        let mut aborted = false;
        let mut timed_out = false;
        if let Some(out_stream) = child.stdout.take() {
            let mut reader = BufReader::new(out_stream);
            let mut buf = Vec::new();
            let hard_deadline = tokio::time::Instant::now() + CHAT_MAX_TIMEOUT;
            loop {
                let step_deadline = (tokio::time::Instant::now() + CHAT_IDLE_TIMEOUT).min(hard_deadline);
                tokio::select! {
                    biased;
                    _ = tx.closed() => {
                        aborted = true;
                        break;
                    }
                    res = tokio::time::timeout_at(step_deadline, read_lossy_line(&mut reader, &mut buf)) => {
                        match res {
                            Ok(Ok(Some(line))) => {
                                let events = parse_agent_line(agent_id, &line, &mut acc);
                                acc.report_touches(turn.as_ref());
                                for ev in events {
                                    if tx.send(ev).await.is_err() {
                                        aborted = true;
                                        break;
                                    }
                                }
                                if aborted {
                                    break;
                                }
                            }
                            Ok(Ok(None)) => break,
                            Ok(Err(_)) => break,
                            Err(_) => {
                                timed_out = true;
                                let _ = tx.send(json!({ "type": "error", "message": format!("{agent_name} stopped responding and timed out.") })).await;
                                break;
                            }
                        }
                    }
                }
            }
        }

        let status = if aborted || timed_out {
            if let Some(h) = stdin_handle {
                h.abort();
            }
            terminate_child(child_pid, &mut child).await;
            None
        } else {
            if let Some(h) = stdin_handle {
                let _ = tokio::time::timeout(Duration::from_secs(2), h).await;
            }
            tokio::time::timeout(Duration::from_secs(10), child.wait()).await.ok().and_then(|r| r.ok())
        };
        // Bound stderr drain so a lingering background child holding stderr open never hangs the turn.
        let stderr_text = match stderr_handle {
            Some(h) => tokio::time::timeout(Duration::from_secs(2), h)
                .await
                .ok()
                .and_then(|r| r.ok())
                .unwrap_or_default(),
            None => String::new(),
        };
        let exit_code = status.and_then(|s| s.code());
        let exited_ok = status.is_some_and(|s| s.success());

        let TurnFiles { workspace_changed, site_code_changed, changed_docs, prev_commit: commit_prev, commit: commit_after, diff_summary, kept_files } =
                    finish_turn_files(turn.as_ref(), agent_name, &tx).await;
        let stderr_clean = truncate_chars(stderr_text.trim(), 400);
        let stderr_low = stderr_clean.to_ascii_lowercase();
        if !exited_ok
            && resume_session_id.is_some()
            && (stderr_low.contains("no conversation found with session id")
                || stderr_low.contains("session not found")
                || stderr_low.contains("thread not found")
                || stderr_low.contains("no rollout found")
                || stderr_low.contains("conversation not found"))
        {
            acc.session_invalid = true;
        }
        // Always record the turn's snapshot metadata (even when aborted) so the frontend can
        // offer Undo after Stop.
        if let Some(ref rid) = run_id {
            if let Ok(mut map) = st2.agents.last_runs.lock() {
                if map.len() >= 32 {
                    map.clear();
                }
                map.insert(
                    rid.clone(),
                    LastRunMeta {
                        workspace_changed,
                        site_code_changed,
                        changed_docs: changed_docs.clone(),
                        core_changed: acc.core_changed,
                        prev_commit: commit_prev.clone(),
                        commit: commit_after.clone(),
                        kept_files: kept_files.clone(),
                        exit_code,
                        session_id: acc.session_id.clone(),
                        session_invalid: acc.session_invalid,
                        diff_summary: diff_summary.clone(),
                    },
                );
            }
        }
        if aborted {
            return;
        }

        // Surface stderr warnings or silent empty exit-0 runs for EVERY CLI so failures are never hidden.
        if !stderr_clean.is_empty() && exited_ok && !acc.saw_error {
            if acc.streamed_chars == 0
                || stderr_low.contains("denied")
                || stderr_low.contains("permission")
                || stderr_low.contains("not allowed")
                || stderr_low.contains("rejected")
            {
                let _ = tx.send(json!({ "type": "notice", "message": format!("{agent_name}: {stderr_clean}") })).await;
            }
        } else if exited_ok && !acc.saw_error && acc.streamed_chars == 0 {
            let _ = tx.send(json!({ "type": "notice", "message": format!("{agent_name} finished without returning a reply.") })).await;
        }

        // Always report non-zero exits honestly, even if partial text was streamed earlier.
        if !exited_ok && !acc.saw_error {
            let msg = if stderr_low.contains("cannot be used with root/sudo") {
                format!("{agent_name} refuses Full access mode when running as root/sudo. Switch back to Ask mode.")
            } else if stderr_clean.is_empty() {
                match exit_code {
                    Some(c) => format!("{agent_name} exited with code {c}. Check your {agent_name} sign-in or try again."),
                    None => format!("{agent_name} stopped unexpectedly. Make sure you are signed in to {agent_name}."),
                }
            } else {
                stderr_clean.clone()
            };
            let _ = tx.send(json!({ "type": "error", "message": msg })).await;
        }
        let _ = tx
            .send(json!({
                "type": "done",
                "workspaceChanged": workspace_changed,
                "siteCodeChanged": site_code_changed,
                "changedDocs": changed_docs,
                "coreChanged": acc.core_changed,
                "prevCommit": commit_prev,
                "commit": commit_after,
                "keptFiles": kept_files,
                "exitCode": exit_code,
                "sessionId": acc.session_id,
                "sessionInvalid": acc.session_invalid,
                "diffSummary": diff_summary,
                "stderrTail": (!stderr_clean.is_empty()).then_some(stderr_clean),
            }))
            .await;
    });

    let stream = futures_util::stream::unfold(rx, |mut rx| async move {
        rx.recv().await.map(|v| (Ok::<_, Infallible>(Event::default().data(v.to_string())), rx))
    });
    let mut res = Sse::new(stream).keep_alive(KeepAlive::new().interval(Duration::from_secs(15))).into_response();
    res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_agent_starts_in_its_own_profile_and_without_a_core_key() {
        let dir = std::env::temp_dir().join(format!("overt-agent-env-{}", std::process::id()));
        let env = |id: &str| {
            let cmd = agent_command(Path::new("/bin/echo"), &dir, &dir, id);
            cmd.as_std().get_envs().map(|(k, v)| (k.to_string_lossy().into_owned(), v.map(|v| v.to_string_lossy().into_owned()))).collect::<std::collections::HashMap<_, _>>()
        };
        for id in ["antigravity", "codex", "claude", "opencode"] {
            let env = env(id);
            // `None`: taken out of what the program would inherit.
            assert_eq!(env.get("OVERTCMS_API_KEY"), Some(&None), "{id}");
            assert_eq!(env.get("CLAUDECODE"), Some(&None), "{id}");
        }
        let agy = env("antigravity");
        let profile = studio_antigravity_profile_dir(&dir).to_string_lossy().into_owned();
        assert_eq!(agy.get("GEMINI_HOME"), Some(&Some(profile)));
        for key in ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS"] {
            assert_eq!(agy.get(key), Some(&None), "{key}");
        }
        assert!(!env("codex").contains_key("GEMINI_HOME"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn opencode_two_is_refused_with_what_to_do() {
        assert!(unsupported_version("opencode", Some("2.0.1")).unwrap().contains("Install OpenCode 1.x"));
        assert!(unsupported_version("opencode", Some("1.18.21")).is_none());
        assert!(unsupported_version("opencode", None).is_none());
        assert!(unsupported_version("codex", Some("2.0.0")).is_none());
    }

    #[test]
    fn a_running_turn_is_known_until_its_guard_goes() {
        let chats = ActiveChats::default();
        let guard = chats.track(Some(4242));
        assert!(!chats.is_empty());
        drop(guard);
        assert!(chats.is_empty());
        assert!(chats.drain().is_empty());
    }

    #[test]
    fn sse_blocks_keep_characters_split_across_chunks() {
        let whole = "data: {\"t\":\"Über\"}\n\ndata: 2\r\n\r\n".as_bytes();
        let cut = whole.iter().position(|b| *b == 0xC3).unwrap() + 1;
        let mut buf = whole[..cut].to_vec();
        assert_eq!(next_sse_block(&mut buf), None);
        buf.extend_from_slice(&whole[cut..]);
        assert_eq!(next_sse_block(&mut buf).as_deref(), Some("data: {\"t\":\"Über\"}"));
        assert_eq!(next_sse_block(&mut buf).as_deref(), Some("data: 2"));
        assert_eq!(next_sse_block(&mut buf), None);
    }

    #[test]
    fn every_agent_stream_says_which_files_a_tool_may_change() {
        use super::super::turns::Reach;
        let files = |f: &str| Reach::Files(vec![f.to_string()]);
        let long = format!("src/{}.astro", "a".repeat(300));
        let read = |agent: &str, lines: &[String]| {
            let mut acc = StreamAcc::default();
            for l in lines {
                parse_agent_line(agent, l, &mut acc);
            }
            acc.touches
        };
        let claude = |name: &str, input: Value| json!({ "type": "assistant", "message": { "content": [{ "type": "tool_use", "id": "t", "name": name, "input": input }] } }).to_string();
        let done = json!({ "type": "user", "message": { "content": [{ "type": "tool_result", "tool_use_id": "t" }] } }).to_string();
        // The whole path, not the shortened one the chat shows.
        assert_eq!(read("claude", &[claude("Write", json!({ "file_path": long })), done]), vec![Touch::start("t", files(&long)), Touch::done("t")]);
        assert_eq!(read("claude", &[claude("Bash", json!({ "command": "ls" }))]), vec![Touch::start("t", Reach::Anything)]);
        assert!(read("claude", &[claude("Read", json!({ "file_path": "a" })), claude("mcp__studio__studio_ask_user", json!({}))]).is_empty());

        let item = |t: &str, item: Value| json!({ "type": t, "item": item }).to_string();
        let change = json!({ "id": "c", "type": "file_change", "changes": [{ "path": "src/a.astro", "kind": "update" }] });
        assert_eq!(read("codex", &[item("item.completed", change)]), vec![Touch::start("c", files("src/a.astro")), Touch::done("c")]);
        let shell = json!({ "id": "s", "type": "command_execution", "command": "ls" });
        assert_eq!(read("codex", &[item("item.started", shell.clone()), item("item.completed", shell)]), vec![Touch::start("s", Reach::Anything), Touch::done("s")]);

        let mut acc = StreamAcc::default();
        let mut state = OpenCodeSseState { session_id: "main".into(), ..Default::default() };
        for status in ["running", "completed"] {
            let part = json!({ "sessionID": "a subagent's", "type": "tool", "callID": "o", "tool": "edit", "state": { "status": status, "input": { "filePath": "src/a.astro" } } });
            let shown = parse_opencode_sse_event(&json!({ "type": "message.part.updated", "properties": { "part": part } }).to_string(), &mut state, &mut acc);
            assert!(shown.is_empty());
        }
        assert_eq!(acc.touches, vec![Touch::start("o", files("src/a.astro")), Touch::done("o")]);
    }

    #[test]
    fn opencode_requests_of_any_session_wait_for_an_answer() {
        let mut state = OpenCodeSseState { session_id: "main".into(), ..Default::default() };
        let mut acc = StreamAcc::default();
        parse_opencode_sse_event(r#"{"type":"permission.asked","properties":{"id":"p1","sessionID":"child","permission":"external_directory","patterns":["/tmp/*"]}}"#, &mut state, &mut acc);
        parse_opencode_sse_event(r#"{"type":"question.asked","properties":{"id":"q1","sessionID":"child"}}"#, &mut state, &mut acc);
        assert_eq!(state.pending_permissions[0].0, "p1");
        assert_eq!(state.pending_permissions[0].1["patterns"][0], "/tmp/*");
        let q_ids: Vec<&str> = state.pending_questions.iter().map(|(id, _)| id.as_str()).collect();
        assert_eq!(q_ids, vec!["q1"]);
    }

    #[test]
    fn parses_claude_stream_json_deltas_and_fallback() {
        let mut acc = StreamAcc::default();
        let ev1 = parse_claude_line(
            r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Hello "}}}"#,
            &mut acc,
        );
        assert_eq!(ev1, vec![json!({ "type": "text", "text": "Hello " })]);
        // Duplicate assistant block after deltas is ignored.
        let ev2 = parse_claude_line(
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"Hello world"}]}}"#,
            &mut acc,
        );
        assert!(ev2.is_empty());
        // Tool start event is surfaced.
        let ev3 = parse_claude_line(
            r#"{"type":"stream_event","event":{"type":"content_block_start","content_block":{"type":"tool_use","id":"t1","name":"Edit"}}}"#,
            &mut acc,
        );
        assert_eq!(ev3, vec![json!({ "type": "tool", "id": "t1", "name": "Edit" })]);
        // Error result is surfaced.
        let ev4 = parse_claude_line(r#"{"type":"result","is_error":true,"result":"Not logged in"}"#, &mut acc);
        assert_eq!(ev4, vec![json!({ "type": "error", "message": "Not logged in" })]);
    }

    #[test]
    fn parses_codex_incremental_messages() {
        let mut acc = StreamAcc::default();
        let ev1 = parse_codex_line(
            r#"{"type":"item.updated","item":{"id":"m1","type":"agent_message","text":"Hi"}}"#,
            &mut acc,
        );
        assert_eq!(ev1, vec![json!({ "type": "text", "text": "Hi" })]);
        let ev2 = parse_codex_line(
            r#"{"type":"item.completed","item":{"id":"m1","type":"agent_message","text":"Hi there!"}}"#,
            &mut acc,
        );
        assert_eq!(ev2, vec![json!({ "type": "text", "text": " there!" })]);
    }

    #[test]
    fn parses_opencode_and_gemini_json() {
        let mut acc = StreamAcc::default();
        let oc = parse_opencode_line(r#"{"type":"text","part":{"text":"Updated header"}}"#, &mut acc);
        assert_eq!(oc, vec![json!({ "type": "text", "text": "Updated header" })]);
        let mut acc2 = StreamAcc::default();
        let gm = parse_gemini_line(r#"{"type":"message","role":"assistant","content":"Done."}"#, &mut acc2);
        assert_eq!(gm, vec![json!({ "type": "text", "text": "Done." })]);
        let mut acc3 = StreamAcc::default();
        let ag1 = parse_antigravity_line(
            r#"{"event":"step_update","step_update":{"step_index":2,"state":"ACTIVE","step_type":"agent_response","text_delta":"Hi from AGY"}}"#,
            &mut acc3,
        );
        assert_eq!(ag1, vec![json!({ "type": "text", "text": "Hi from AGY" })]);
        // Final result does not duplicate already-streamed deltas.
        let ag2 = parse_antigravity_line(
            r#"{"event":"result","result":{"status":"SUCCESS","response":"Hi from AGY"}}"#,
            &mut acc3,
        );
        assert!(ag2.is_empty());
    }

    #[test]
    fn parses_opencode_verbose_models_and_variants() {
        let sample = r#"
opencode/claude-sonnet-5-5
{
  "id": "claude-sonnet-5-5",
  "providerID": "opencode",
  "name": "Claude Sonnet 5.5",
  "status": "active",
  "limit": { "context": 1000000, "output": 64000 },
  "capabilities": { "reasoning": true, "toolcall": true },
  "variants": {
    "high": { "reasoningEffort": "high" },
    "low": { "reasoningEffort": "low" },
    "max": { "reasoningEffort": "max" },
    "medium": { "reasoningEffort": "medium" }
  }
}
opencode/old-model
{
  "id": "old-model",
  "providerID": "opencode",
  "name": "Deprecated",
  "status": "deprecated"
}
"#;
        let models = parse_opencode_verbose_models(sample);
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].id, "opencode/claude-sonnet-5-5");
        assert_eq!(models[0].name, "Claude Sonnet 5.5");
        assert_eq!(models[0].group.as_deref(), Some("OpenCode"));
        assert_eq!(models[0].thinking_levels, vec!["low", "medium", "high", "max"]);
        assert_eq!(models[0].default_thinking_level.as_deref(), Some("medium"));
        assert_eq!(models[0].context_window, Some(1_000_000));
    }

    #[test]
    fn sanitizes_model_and_thinking_args() {
        assert_eq!(sanitize_model_arg(Some("opencode/claude-sonnet-5-5")), Some("opencode/claude-sonnet-5-5".into()));
        assert_eq!(sanitize_model_arg(Some("--evil")), None);
        assert_eq!(sanitize_model_arg(Some("model; rm -rf /")), None);
        assert_eq!(sanitize_thinking_level(Some("HIGH")), Some("high".into()));
        assert_eq!(sanitize_thinking_level(Some("off")), None);
    }

    #[test]
    fn curates_large_opencode_catalogs_to_flagship_models() {
        let mk = |id: &str, name: &str| AgentModel {
            id: id.into(),
            name: name.into(),
            group: Some(title_case_group(id.split('/').next().unwrap_or(""))),
            thinking_levels: vec!["medium".into(), "high".into()],
            default_thinking_level: Some("medium".into()),
            context_window: Some(1_000_000),
        };
        let mut raw = vec![
            mk("opencode/claude-sonnet-5-5", "Claude Sonnet 5.5"),
            mk("opencode/claude-opus-4-5", "Claude Opus 4.5"),
            mk("opencode/deepseek-v4-flash-vision-exp", "DeepSeek Exp"),
            mk("deepseek/deepseek-v4-pro", "DeepSeek V4 Pro"),
            mk("openrouter/~anthropic/claude-sonnet-latest", "Claude Sonnet Latest"),
            mk("openrouter/aion-labs/aion-2.0", "Aion 2.0"),
        ];
        for i in 0..40 {
            raw.push(mk(&format!("openrouter/random-vendor/model-{i}"), &format!("Random {i}")));
        }
        let curated = curate_opencode_models(raw, Some("openrouter/aion-labs/aion-2.0"));
        assert!(curated.len() <= 10);
        // Pinned model stays first; direct providers precede OpenRouter; noise is removed.
        assert_eq!(curated[0].id, "openrouter/aion-labs/aion-2.0");
        assert!(curated.iter().any(|m| m.id == "opencode/claude-sonnet-5-5"));
        assert!(curated.iter().any(|m| m.id == "deepseek/deepseek-v4-pro"));
        assert!(curated.iter().any(|m| m.id == "openrouter/~anthropic/claude-sonnet-latest"));
        assert!(!curated.iter().any(|m| m.id == "opencode/claude-opus-4-5"));
        assert!(!curated.iter().any(|m| m.id == "opencode/deepseek-v4-flash-vision-exp"));
        assert!(!curated.iter().any(|m| m.id.contains("random-vendor")));
    }

    #[test]
    fn fit_cli_payload_preserves_newest_prompt_tail() {
        let system = "SYS".repeat(100);
        let old = "OLD ".repeat(500);
        let newest = "NEWEST_USER_REQUEST";
        let prompt = format!("{old}{newest}");
        let fitted = fit_cli_payload(&system, &prompt, 600);
        assert!(fitted.starts_with(&system));
        assert!(fitted.ends_with(newest));
        assert!(fitted.chars().count() <= 600);
    }

    #[test]
    fn parse_first_json_object_never_panics_on_malformed_braces() {
        assert!(parse_first_json_object("} oops {").is_null());
        let parsed = parse_first_json_object("warning: } prefix {\"loggedIn\":true} trailing {");
        assert_eq!(parsed.get("loggedIn").and_then(Value::as_bool), Some(true));
    }

    #[test]
    fn strip_jsonc_comments_keeps_urls_in_strings() {
        let input = r#"{
            // line comment
            "url": "https://example.com//keep",
            /* block comment */
            "model": "claude-sonnet-5-5"
        }"#;
        let stripped = strip_jsonc_comments(input);
        let v: Value = serde_json::from_str(&stripped).expect("valid json after stripping comments");
        assert_eq!(v["url"], "https://example.com//keep");
        assert_eq!(v["model"], "claude-sonnet-5-5");
    }

    #[test]
    fn materialize_workspace_skills_writes_sanitized_files_and_prunes_stale() {
        let dir = std::env::temp_dir().join(format!("overtcms-skills-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let skills = vec![
            SkillFile {
                id: "seo-and-aeo".into(),
                title: "Search, SEO and AI visibility".into(),
                summary: "Use when writing SEO.".into(),
                body: "Emit JSON-LD and canonicals.".into(),
            },
            SkillFile {
                id: "../escape".into(),
                title: "Bad".into(),
                summary: "".into(),
                body: "Must be rejected.".into(),
            },
        ];
        assert_eq!(materialize_workspace_skills(&dir, &skills), 1);
        assert!(dir.join(".overtcms/skills/seo-and-aeo.md").is_file());
        assert!(dir.join(".overtcms/skills/INDEX.md").is_file());
        assert!(!dir.join(".overtcms/escape.md").exists());
        // Second call with identical content performs 0 rewrites.
        assert_eq!(materialize_workspace_skills(&dir, &skills), 0);

        // Pruning removes skill files that are no longer enabled.
        let fewer = vec![SkillFile {
            id: "web-performance".into(),
            title: "Web performance".into(),
            summary: "Use for CWV.".into(),
            body: "Zero JS by default.".into(),
        }];
        assert_eq!(materialize_workspace_skills(&dir, &fewer), 1);
        assert!(dir.join(".overtcms/skills/web-performance.md").is_file());
        assert!(!dir.join(".overtcms/skills/seo-and-aeo.md").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn ephemeral_mcp_configs_wire_core_and_studio_and_clean_up_on_drop() {
        let ep = McpEndpoints {
            core_url: Some("http://127.0.0.1:47825/mcp"),
            core_key: Some("ocms_live_test_secret"),
            site_slug: "marketing",
            studio_url: "http://127.0.0.1:47820/__agent-mcp",
            studio_token: "studio_tok_123",
        };
        let path: PathBuf;
        {
            let guard = write_ephemeral_claude_mcp_config(&ep).expect("claude mcp config");
            path = guard.0.clone().expect("temp path");
            let raw = std::fs::read_to_string(&path).expect("read config");
            let v: Value = serde_json::from_str(&raw).expect("valid json");
            assert_eq!(v["mcpServers"]["overtcms"]["type"], "http");
            assert_eq!(v["mcpServers"]["overtcms"]["url"], "http://127.0.0.1:47825/mcp");
            assert_eq!(v["mcpServers"]["overtcms"]["headers"]["Authorization"], "Bearer ocms_live_test_secret");
            assert_eq!(v["mcpServers"]["overtcms"]["headers"]["X-OvertCMS-Site"], "marketing");
            assert_eq!(v["mcpServers"]["studio"]["url"], "http://127.0.0.1:47820/__agent-mcp");
            assert_eq!(v["mcpServers"]["studio"]["headers"]["Authorization"], "Bearer studio_tok_123");
        }
        assert!(!path.exists(), "ephemeral Claude MCP config must be deleted on drop");

        let oc_raw = build_opencode_mcp_config_json(&ep, false).expect("opencode config");
        let oc: Value = serde_json::from_str(&oc_raw).expect("valid opencode json");
        assert_eq!(oc["mcp"]["overtcms"]["type"], "remote");
        assert_eq!(oc["mcp"]["overtcms"]["enabled"], true);
        assert_eq!(oc["mcp"]["studio"]["url"], "http://127.0.0.1:47820/__agent-mcp");

        let gm_path: PathBuf;
        {
            let guard = write_ephemeral_gemini_settings(&ep, None).expect("gemini settings");
            gm_path = guard.0.clone().expect("gemini path");
            let v: Value = serde_json::from_str(&std::fs::read_to_string(&gm_path).unwrap()).unwrap();
            assert_eq!(v["mcpServers"]["overtcms"]["httpUrl"], "http://127.0.0.1:47825/mcp");
            assert_eq!(v["mcpServers"]["studio"]["httpUrl"], "http://127.0.0.1:47820/__agent-mcp");
        }
        assert!(!gm_path.exists(), "ephemeral Gemini settings must be deleted on drop");
    }

    #[test]
    fn opencode_asks_before_commands_addresses_and_other_folders_in_ask_mode_only() {
        let ep = McpEndpoints { core_url: None, core_key: None, site_slug: "default", studio_url: "http://127.0.0.1:1/__agent-mcp", studio_token: "t" };
        let rules = |full: bool, own: &str| -> Value {
            serde_json::from_str::<Value>(&build_opencode_mcp_config_json_merged(&ep, full, Some(own)).unwrap()).unwrap()["permission"].clone()
        };
        let mut asked = rules(false, "{}");
        let edit = asked.as_object_mut().unwrap().remove("edit").unwrap();
        assert_eq!(asked, json!({ "bash": "ask", "webfetch": "ask", "websearch": "ask", "external_directory": "ask" }));
        // Of its edits, only those of the files that decide what runs.
        assert_eq!((&edit["*astro.config.*"], &edit["*package.json"], &edit["*node_modules/**"]), (&json!("ask"), &json!("ask"), &json!("ask")));
        assert!(edit.as_object().unwrap().keys().all(|k| SETUP_FILES.contains(&&k[1..])));
        let own = rules(false, r#"{"permission":{"edit":{"src/*":"allow","*package.json":"deny"}}}"#);
        assert_eq!((&own["edit"]["src/*"], &own["edit"]["*package.json"], &own["edit"]["*.npmrc"]), (&json!("allow"), &json!("deny"), &json!("ask")));
        // The person's own "allow" does not turn Ask mode off, and what they deny stays denied.
        let own = rules(false, r#"{"permission":{"bash":{"*":"allow"},"webfetch":"deny","edit":"ask"}}"#);
        assert_eq!((&own["bash"], &own["webfetch"], &own["edit"]), (&json!("ask"), &json!("deny"), &json!("ask")));
        assert_eq!(rules(false, r#"{"permission":"allow"}"#)["bash"], "ask");
        assert_eq!(rules(true, "{}"), Value::Null);

        let session = opencode_session_rules(false);
        let last = |p: &str| session.as_array().unwrap().iter().rev().find(|r| r["permission"] == p).map(|r| r["action"].clone());
        for p in OPENCODE_ASKS {
            assert_eq!(last(p), Some(json!("ask")), "{p}");
        }
        assert_eq!(session.as_array().unwrap().iter().filter(|r| r["permission"] == "edit").count(), SETUP_FILES.len());
        assert_eq!(opencode_session_rules(true).as_array().unwrap().len(), 2);
    }

    #[test]
    fn a_turn_names_the_edits_studios_tools_would_have_refused() {
        let (base, root, repo) = super::super::snapshots::tests::site("refused");
        let write = |rel: &str, text: &str| std::fs::write(root.join(rel), text).unwrap();
        let runs = "import { execSync } from \"node:child_process\";\n";
        write("src/old.ts", runs);
        write("astro.config.mjs", "export default {};\n");
        repo.commit("As it was").unwrap();
        let turn = Turn::start(repo.clone(), "Agent").unwrap();
        turn.touch(Touch::start("t", super::super::turns::Reach::Anything));
        write("src/old.ts", &format!("{runs}export const a = 1;\n"));
        write("src/page.astro", "<h1>Hi</h1>\n");
        write("src/new.ts", runs);
        write("astro.config.mjs", "export default { base: \"/a\" };\n");
        std::fs::create_dir_all(root.join("public")).unwrap();
        for harmless in ["README.md", "PLAN.md", ".gitignore", "package-lock.json", "public/_redirects", "public/_headers", "src/logo.png", "src/a.woff2", "src/a.yaml"] {
            write(harmless, "text\n");
        }
        turn.touch(Touch::done("t"));
        let outcome = turn.finish("Agent").unwrap();
        assert!(outcome.files.len() >= 12, "{:?}", outcome.files);
        assert_eq!(refused_edits(turn.repo(), &outcome), ["astro.config.mjs (a file of the site's setup)", "src/new.ts (node system module)"]);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn an_attached_file_is_allowed_alone_and_only_to_read() {
        let base = std::env::temp_dir().join(format!("overtcms-attached-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join("docs")).unwrap();
        std::fs::write(base.join("docs/brief.md"), "x").unwrap();
        std::fs::write(base.join("docs/odd (1).md"), "x").unwrap();
        let docs = crate::process_guard::canonicalize_clean(base.join("docs")).unwrap();
        let docs_slash = crate::process_guard::to_slash_rel(&docs);
        let att = |p: &str| ChatFileAttachment { filename: "f".into(), local_path: Some(base.join(p).to_string_lossy().to_string()), text_content: None };
        let (_, allowed) = materialize_file_attachments(&base, &[att("docs/brief.md"), att("docs/odd (1).md")]);
        assert_eq!(allowed, [docs.join("brief.md"), docs.join("odd (1).md")]);
        let rules = claude_read_rules(&[docs.join("brief.md"), docs.clone(), docs.join("odd (1).md")]);
        assert_eq!(rules, [format!("Read({docs_slash}/brief.md)"), format!("Read({docs_slash}/**)")]);
        assert!(!rules.iter().any(|r| r.contains("Read(//")));
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn parses_codex_gemini_opencode_tool_events_and_tracks_core_changes() {
        let mut acc = StreamAcc::default();
        let ev = parse_codex_line(
            r#"{"type":"item.started","item":{"id":"tc1","type":"mcp_tool_call","server":"overtcms","tool":"cms_create_entry"}}"#,
            &mut acc,
        );
        assert_eq!(ev, vec![json!({ "type": "tool", "id": "tc1", "name": "mcp__overtcms__cms_create_entry" })]);
        assert!(acc.core_changed);

        let mut acc2 = StreamAcc::default();
        let ev2 = parse_gemini_line(r#"{"type":"tool_use","tool_id":"g1","tool_name":"cms_manage_forms"}"#, &mut acc2);
        assert_eq!(ev2, vec![json!({ "type": "tool", "id": "g1", "name": "cms_manage_forms" })]);
        assert!(acc2.core_changed);

        let mut acc3 = StreamAcc::default();
        let ev3 = parse_opencode_line(r#"{"type":"tool_use","part":{"callID":"o1","tool":"studio_build_preview"}}"#, &mut acc3);
        assert_eq!(ev3, vec![json!({ "type": "tool", "id": "o1", "name": "studio_build_preview" })]);
        assert!(!acc3.core_changed);
    }

    #[test]
    fn parses_antigravity_manifest_and_rejects_untrusted_urls() {
        let valid = json!({
            "version": "1.6.2",
            "url": "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.2-5702762789470208/darwin-arm/cli_mac_arm64.tar.gz",
            "sha512": "a".repeat(128),
        });
        let asset = parse_antigravity_release_manifest(&valid, "darwin-arm", "cli_mac_arm64.tar.gz").expect("valid asset");
        assert_eq!(asset.version, "1.6.2");
        assert!(asset.is_tar_gz);

        let evil = json!({
            "version": "1.6.2",
            "url": "https://evil.example/cli_mac_arm64.tar.gz",
            "sha512": "a".repeat(128),
        });
        assert!(parse_antigravity_release_manifest(&evil, "darwin-arm", "cli_mac_arm64.tar.gz").is_none());

        let bad_hash = json!({
            "version": "1.6.2",
            "url": "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.2-5702762789470208/darwin-arm/cli_mac_arm64.tar.gz",
            "sha512": "not-sha512",
        });
        assert!(parse_antigravity_release_manifest(&bad_hash, "darwin-arm", "cli_mac_arm64.tar.gz").is_none());
    }

    #[test]
    fn validates_oauth_login_codes_and_discovers_studio_owned_antigravity_bin() {
        assert_eq!(validate_oauth_login_code("  4/0AfrIepTestCode_123  "), Some("4/0AfrIepTestCode_123".to_string()));
        assert!(validate_oauth_login_code("").is_none());
        assert!(validate_oauth_login_code("abc\ndef").is_none());
        assert!(validate_oauth_login_code("has space").is_none());

        let tmp = std::env::temp_dir().join(format!("overtcms-agy-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        let ver_dir = tmp.join("tools/antigravity/versions/1.6.2");
        std::fs::create_dir_all(&ver_dir).unwrap();
        let bin = ver_dir.join("antigravity");
        std::fs::write(&bin, "#!/bin/sh\necho ok\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        std::fs::write(tmp.join("tools/antigravity/active.json"), r#"{"version":"1.6.2","executable":"antigravity"}"#).unwrap();
        assert_eq!(find_studio_antigravity_bin(&tmp), Some(bin));
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn claude_auth_status_trusts_logged_in_only() {
        // Real payload from signed-out Claude Code v2.1.x: must report signed-out, never signed-in.
        let (auth, who, plan) = parse_claude_auth_status(r#"{"loggedIn":false,"authMethod":"none","apiProvider":"firstParty"}"#);
        assert_eq!(auth, "signed-out");
        assert!(who.is_none());
        assert!(plan.is_none());

        let (auth2, who2, plan2) = parse_claude_auth_status(r#"{"loggedIn":true,"email":"dev@example.com","subscriptionType":"max"}"#);
        assert_eq!(auth2, "signed-in");
        assert_eq!(who2.as_deref(), Some("dev@example.com"));
        assert_eq!(plan2.as_deref(), Some("max"));

        let (auth3, _, _) = parse_claude_auth_status(r#"{"apiProvider":"firstParty"}"#);
        assert_eq!(auth3, "unknown");
    }

    #[test]
    fn codex_reconnect_is_notice_and_opencode_nested_error_preserved() {
        let mut acc = StreamAcc::default();
        let ev = parse_codex_line(r#"{"type":"error","message":"Reconnecting... 1/5"}"#, &mut acc);
        assert!(!acc.saw_error);
        assert_eq!(ev, vec![json!({ "type": "notice", "message": "Reconnecting... 1/5" })]);

        let ev_fail = parse_codex_line(r#"{"type":"turn.failed","error":{"message":"Quota exceeded"}}"#, &mut acc);
        assert!(acc.saw_error);
        assert_eq!(ev_fail, vec![json!({ "type": "error", "message": "Quota exceeded" })]);

        let mut oc = StreamAcc::default();
        let oc_err = parse_opencode_line(r#"{"type":"error","error":{"name":"APIError","data":{"message":"Model overloaded"}}}"#, &mut oc);
        assert!(oc.saw_error);
        assert_eq!(oc_err, vec![json!({ "type": "error", "message": "Model overloaded" })]);
    }

    #[test]
    fn note_tool_name_ignores_readonly_and_unrelated_tools() {
        let mut acc = StreamAcc::default();
        note_tool_name(&mut acc, "mcp__overtcms__cms_get_context");
        note_tool_name(&mut acc, "check_performance");
        note_tool_name(&mut acc, "studio_build_preview");
        assert!(!acc.core_changed);

        note_tool_name(&mut acc, "mcp__overtcms__cms_create_entry");
        assert!(acc.core_changed);
    }

    #[test]
    fn validates_sign_in_urls_and_merges_opencode_config() {
        assert!(is_allowed_sign_in_url("claude", "https://claude.ai/oauth/authorize?client_id=1"));
        assert!(is_allowed_sign_in_url("claude", "https://console.anthropic.com/login"));
        assert!(!is_allowed_sign_in_url("claude", "https://evil.example/login"));
        assert!(!is_allowed_sign_in_url("claude", "http://claude.ai/login"));
        assert!(is_allowed_sign_in_url("antigravity", "https://accounts.google.com/o/oauth2/v2/auth"));
        assert!(!is_allowed_sign_in_url("antigravity", "https://google.evil.com/auth"));

        let ep = McpEndpoints {
            core_url: Some("http://127.0.0.1:47825/mcp"),
            core_key: Some("k"),
            site_slug: "default",
            studio_url: "http://127.0.0.1:47820/__agent-mcp",
            studio_token: "t",
        };
        let merged = build_opencode_mcp_config_json_merged(&ep, false, Some(r#"{"theme":"dark","mcp":{"custom":{"type":"local"}}}"#)).unwrap();
        let v: Value = serde_json::from_str(&merged).unwrap();
        assert_eq!(v["theme"], "dark");
        assert_eq!(v["mcp"]["custom"]["type"], "local");
        assert_eq!(v["mcp"]["overtcms"]["url"], "http://127.0.0.1:47825/mcp");
        assert_eq!(v["mcp"]["studio"]["url"], "http://127.0.0.1:47820/__agent-mcp");
        assert_eq!(parse_major_version("opencode 2.0.1"), Some(2));
        assert_eq!(parse_major_version("1.4.2"), Some(1));
        assert_eq!(sanitize_model_arg(Some("default")), None);
    }

    #[test]
    fn claude_oauth_code_and_prompt_detection() {
        // Claude's OAuth callback returns `code#state` (single line, no spaces).
        let claude_code = "abc123XYZ_-987654321#state_token-456";
        assert_eq!(validate_oauth_login_code(claude_code), Some(claude_code.to_string()));
        assert_eq!(validate_oauth_login_code("  \"abc123#state456\"  "), Some("abc123#state456".to_string()));
        assert_eq!(validate_oauth_login_code("bad code with spaces"), None);
        assert!(looks_like_code_prompt("Paste code here if prompted > "));
        assert!(looks_like_code_prompt("Enter the authorization code:"));
        assert!(!looks_like_code_prompt("Opening browser to sign in…"));
        assert!(looks_like_code_rejection("Invalid code. Please make sure the full code was copied."));
        assert!(!looks_like_code_rejection("Opening browser to sign in…"));
    }

    #[test]
    fn strips_osc8_hyperlinks_from_sign_in_urls_and_uses_native_antigravity_login() {
        // `claude auth login` wraps its fallback URL in an OSC-8 terminal hyperlink.
        let url = "https://claude.com/cai/oauth/authorize?code=true&client_id=9d1c250a&state=xyz_123";
        let osc8_line = format!("If the browser didn't open, visit: \x1b]8;;{url}\x07{url}\x1b]8;;\x07");
        assert_eq!(extract_sign_in_url("claude", &osc8_line), Some(url.to_string()));

        // ST-terminated OSC-8 (`\x1b\\`) is stripped identically.
        let st_line = format!("Visit \x1b]8;;{url}\x1b\\{url}\x1b]8;;\x1b\\.");
        assert_eq!(extract_sign_in_url("claude", &st_line), Some(url.to_string()));

        // Antigravity uses native loopback browser login (not `--no-browser`).
        let agy = agent("antigravity").expect("antigravity agent");
        match agy.sign_in {
            SignIn::Browser(args) => assert_eq!(args, &["login"]),
            _ => panic!("expected Antigravity to use SignIn::Browser([\"login\"])"),
        }

        // Antigravity models output collapses effort variants into unique rows with real levels.
        let sample = "\r⠋ Fetching available models...\rgemini-4-neon-high            Gemini Neon (High)\n\
gemini-4-neon-xhigh           Gemini Neon (XHigh)\n\
gemini-4-neon-medium          Gemini Neon (Medium)\n\
gemini-4-neon-low             Gemini Neon (Low)\n\
gemini-pro-orchestrator-neon  Orchestrator (Neon)\n\
claude-opus-5-5-low           Claude Opus 5.5 (Low)\n\
claude-opus-5-5-high          Claude Opus 5.5 (High)\n";
        let models = parse_antigravity_models_output(sample);
        assert_eq!(models.len(), 3);
        assert_eq!(models[0].name, "Gemini Neon");
        assert_eq!(models[0].id, "gemini-4-neon-high");
        assert_eq!(models[0].thinking_levels, vec!["low", "medium", "high", "xhigh"]);
        assert_eq!(models[1].name, "Orchestrator (Neon)");
        assert!(models[1].thinking_levels.is_empty());
        assert_eq!(models[2].name, "Claude Opus 5.5");
        assert_eq!(models[2].thinking_levels, vec!["low", "high"]);
        assert_eq!(resolve_antigravity_model_for_effort("gemini-4-neon-high", Some("xhigh")), "gemini-4-neon-xhigh");
        assert_eq!(resolve_antigravity_model_for_effort("gemini-pro-orchestrator-neon", Some("high")), "gemini-pro-orchestrator-neon");
    }

    #[test]
    fn claude_multi_turn_streaming_and_tool_lifecycle() {
        let mut acc = StreamAcc::default();
        let e1 = parse_claude_line(r#"{"type":"stream_event","event":{"type":"message_start"}}"#, &mut acc);
        assert!(e1.is_empty());
        let e2 = parse_claude_line(
            r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Checking "}}}"#,
            &mut acc,
        );
        assert_eq!(e2, vec![json!({ "type": "text", "text": "Checking " })]);
        // Tool start + assistant block with file_path input updates detail without duplicating text.
        let e3 = parse_claude_line(
            r#"{"type":"stream_event","event":{"type":"content_block_start","content_block":{"type":"tool_use","id":"tu1","name":"Write"}}}"#,
            &mut acc,
        );
        assert_eq!(e3, vec![json!({ "type": "tool", "id": "tu1", "name": "Write" })]);
        let e4 = parse_claude_line(
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"Checking "},{"type":"tool_use","id":"tu1","name":"Write","input":{"file_path":"docs/site-ideas.md"}}]}}"#,
            &mut acc,
        );
        assert_eq!(e4, vec![json!({ "type": "tool", "id": "tu1", "name": "Write", "input": { "path": "docs/site-ideas.md" } })]);
        // Tool result finishes the tool.
        let e5 = parse_claude_line(
            r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu1","is_error":false}]}}"#,
            &mut acc,
        );
        assert_eq!(e5, vec![json!({ "type": "tool_done", "id": "tu1", "isError": false })]);
        // Second assistant message after tool (without deltas) still falls back cleanly!
        let e6 = parse_claude_line(
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"Saved docs/site-ideas.md."}]}}"#,
            &mut acc,
        );
        assert_eq!(e6, vec![json!({ "type": "text", "text": "Saved docs/site-ideas.md." })]);
    }

    #[test]
    fn opencode_sse_streams_assistant_deltas_only_and_handles_tools_and_idle() {
        let mut st = OpenCodeSseState {
            session_id: "ses_1".into(),
            ..OpenCodeSseState::default()
        };
        let mut acc = StreamAcc::default();
        // User message role must NEVER be echoed back as assistant text.
        let u1 = parse_opencode_sse_event(
            r#"{"type":"message.updated","properties":{"info":{"id":"msg_u","sessionID":"ses_1","role":"user"}}}"#,
            &mut st,
            &mut acc,
        );
        assert!(u1.is_empty());
        let u2 = parse_opencode_sse_event(
            r#"{"type":"message.part.updated","properties":{"part":{"id":"p_u","sessionID":"ses_1","messageID":"msg_u","type":"text","text":"Create site-ideas.md"}}}"#,
            &mut st,
            &mut acc,
        );
        assert!(u2.is_empty());
        // Assistant message + token-by-token deltas + snapshot dedupe.
        let _ = parse_opencode_sse_event(
            r#"{"type":"message.updated","properties":{"info":{"id":"msg_a","sessionID":"ses_1","role":"assistant"}}}"#,
            &mut st,
            &mut acc,
        );
        let d1 = parse_opencode_sse_event(
            r#"{"type":"message.part.delta","properties":{"sessionID":"ses_1","messageID":"msg_a","partID":"p_1","field":"text","delta":"Hello "}}"#,
            &mut st,
            &mut acc,
        );
        assert_eq!(d1, vec![json!({ "type": "text", "text": "Hello " })]);
        let d2 = parse_opencode_sse_event(
            r#"{"type":"message.part.delta","properties":{"sessionID":"ses_1","messageID":"msg_a","partID":"p_1","field":"text","delta":"world"}}"#,
            &mut st,
            &mut acc,
        );
        assert_eq!(d2, vec![json!({ "type": "text", "text": "world" })]);
        // Full part snapshot afterwards produces zero duplicate text.
        let snap = parse_opencode_sse_event(
            r#"{"type":"message.part.updated","properties":{"part":{"id":"p_1","sessionID":"ses_1","messageID":"msg_a","type":"text","text":"Hello world"}}}"#,
            &mut st,
            &mut acc,
        );
        assert!(snap.is_empty());
        // Tool start and completion.
        let t1 = parse_opencode_sse_event(
            r#"{"type":"message.part.updated","properties":{"part":{"id":"pt_1","sessionID":"ses_1","messageID":"msg_a","type":"tool","callID":"c1","tool":"write","state":{"status":"running","input":{"filePath":"docs/site-ideas.md"}}}}}"#,
            &mut st,
            &mut acc,
        );
        assert_eq!(t1, vec![json!({ "type": "tool", "id": "c1", "name": "write", "input": { "path": "docs/site-ideas.md" } })]);
        let t2 = parse_opencode_sse_event(
            r#"{"type":"message.part.updated","properties":{"part":{"id":"pt_1","sessionID":"ses_1","messageID":"msg_a","type":"tool","callID":"c1","tool":"write","state":{"status":"completed"}}}}"#,
            &mut st,
            &mut acc,
        );
        assert_eq!(t2, vec![json!({ "type": "tool_done", "id": "c1", "isError": false })]);
        // Session idle finishes the stream.
        assert!(!st.finished);
        let _ = parse_opencode_sse_event(r#"{"type":"session.idle","properties":{"sessionID":"ses_1"}}"#, &mut st, &mut acc);
        assert!(st.finished);
    }

    #[test]
    fn local_docs_are_writable_in_docs_dir_and_excluded_from_site_code() {
        assert!(super::super::workspace::is_local_doc_path("site-ideas.md"));
        assert!(super::super::workspace::is_local_doc_path("docs/site-ideas.md"));
        assert!(super::super::workspace::is_local_doc_path("src/docs/plan.md"));
        assert!(!super::super::workspace::is_local_doc_path("src/pages/index.astro"));
        assert!(!super::super::workspace::is_local_doc_path("src/content/blog/post.md"));
        assert!(super::super::workspace::validate_writable("docs/site-ideas.md").is_none());
        assert!(super::super::workspace::validate_writable("docs/evil.js").is_some());
    }

    #[test]
    fn captures_claude_and_codex_session_ids_and_detects_invalid_session() {
        let mut claude_acc = StreamAcc::default();
        let _ = parse_claude_line(r#"{"type":"system","subtype":"init","session_id":"ses-abc-123"}"#, &mut claude_acc);
        assert_eq!(claude_acc.session_id.as_deref(), Some("ses-abc-123"));
        assert!(!claude_acc.session_invalid);
        let _ = parse_claude_line(r#"{"type":"result","is_error":true,"result":"No conversation found with session ID: ses-old"}"#, &mut claude_acc);
        assert!(claude_acc.session_invalid);

        let mut codex_acc = StreamAcc::default();
        let _ = parse_codex_line(r#"{"type":"thread.started","thread_id":"thr_9876"}"#, &mut codex_acc);
        assert_eq!(codex_acc.session_id.as_deref(), Some("thr_9876"));

        assert_eq!(sanitize_session_id(Some("ses_123-abc")).as_deref(), Some("ses_123-abc"));
        assert_eq!(sanitize_session_id(Some("--evil")), None);
        assert_eq!(sanitize_session_id(Some("bad id with spaces")), None);
    }

    #[test]
    fn claude_ask_disallows_edit_and_write_for_setup_files() {
        let ask_args = claude_permission_args(false);
        assert!(ask_args.contains(&"--permission-mode".to_string()));
        assert!(ask_args.contains(&"acceptEdits".to_string()));
        assert!(ask_args.contains(&"--disallowedTools".to_string()));
        assert!(!ask_args.contains(&"--dangerously-skip-permissions".to_string()));
        for f in SETUP_FILES {
            assert!(ask_args.contains(&format!("Edit({f})")), "missing Edit({f})");
            assert!(ask_args.contains(&format!("Write({f})")), "missing Write({f})");
        }

        let full_args = claude_permission_args(true);
        assert_eq!(full_args, vec!["--dangerously-skip-permissions"]);
    }

    #[test]
    fn gemini_only_passes_yolo_in_full_access() {
        let ask_args = gemini_cli_args(false, Some("gemini-2.5-pro"));
        assert!(!ask_args.contains(&"--yolo".to_string()));
        assert_eq!(ask_args, vec!["-p", "", "--output-format", "stream-json", "-m", "gemini-2.5-pro"]);

        let full_args = gemini_cli_args(true, None);
        assert!(full_args.contains(&"--yolo".to_string()));
    }

    #[test]
    fn scrub_child_env_strips_studio_prefixes_and_preserves_provider_and_runtime_keys() {
        use std::ffi::OsString;
        let sample_keys = [
            "OVERTCMS_API_KEY",
            "OVERTCMS_ADMIN_TOKEN",
            "STUDIO_CORE_BIN",
            "STUDIO_TEMPLATES_DIR",
            "OVERT_CLOUD_TOKEN",
            "ANTHROPIC_API_KEY",
            "OPENAI_API_KEY",
            "GEMINI_API_KEY",
            "PATH",
            "HOME",
            "TMPDIR",
            "LANG",
            "SSL_CERT_FILE",
            "HTTPS_PROXY",
        ]
        .into_iter()
        .map(OsString::from)
        .collect::<Vec<_>>();

        let mut cmd = tokio::process::Command::new("/bin/echo");
        scrub_child_env_with(&mut cmd, sample_keys);
        let envs: HashMap<String, Option<String>> = cmd
            .as_std()
            .get_envs()
            .map(|(k, v)| (k.to_string_lossy().into_owned(), v.map(|v| v.to_string_lossy().into_owned())))
            .collect();

        for secret in ["OVERTCMS_API_KEY", "OVERTCMS_ADMIN_TOKEN", "STUDIO_CORE_BIN", "STUDIO_TEMPLATES_DIR", "OVERT_CLOUD_TOKEN"] {
            assert_eq!(envs.get(secret), Some(&None), "{secret} must be scrubbed");
        }
        for preserved in ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "PATH", "HOME", "TMPDIR", "LANG", "SSL_CERT_FILE", "HTTPS_PROXY"] {
            assert!(!envs.contains_key(preserved), "{preserved} must remain inherited");
        }

        // Verify all 5 spawn command builders explicitly record OVERTCMS_API_KEY removal.
        let dir = std::env::temp_dir().join(format!("overt-scrub-builders-{}", std::process::id()));
        let check_removed = |c: tokio::process::Command, label: &str| {
            let has_removed = c.as_std().get_envs().any(|(k, v)| k == "OVERTCMS_API_KEY" && v.is_none());
            assert!(has_removed, "{label} must scrub OVERTCMS_API_KEY");
        };
        check_removed(agent_command(Path::new("/bin/echo"), &dir, &dir, "claude"), "agent_command");
        check_removed(run_for_command(&dir, "claude", Path::new("/bin/echo"), &["--version"]), "run_for_command");
        check_removed(oauth_flow_command(&dir, "claude", Path::new("/bin/echo"), &["auth"]), "oauth_flow_command");
        check_removed(install_flow_command("echo ok", &["/usr/bin".into()], &dir), "install_flow_command");
        check_removed(
            opencode_serve_command(&dir, Path::new("/bin/echo"), &dir, 0, "pw", "default", None, "http://127.0.0.1:1/__agent-mcp", "tok", None),
            "opencode_serve_command",
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn parses_standard_windows_npm_cmd_shims_and_rejects_custom_batch_scripts() {
        let dir = Path::new("/shims with spaces");
        let native_shim = "@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\"%dp0%\\node_modules\\@openai\\codex\\bin\\codex.exe\"   %*\r\n";
        assert_eq!(
            parse_windows_npm_cmd_shim(dir, native_shim),
            Some(ResolvedNpmShim::Executable(dir.join("node_modules").join("@openai").join("codex").join("bin").join("codex.exe")))
        );

        let node_shim_with_pathext = "@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\nIF EXIST \"%dp0%\\node.exe\" (\r\n  SET \"_prog=%dp0%\\node.exe\"\r\n) ELSE (\r\n  SET \"_prog=node\"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & \"%_prog%\"  \"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js\" %*\r\n";
        assert_eq!(
            parse_windows_npm_cmd_shim(dir, node_shim_with_pathext),
            Some(ResolvedNpmShim::NodeScript(dir.join("node_modules").join("@anthropic-ai").join("claude-code").join("cli.js")))
        );

        // pnpm %~dp0 shim
        let pnpm_shim = "@SETLOCAL\r\n@IF EXIST \"%~dp0\\node.exe\" (\r\n  @SET \"_prog=%~dp0\\node.exe\"\r\n) ELSE (\r\n  @SET \"_prog=node\"\r\n  @SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n@\"%_prog%\"  \"%~dp0\\global\\5\\node_modules\\opencode-ai\\bin\\opencode.mjs\" %*\r\n";
        assert_eq!(
            parse_windows_npm_cmd_shim(dir, pnpm_shim),
            Some(ResolvedNpmShim::NodeScript(dir.join("global").join("5").join("node_modules").join("opencode-ai").join("bin").join("opencode.mjs")))
        );

        // yarn %~dp0 dual-branch shim
        let yarn_shim = "@IF EXIST \"%~dp0\\node.exe\" (\r\n  \"%~dp0\\node.exe\"  \"%~dp0\\..\\lib\\cli.cjs\" %*\r\n) ELSE (\r\n  @SETLOCAL\r\n  @SET PATHEXT=%PATHEXT:;.JS;=;%\r\n  node  \"%~dp0\\..\\lib\\cli.cjs\" %*\r\n)\r\n";
        assert_eq!(
            parse_windows_npm_cmd_shim(dir, yarn_shim),
            Some(ResolvedNpmShim::NodeScript(dir.join("..").join("lib").join("cli.cjs")))
        );

        // Arbitrary or tampered batch scripts must not be bypassed.
        assert_eq!(parse_windows_npm_cmd_shim(dir, "@echo off\r\necho custom\r\n"), None);
        assert_eq!(
            parse_windows_npm_cmd_shim(
                dir,
                "@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\"%dp0%\\tool.exe\" && calc.exe %*\r\n"
            ),
            None
        );

        // .ps1 and .js target resolution (including node fallback when bundled node_binary is absent).
        let ps_exe = Path::new(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe");
        let node_fallback = Path::new(r"C:\Program Files\nodejs\node.exe");
        assert_eq!(
            resolve_windows_bin_target(Path::new(r"C:\Users\Jane Doe\bin\opencode.ps1"), Some(node_fallback), ps_exe),
            WindowsCommandTarget::PowerShellScript {
                powershell: ps_exe.to_path_buf(),
                script: PathBuf::from(r"C:\Users\Jane Doe\bin\opencode.ps1"),
            }
        );
        assert_eq!(
            resolve_windows_bin_target(Path::new(r"C:\Users\Jane Doe\bin\cli.mjs"), Some(node_fallback), ps_exe),
            WindowsCommandTarget::Node {
                node: node_fallback.to_path_buf(),
                script: PathBuf::from(r"C:\Users\Jane Doe\bin\cli.mjs"),
            }
        );

        // Windows drive paths are accepted in Claude read rules while \\?\ and // prefixes are rejected.
        assert_eq!(
            claude_read_rules(&[PathBuf::from(r"C:\Users\dev\brief.pdf"), PathBuf::from("/tmp/notes.md")]),
            vec!["Read(C:/Users/dev/brief.pdf)".to_string(), "Read(/tmp/notes.md)".to_string()]
        );
        assert!(claude_read_rules(&[
            PathBuf::from(r"\\?\C:\Users\dev\brief.pdf"),
            PathBuf::from(r"\\fileserver\share\brief.pdf"),
            PathBuf::from("//fileserver/share/brief.pdf"),
            PathBuf::from("///triple/slash.txt"),
            PathBuf::from(r"C:\Users\dev\bad*(glob).txt"),
        ])
        .is_empty());
    }

    #[test]
    fn windows_terminal_script_embeds_search_path_and_quotes_spaces_safely() {
        let script = windows_terminal_script(
            "opencode auth login",
            r#"C:\Users\Jane Doe\.npm-global;C:\Tools\100%dev;"C:\Evil";C:\A&B"#,
        )
        .expect("script");
        assert!(script.starts_with("@echo off\r\n"));
        assert!(script.contains(r#"set "PATH=C:\Users\Jane Doe\.npm-global;C:\Tools\100%%dev;C:\A&B;%PATH%""#));
        assert!(!script.contains(r#""C:\Evil""#));
        assert!(script.contains("echo Running: opencode auth login\r\n"));
        assert!(script.contains("call opencode auth login\r\n"));

        let escaped = windows_terminal_script("cmd & echo %PATH% (test)", r"C:\bin").expect("escaped");
        assert!(escaped.contains("echo Running: cmd ^& echo %%PATH%% ^(test^)\r\n"));

        let raw_spaces = windows_terminal_cmd_raw_args(Path::new(
            r"C:\Users\Jane Doe\AppData\Local\Temp\overtcms-studio-agents\opencode.cmd",
        ))
        .expect("raw args with spaces");
        assert_eq!(
            raw_spaces,
            r#"/C ""C:\Users\Jane Doe\AppData\Local\Temp\overtcms-studio-agents\opencode.cmd"""#
        );

        let raw_metachars = windows_terminal_cmd_raw_args(Path::new(
            r"C:\Users\Jane & (Doe)\AppData\Local\Temp\overtcms-studio-agents\opencode.cmd",
        ))
        .expect("raw args with metachars");
        assert_eq!(
            raw_metachars,
            r#"/C ""C:\Users\Jane & (Doe)\AppData\Local\Temp\overtcms-studio-agents\opencode.cmd"""#
        );
        assert!(!raw_metachars.contains("start "));
        assert!(windows_terminal_cmd_raw_args(Path::new("")).is_err());
        assert!(windows_terminal_cmd_raw_args(Path::new("C:\\bad\"quote\\opencode.cmd")).is_err());
        assert!(windows_terminal_cmd_raw_args(Path::new("C:\\bad\nline\\opencode.cmd")).is_err());
    }

    #[test]
    fn opencode_checks_windows_appdata_and_xdg_paths_and_ephemeral_json_guards_collisions() {
        let base = std::env::temp_dir().join(format!("overtcms-win-oc-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let fake_home = base.join("home");
        let fake_local = base.join("localappdata");
        let fake_roaming = base.join("appdata");
        std::fs::create_dir_all(fake_local.join("opencode")).unwrap();
        std::fs::create_dir_all(fake_roaming.join("opencode")).unwrap();
        std::fs::create_dir_all(fake_home.join(".local/share/opencode")).unwrap();
        std::fs::create_dir_all(fake_home.join(".config/opencode")).unwrap();

        std::fs::write(
            fake_local.join("opencode/auth.json"),
            r#"{"anthropic":{"type":"oauth","access":"tok"}}"#,
        )
        .unwrap();
        let auth_paths = opencode_auth_candidate_paths(&fake_home, Some(&fake_local), Some(&fake_roaming));
        assert!(auth_paths.contains(&fake_local.join("opencode/auth.json")));
        assert!(auth_paths.contains(&fake_roaming.join("opencode/auth.json")));
        assert!(auth_paths.contains(&fake_home.join(".local/share/opencode/auth.json")));
        assert_eq!(opencode_authenticated_providers_from(&auth_paths), vec!["anthropic".to_string()]);

        std::fs::write(
            fake_roaming.join("opencode/opencode.jsonc"),
            "// roaming config\n{\"model\": \"anthropic/claude-sonnet-5-5\"}\n",
        )
        .unwrap();
        let cfg_dirs = opencode_config_candidate_dirs(&fake_home, Some(&fake_local), Some(&fake_roaming));
        assert!(cfg_dirs.contains(&fake_roaming.join("opencode")));
        assert!(cfg_dirs.contains(&fake_local.join("opencode")));
        assert!(cfg_dirs.contains(&fake_home.join(".config/opencode")));
        assert_eq!(
            opencode_configured_default_model_from(&cfg_dirs),
            Some("anthropic/claude-sonnet-5-5".to_string())
        );

        // Collision guard: writing to an existing path fails with AlreadyExists without clobbering.
        let ephem_path = base.join("mcp-config.json");
        let payload = serde_json::to_vec(&json!({ "winPath": r"C:\Users\dev\site" })).unwrap();
        write_ephemeral_json_file_at(&ephem_path, &payload).expect("initial create_new write");
        let collision = write_ephemeral_json_file_at(&ephem_path, b"{}").unwrap_err();
        assert_eq!(collision.kind(), std::io::ErrorKind::AlreadyExists);
        let parsed: Value = serde_json::from_slice(&std::fs::read(&ephem_path).unwrap()).unwrap();
        assert_eq!(parsed["winPath"], r"C:\Users\dev\site");

        let _ = std::fs::remove_dir_all(&base);
    }
}
