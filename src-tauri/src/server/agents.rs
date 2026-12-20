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
use axum::http::{Method, StatusCode};
use axum::response::Response;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, BufReader};

/// How an agent tells whether someone is signed in, without starting anything.
#[derive(Clone, Copy)]
enum Status {
    /// `claude auth status --json`: `{"loggedIn": true, "email": …}`.
    ClaudeJson,
    /// `codex login status`: exit 0, "Logged in using …".
    CodexStatus,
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
        install: "npm install -g @anthropic-ai/claude-code",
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
        bins: &["agy", "antigravity"],
        status: Status::Unknown,
        sign_in: SignIn::Terminal("agy"),
        sign_out: None,
        install: "",
        docs: "https://antigravity.google",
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
        install: "npm install -g opencode-ai",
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
        install: "",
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
fn search_path() -> &'static str {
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

fn find_bin(names: &[&str]) -> Option<PathBuf> {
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

pub async fn handle(st: &Shared, method: &Method, rest: &[&str]) -> Response {
    match (method.clone(), rest) {
        (Method::GET, []) => {
            let all = futures_util::future::join_all(AGENTS.iter().map(describe)).await;
            // `chat`: whether Studio can chat through these agents yet. The next step turns it on
            // (DESKTOP.md, "AI through the person's own accounts"); until then they sign in here and
            // the chat uses a key.
            json_response(StatusCode::OK, json!({ "agents": all, "chat": false }))
        }
        (m, [id, action]) => {
            let Some(a) = agent(id) else { return error(StatusCode::NOT_FOUND, "unknown_agent", "No such agent.") };
            match (m, *action) {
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
