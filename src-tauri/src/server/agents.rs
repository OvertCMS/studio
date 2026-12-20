//! `/desktop-api/v1/agents/…`: the AI a person is already signed in to on this computer.
//!
//! Coding agents (Claude Code, Codex, Gemini CLI…) keep their own sign-in, usually a subscription.
//! Studio drives the agent rather than asking for an API key, as T3 Code does: it finds the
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
//! see DESKTOP.md, "AI through the person's own accounts".

use super::{error, json_response};
use crate::state::Shared;
use axum::body::Body;
use axum::http::{header, HeaderValue, Method, Request, StatusCode};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::convert::Infallible;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

/// How an agent tells whether someone is signed in, without starting anything.
#[derive(Clone, Copy)]
enum Status {
    /// `claude auth status --json`: `{"loggedIn": true, "email": …}`.
    ClaudeJson,
    /// `codex login status`: exit 0, "Logged in using …".
    CodexStatus,
    /// `agy login --status`: exit 0 when signed in to Google Antigravity, exit 1 otherwise.
    AgyStatus,
    /// `kiro-cli whoami --format json`: `{"account": …}` (null when signed out).
    KiroWhoami,
    /// A credentials file the agent writes once signed in (relative to the home folder).
    File(&'static str),
    /// The agent has no passive check: installed is all Studio can tell.
    Unknown,
}

/// How an agent signs in.
#[derive(Clone, Copy)]
enum SignIn {
    /// The program opens the person's browser and finishes on its own (a local callback).
    Browser(&'static [&'static str]),
    /// An interactive command: Studio opens it in Terminal.
    Terminal(&'static str),
}

struct Agent {
    id: &'static str,
    name: &'static str,
    maker: &'static str,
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

/// In the order people look for them (the three most used first, as T3 Code does), then the rest.
const AGENTS: &[Agent] = &[
    Agent {
        id: "claude",
        name: "Claude Code",
        maker: "Anthropic",
        bins: &["claude"],
        status: Status::ClaudeJson,
        sign_in: SignIn::Browser(&["auth", "login", "--claudeai"]),
        sign_out: Some(SignIn::Browser(&["auth", "logout"])),
        install: "curl -fsSL https://claude.ai/install.sh | bash",
        docs: "https://docs.anthropic.com/en/docs/claude-code",
        app: None,
    },
    Agent {
        id: "codex",
        name: "Codex",
        maker: "OpenAI",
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
        bins: &["agy"],
        status: Status::AgyStatus,
        sign_in: SignIn::Browser(&["login"]),
        sign_out: Some(SignIn::Browser(&["logout"])),
        install: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
        docs: "https://antigravity.google/docs/cli/reference",
        app: Some("/Applications/Antigravity.app"),
    },
    Agent {
        id: "gemini",
        name: "Gemini CLI",
        maker: "Google",
        bins: &["gemini"],
        status: Status::File(".gemini/oauth_creds.json"),
        sign_in: SignIn::Terminal("gemini"),
        sign_out: None,
        install: "npm install -g @google/gemini-cli",
        docs: "https://github.com/google-gemini/gemini-cli",
        app: None,
    },
    Agent {
        id: "opencode",
        name: "OpenCode",
        maker: "SST",
        bins: &["opencode"],
        status: Status::File(".local/share/opencode/auth.json"),
        sign_in: SignIn::Terminal("opencode auth login"),
        sign_out: Some(SignIn::Terminal("opencode auth logout")),
        install: "curl -fsSL https://opencode.ai/install | bash",
        docs: "https://opencode.ai/docs",
        app: Some("/Applications/OpenCode.app"),
    },
    Agent {
        id: "copilot",
        name: "GitHub Copilot CLI",
        maker: "GitHub",
        bins: &["copilot"],
        status: Status::Unknown,
        sign_in: SignIn::Terminal("copilot"),
        sign_out: None,
        install: "npm install -g @github/copilot",
        docs: "https://docs.github.com/copilot",
        app: None,
    },
    Agent {
        id: "kiro",
        name: "Kiro",
        maker: "Amazon",
        bins: &["kiro-cli"],
        status: Status::KiroWhoami,
        sign_in: SignIn::Terminal("kiro-cli login"),
        sign_out: None,
        install: "curl -fsSL https://cli.kiro.dev/install | bash",
        docs: "https://kiro.dev",
        app: Some("/Applications/Kiro.app"),
    },
];

fn agent(id: &str) -> Option<&'static Agent> {
    AGENTS.iter().find(|a| a.id == id)
}

fn home() -> PathBuf {
    std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/"))
}

/// The PATH of the person's login shell: an app opened from the Finder gets only the system's, and
/// agents installed with npm, Homebrew or their own installers live elsewhere. Read once.
pub(super) fn search_path() -> &'static str {
    static PATH: OnceLock<String> = OnceLock::new();
    PATH.get_or_init(|| {
        let shell = std::env::var("SHELL").ok().filter(|s| s.starts_with('/')).unwrap_or_else(|| "/bin/zsh".into());
        let from_shell = std::process::Command::new(&shell)
            .args(["-ilc", "printf '%s' \"$PATH\""])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .unwrap_or_default();
        let h = home();
        let mut dirs: Vec<String> = from_shell.split(':').filter(|d| d.starts_with('/')).map(str::to_string).collect();
        for extra in [
            h.join(".local/bin"),
            h.join(".claude/local"),
            h.join(".npm-global/bin"),
            h.join(".bun/bin"),
            h.join(".opencode/bin"),
            h.join(".antigravity/antigravity/bin"),
            h.join(".antigravity/bin"),
            h.join(".agy/bin"),
            h.join(".kiro/bin"),
            PathBuf::from("/opt/homebrew/bin"),
            PathBuf::from("/usr/local/bin"),
            PathBuf::from("/usr/bin"),
            PathBuf::from("/bin"),
        ] {
            let d = extra.to_string_lossy().to_string();
            if !dirs.contains(&d) {
                dirs.push(d);
            }
        }
        dirs.join(":")
    })
}

pub(super) fn find_bin(names: &[&str]) -> Option<PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    for dir in search_path().split(':') {
        for n in names {
            let p = Path::new(dir).join(n);
            if p.metadata().is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0) {
                return Some(p);
            }
        }
    }
    None
}

/// Runs a program the way the person's terminal would (their PATH), with a time limit.
async fn run(bin: &Path, args: &[&str], limit: Duration) -> Option<(bool, String)> {
    let child = tokio::process::Command::new(bin)
        .args(args)
        .env("PATH", search_path())
        .env("NO_COLOR", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .output();
    let out = tokio::time::timeout(limit, child).await.ok()?.ok()?;
    let text = format!("{}\n{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    Some((out.status.success(), text.trim().to_string()))
}

fn first_line(s: &str) -> String {
    s.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or("").chars().take(160).collect()
}

async fn describe(a: &'static Agent) -> Value {
    let base = json!({
        "id": a.id, "name": a.name, "maker": a.maker, "docs": a.docs,
        "install": if a.install.is_empty() { Value::Null } else { json!(a.install) },
        "signIn": match a.sign_in { SignIn::Browser(_) => json!({ "kind": "browser" }), SignIn::Terminal(cmd) => json!({ "kind": "terminal", "command": cmd }) },
        "canSignOut": a.sign_out.is_some(),
    });
    let Some(bin) = find_bin(a.bins) else {
        let app = a.app.is_some_and(|p| Path::new(p).is_dir());
        return merge(base, json!({ "installed": false, "appInstalled": app, "auth": "unknown" }));
    };
    let version = run(&bin, &["--version"], Duration::from_secs(6)).await.map(|(_, t)| first_line(&t)).filter(|v| !v.is_empty());
    let (auth, account, note): (&str, Option<String>, Option<String>) = match a.status {
        Status::ClaudeJson => match run(&bin, &["auth", "status", "--json"], Duration::from_secs(8)).await {
            Some((_, t)) => {
                let v: Value = t.find('{').and_then(|i| serde_json::from_str(&t[i..t.rfind('}').map_or(t.len(), |j| j + 1)]).ok()).unwrap_or(Value::Null);
                let signed = v.get("loggedIn").and_then(Value::as_bool).unwrap_or(false);
                let who = ["email", "account", "organization"].iter().find_map(|k| v.get(*k).and_then(|x| x.as_str().map(str::to_string).or_else(|| x.get("email").and_then(Value::as_str).map(str::to_string))));
                let plan = v.get("subscriptionType").or_else(|| v.get("authMethod")).and_then(Value::as_str).map(str::to_string);
                (if v.is_null() { "unknown" } else if signed { "signed-in" } else { "signed-out" }, who, plan)
            }
            None => ("unknown", None, None),
        },
        Status::CodexStatus => match run(&bin, &["login", "status"], Duration::from_secs(8)).await {
            Some((ok, t)) if ok && t.to_lowercase().contains("logged in") => ("signed-in", None, Some(first_line(&t))),
            Some(_) => ("signed-out", None, None),
            None => ("unknown", None, None),
        },
        Status::AgyStatus => match run(&bin, &["login", "--status"], Duration::from_secs(8)).await {
            Some((true, t)) => {
                let email = regex::Regex::new(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
                    .ok()
                    .and_then(|re| re.find(&t).map(|m| m.as_str().to_string()));
                ("signed-in", email, Some(first_line(&t)).filter(|s| !s.is_empty()))
            }
            Some((false, _)) => ("signed-out", None, None),
            None => ("unknown", None, None),
        },
        Status::KiroWhoami => match run(&bin, &["whoami", "--format", "json"], Duration::from_secs(8)).await {
            Some((_, t)) => {
                let v: Value = t.find('{').and_then(|i| serde_json::from_str(&t[i..]).ok()).unwrap_or(Value::Null);
                match v.get("account") {
                    Some(Value::Null) => ("signed-out", None, None),
                    Some(acc) => ("signed-in", acc.get("email").and_then(Value::as_str).map(str::to_string), None),
                    None => ("unknown", None, None),
                }
            }
            None => ("unknown", None, None),
        },
        Status::File(rel) => {
            let p = home().join(rel);
            let has = std::fs::read(&p).ok().is_some_and(|b| b.len() > 2);
            (if has { "signed-in" } else { "signed-out" }, None, None)
        }
        Status::Unknown => ("unknown", None, None),
    };
    merge(base, json!({ "installed": true, "path": bin.to_string_lossy(), "version": version, "auth": auth, "account": account, "note": note }))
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
    exit: Option<i32>,
    pid: Option<u32>,
}

#[derive(Default)]
pub struct Agents {
    runs: Mutex<HashMap<String, Run>>,
    installs: Mutex<HashMap<String, Run>>,
}

/// Runs the agent's official CLI installer in the background (`POST /agents/{id}/install`).
/// Only executes the fixed, official command declared in `AGENTS`.
async fn start_install_flow(st: &Shared, a: &'static Agent) -> Response {
    if a.install.is_empty() {
        return error(StatusCode::BAD_REQUEST, "no_installer", &format!("{} must be installed from its website.", a.name));
    }
    if let Ok(inst) = st.agents.installs.lock() {
        if inst.get(a.id).is_some_and(|r| r.exit.is_none()) {
            return json_response(StatusCode::OK, json!({ "started": true, "alreadyRunning": true }));
        }
    }
    let mut path_parts: Vec<String> = vec![];
    if let Some(node_dir) = super::workspace::node_binary().and_then(|n| n.parent().map(|p| p.to_string_lossy().to_string())) {
        path_parts.push(node_dir);
    }
    path_parts.push(search_path().to_string());
    let npm_prefix = home().join(".npm-global");
    let _ = std::fs::create_dir_all(npm_prefix.join("bin"));

    let mut cmd = tokio::process::Command::new("/bin/bash");
    cmd.args(["-lc", a.install])
        .env("PATH", path_parts.join(":"))
        .env("NO_COLOR", "1")
        .env("CI", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(false);
    if a.install.starts_with("npm install -g ") {
        cmd.env("npm_config_prefix", &npm_prefix);
    }
    #[cfg(unix)]
    cmd.process_group(0);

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
            let mut lines = BufReader::new(stream).lines();
            while let Ok(Some(line)) = lines.next_line().await {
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
        let code = match tokio::time::timeout(Duration::from_secs(300), child.wait()).await {
            Ok(Ok(s)) => s.code().unwrap_or(-1),
            _ => {
                let _ = child.kill().await;
                -1
            }
        };
        if let Ok(mut inst) = st2.agents.installs.lock() {
            if let Some(r) = inst.get_mut(&id) {
                r.exit = Some(code);
            }
        }
        let _ = st2.events.send(json!({ "type": "agent-install", "id": id, "exit": code }));
    });
    json_response(StatusCode::OK, json!({ "started": true }))
}

/// Opens a command in Terminal (a `.command` file: no Apple Events permission needed). Only the
/// fixed commands in `AGENTS` are ever written here.
fn open_in_terminal(st: &Shared, id: &str, command: &str) -> Result<(), String> {
    let dir = std::env::temp_dir().join("overtcms-studio-agents");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let file = dir.join(format!("{id}.command"));
    let script = format!("#!/bin/zsh -il\n# OvertCMS Studio: sign in to an AI agent you use on this computer.\nclear\necho 'Running: {command}'\necho\n{command}\necho\necho 'You can close this window and go back to OvertCMS Studio.'\n");
    std::fs::write(&file, script).map_err(|e| e.to_string())?;
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?;
    }
    use tauri_plugin_opener::OpenerExt;
    st.app.opener().open_path(file.to_string_lossy(), None::<&str>).map_err(|e| e.to_string())
}

async fn start_browser_flow(st: &Shared, a: &'static Agent, args: &'static [&'static str]) -> Response {
    let Some(bin) = find_bin(a.bins) else { return error(StatusCode::NOT_FOUND, "not_installed", &format!("{} is not installed on this computer.", a.name)) };
    let child = tokio::process::Command::new(&bin)
        .args(args)
        .env("PATH", search_path())
        .env("NO_COLOR", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(false)
        .spawn();
    let mut child = match child {
        Ok(c) => c,
        Err(e) => return error(StatusCode::INTERNAL_SERVER_ERROR, "spawn_failed", &format!("Could not start {}: {e}", a.name)),
    };
    let id = a.id.to_string();
    if let Ok(mut runs) = st.agents.runs.lock() {
        runs.insert(id.clone(), Run { pid: child.id(), ..Run::default() });
    }
    let url_re = regex::Regex::new(r"https://[^\s'\x22<>]+").expect("url pattern");
    for stream in [child.stdout.take().map(|s| Box::new(s) as Box<dyn tokio::io::AsyncRead + Unpin + Send>), child.stderr.take().map(|s| Box::new(s) as Box<dyn tokio::io::AsyncRead + Unpin + Send>)].into_iter().flatten() {
        let (st2, id2, re) = (st.clone(), id.clone(), url_re.clone());
        tokio::spawn(async move {
            let mut lines = BufReader::new(stream).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if let Ok(mut runs) = st2.agents.runs.lock() {
                    if let Some(r) = runs.get_mut(&id2) {
                        if r.url.is_none() {
                            r.url = re.find(&line).map(|m| m.as_str().to_string());
                        }
                        r.lines.push(line.chars().take(300).collect());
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
        // Ten minutes is plenty to sign in; then the program goes.
        let code = match tokio::time::timeout(Duration::from_secs(600), child.wait()).await {
            Ok(Ok(s)) => s.code().unwrap_or(-1),
            _ => {
                let _ = child.kill().await;
                -1
            }
        };
        if let Ok(mut runs) = st2.agents.runs.lock() {
            if let Some(r) = runs.get_mut(&id) {
                r.exit = Some(code);
            }
        }
        let _ = st2.events.send(json!({ "type": "agent-sign-in", "id": id, "exit": code }));
    });
    json_response(StatusCode::OK, json!({ "started": true, "kind": "browser" }))
}

pub async fn handle(st: &Shared, method: &Method, rest: &[&str], req: Request<Body>) -> Response {
    match (method.clone(), rest) {
        (Method::GET, []) => {
            let all = futures_util::future::join_all(AGENTS.iter().map(describe)).await;
            json_response(StatusCode::OK, json!({ "agents": all, "chat": true }))
        }
        (Method::POST, [id, "chat"]) => {
            let Some(a) = agent(id) else { return error(StatusCode::NOT_FOUND, "unknown_agent", "No such agent.") };
            chat(st, a, req).await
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
                        if let Some(pid) = inst.remove(a.id).and_then(|r| if r.exit.is_none() { r.pid } else { None }) {
                            #[cfg(unix)]
                            unsafe {
                                libc::kill(-(pid as i32), libc::SIGTERM);
                            }
                        }
                    }
                    json_response(StatusCode::OK, json!({ "ok": true }))
                }
                (Method::POST, "sign-in") => match a.sign_in {
                    SignIn::Browser(args) => start_browser_flow(st, a, args).await,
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
                            Some(r) => json!({ "running": r.exit.is_none(), "exitCode": r.exit, "url": r.url, "lastLine": r.lines.last() }),
                            None => json!({ "running": false }),
                        },
                    )
                }
                (Method::DELETE, "sign-in") => {
                    if let Ok(mut runs) = st.agents.runs.lock() {
                        if let Some(pid) = runs.remove(a.id).and_then(|r| if r.exit.is_none() { r.pid } else { None }) {
                            // SAFETY: a plain signal to the sign-in program this app started.
                            unsafe {
                                libc::kill(pid as i32, libc::SIGTERM);
                            }
                        }
                    }
                    json_response(StatusCode::OK, json!({ "ok": true }))
                }
                (Method::POST, "sign-out") => match a.sign_out {
                    Some(SignIn::Browser(args)) => match find_bin(a.bins) {
                        Some(bin) => match run(&bin, args, Duration::from_secs(20)).await {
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

// Chatting through local AI accounts --------------------------------------------------------------

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ChatBody {
    #[serde(default)]
    system: String,
    #[serde(default)]
    prompt: String,
}

const MAX_CHAT_BODY: usize = 2 * 1024 * 1024;
const CHAT_TIMEOUT: Duration = Duration::from_secs(300);

fn strip_ansi_line(s: &str) -> String {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    RE.get_or_init(|| regex::Regex::new(r"\x1b\[[0-9;?]*[A-Za-z]").expect("ansi")).replace_all(s, "").to_string()
}

fn truncate_chars(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        s.to_string()
    } else {
        s.chars().take(max).collect()
    }
}

#[derive(Default)]
struct StreamAcc {
    streamed_chars: usize,
    saw_error: bool,
    codex_seen: HashMap<String, usize>,
}

fn parse_claude_line(line: &str, acc: &mut StreamAcc) -> Vec<Value> {
    let Ok(v) = serde_json::from_str::<Value>(line) else { return vec![] };
    let mut out = vec![];
    match v.get("type").and_then(Value::as_str).unwrap_or("") {
        "stream_event" => {
            let Some(ev) = v.get("event") else { return out };
            match ev.get("type").and_then(Value::as_str).unwrap_or("") {
                "content_block_delta" => {
                    if let Some(delta) = ev.get("delta") {
                        if delta.get("type").and_then(Value::as_str) == Some("text_delta") {
                            if let Some(t) = delta.get("text").and_then(Value::as_str) {
                                if !t.is_empty() {
                                    acc.streamed_chars += t.len();
                                    out.push(json!({ "type": "text", "text": t }));
                                }
                            }
                        }
                    }
                }
                "content_block_start" => {
                    if let Some(cb) = ev.get("content_block") {
                        if cb.get("type").and_then(Value::as_str) == Some("tool_use") {
                            let id = cb.get("id").and_then(Value::as_str).unwrap_or("tool");
                            let name = cb.get("name").and_then(Value::as_str).unwrap_or("tool");
                            out.push(json!({ "type": "tool", "id": id, "name": name }));
                        }
                    }
                }
                _ => {}
            }
        }
        "assistant" => {
            if acc.streamed_chars == 0 {
                if let Some(blocks) = v.get("message").and_then(|m| m.get("content")).and_then(Value::as_array) {
                    for b in blocks {
                        if b.get("type").and_then(Value::as_str) == Some("text") {
                            if let Some(t) = b.get("text").and_then(Value::as_str) {
                                if !t.is_empty() {
                                    acc.streamed_chars += t.len();
                                    out.push(json!({ "type": "text", "text": t }));
                                }
                            }
                        }
                    }
                }
            }
        }
        "result" => {
            let is_err = v.get("is_error").and_then(Value::as_bool).unwrap_or(false);
            let text = v.get("result").and_then(Value::as_str).unwrap_or("").trim();
            if is_err {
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
        "item.updated" | "item.completed" => {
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
                }
            }
        }
        "error" | "turn.failed" => {
            acc.saw_error = true;
            let msg = v
                .get("message")
                .or_else(|| v.get("error").and_then(|e| e.get("message")))
                .and_then(Value::as_str)
                .unwrap_or("Codex returned an error.");
            out.push(json!({ "type": "error", "message": msg }));
        }
        _ => {}
    }
    out
}

fn parse_gemini_line(line: &str, acc: &mut StreamAcc) -> Vec<Value> {
    let Ok(v) = serde_json::from_str::<Value>(line) else {
        let clean = strip_ansi_line(line);
        if !clean.trim().is_empty() {
            acc.streamed_chars += clean.len();
            return vec![json!({ "type": "text", "text": format!("{clean}\n") })];
        }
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
        "error" => {
            acc.saw_error = true;
            let msg = v
                .get("error")
                .and_then(|e| e.get("message").or(Some(e)))
                .or_else(|| v.get("message"))
                .and_then(Value::as_str)
                .unwrap_or("OpenCode returned an error.");
            out.push(json!({ "type": "error", "message": msg }));
        }
        _ => {}
    }
    out
}

fn parse_antigravity_line(line: &str, acc: &mut StreamAcc) -> Vec<Value> {
    let Ok(v) = serde_json::from_str::<Value>(line) else { return vec![] };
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
                if su.get("step_type").and_then(Value::as_str) == Some("tool") && su.get("state").and_then(Value::as_str) == Some("ACTIVE") {
                    if let Some(name) = su.get("tool_name").and_then(Value::as_str) {
                        let id = su.get("step_index").map(|i| i.to_string()).unwrap_or_default();
                        out.push(json!({ "type": "tool", "id": id, "name": name }));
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

async fn chat(st: &Shared, a: &'static Agent, req: Request<Body>) -> Response {
    let Some(bin) = find_bin(a.bins) else {
        return error(StatusCode::NOT_FOUND, "not_installed", &format!("{} is not installed on this computer.", a.name));
    };
    let bytes = match axum::body::to_bytes(req.into_body(), MAX_CHAT_BODY).await {
        Ok(b) => b,
        Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "too_large", "Prompt is too large."),
    };
    let body: ChatBody = match serde_json::from_slice(&bytes) {
        Ok(b) => b,
        Err(e) => return error(StatusCode::BAD_REQUEST, "invalid_json", &e.to_string()),
    };
    let prompt = body.prompt.trim().to_string();
    if prompt.is_empty() {
        return error(StatusCode::BAD_REQUEST, "empty_prompt", "prompt is required");
    }
    let system = truncate_chars(body.system.trim(), 32_000);
    let combined = if system.is_empty() { prompt.clone() } else { format!("{system}\n\n{prompt}") };

    let active_conn = st.active();
    let workspace_root: Option<PathBuf> = active_conn
        .as_ref()
        .and_then(|c| c.active_workspace_dir())
        .and_then(|d| std::fs::canonicalize(d).ok())
        .filter(|p| p.is_dir());

    let cwd = match &workspace_root {
        Some(r) => r.clone(),
        None => {
            let tmp = std::env::temp_dir().join("overtcms-studio-agent-cwd");
            let _ = std::fs::create_dir_all(&tmp);
            tmp
        }
    };

    let mut cmd = tokio::process::Command::new(&bin);
    cmd.current_dir(&cwd)
        .env("PATH", search_path())
        .env("NO_COLOR", "1")
        .env_remove("CLAUDECODE")
        .env_remove("CLAUDE_CODE_ENTRYPOINT")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some(c) = &active_conn {
        cmd.env("OVERTCMS_SITE", c.active_site_slug());
        if let Some(u) = &c.core_url {
            cmd.env("OVERTCMS_URL", u);
        }
    }
    #[cfg(unix)]
    cmd.process_group(0);

    let stdin_payload: Option<String>;
    match a.id {
        "claude" => {
            cmd.args(["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--permission-mode", "acceptEdits"]);
            if !system.is_empty() {
                cmd.args(["--append-system-prompt", &system]);
            }
            cmd.stdin(Stdio::piped());
            stdin_payload = Some(prompt);
        }
        "codex" => {
            cmd.args(["exec", "--json", "--full-auto", "--skip-git-repo-check", "-"]);
            cmd.stdin(Stdio::piped());
            stdin_payload = Some(combined);
        }
        "antigravity" => {
            let msg = truncate_chars(&combined, 48_000);
            cmd.args(["-p", &msg, "--output-format", "stream-json", "--mode", "accept-edits"]);
            cmd.stdin(Stdio::null());
            stdin_payload = None;
        }
        "gemini" => {
            cmd.args(["-p", "", "--output-format", "stream-json", "--yolo"]);
            cmd.stdin(Stdio::piped());
            stdin_payload = Some(combined);
        }
        "opencode" => {
            let msg = truncate_chars(&combined, 48_000);
            cmd.args(["run", "--format", "json", "--dir", &cwd.to_string_lossy(), &msg]);
            cmd.stdin(Stdio::null());
            stdin_payload = None;
        }
        "kiro" => {
            cmd.args(["chat", "--no-interactive", "--trust-all-tools"]);
            cmd.stdin(Stdio::piped());
            stdin_payload = Some(combined);
        }
        _ => {
            let msg = truncate_chars(&combined, 48_000);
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
    let kill_agent_group = |pid: Option<u32>| {
        #[cfg(unix)]
        if let Some(p) = pid {
            unsafe {
                libc::kill(-(p as i32), libc::SIGTERM);
            }
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_secs(2)).await;
                unsafe {
                    libc::kill(-(p as i32), libc::SIGKILL);
                }
            });
        }
        #[cfg(not(unix))]
        let _ = pid;
    };

    let (tx, rx) = tokio::sync::mpsc::channel::<Value>(128);
    let st2 = st.clone();
    let agent_id = a.id;
    let agent_name = a.name;

    tokio::spawn(async move {
        if let (Some(mut stdin), Some(payload)) = (child.stdin.take(), stdin_payload) {
            let _ = stdin.write_all(payload.as_bytes()).await;
            let _ = stdin.shutdown().await;
            drop(stdin);
        }

        let stderr_handle = child.stderr.take().map(|err_stream| {
            tokio::spawn(async move {
                let mut lines = BufReader::new(err_stream).lines();
                let mut tail: Vec<String> = vec![];
                while let Ok(Some(line)) = lines.next_line().await {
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
        if let Some(out_stream) = child.stdout.take() {
            let mut lines = BufReader::new(out_stream).lines();
            let deadline = tokio::time::Instant::now() + CHAT_TIMEOUT;
            loop {
                tokio::select! {
                    biased;
                    _ = tx.closed() => {
                        aborted = true;
                        kill_agent_group(child_pid);
                        let _ = child.kill().await;
                        break;
                    }
                    res = tokio::time::timeout_at(deadline, lines.next_line()) => {
                        match res {
                            Ok(Ok(Some(line))) => {
                                for ev in parse_agent_line(agent_id, &line, &mut acc) {
                                    if tx.send(ev).await.is_err() {
                                        aborted = true;
                                        kill_agent_group(child_pid);
                                        let _ = child.kill().await;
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
                                kill_agent_group(child_pid);
                                let _ = child.kill().await;
                                let _ = tx.send(json!({ "type": "error", "message": format!("{agent_name} timed out.") })).await;
                                break;
                            }
                        }
                    }
                }
            }
        }

        let status = tokio::time::timeout(Duration::from_secs(10), child.wait()).await.ok().and_then(|r| r.ok());
        let stderr_text = match stderr_handle {
            Some(h) => h.await.unwrap_or_default(),
            None => String::new(),
        };

        let mut workspace_changed = false;
        if let Some(root) = workspace_root {
            let repo = super::workspace::Snapshots::of(&st2, &root);
            let (prev, next) = repo.commit(&format!("studio: {agent_name} edit"));
            workspace_changed = !prev.is_empty() && !next.is_empty() && prev != next;
        }
        if aborted {
            return;
        }

        if !status.is_some_and(|s| s.success()) && !acc.saw_error && acc.streamed_chars == 0 {
            let msg = if stderr_text.trim().is_empty() {
                format!("{agent_name} exited without a reply. Make sure you are signed in to {agent_name}.")
            } else {
                truncate_chars(stderr_text.trim(), 400)
            };
            let _ = tx.send(json!({ "type": "error", "message": msg })).await;
        } else {
            let _ = tx.send(json!({ "type": "done", "workspaceChanged": workspace_changed })).await;
        }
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
}
