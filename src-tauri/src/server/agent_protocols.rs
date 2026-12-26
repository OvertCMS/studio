//! Persistent bidirectional protocol drivers for Antigravity (`agy acp`), Codex (`codex app-server`),
//! and live mid-turn steering (`SteerHub`).
//!
//! Each driver uses `JsonRpcStdio` over stdio (pure Rust, zero Node dependency), wires Studio's
//! loopback HTTP MCP servers (`studio` + `overtcms`), streams token/tool/usage/rate-limit events
//! directly onto Studio's chat SSE stream, and enforces fail-closed workspace path containment on
//! interactive permission callbacks.
//!
//! A turn has two halves. Connecting (process, handshake, session) may fail in a way the plain CLI
//! would not, so the caller falls back to it; once the prompt is sent, the turn belongs to the driver.

use super::turns::{reach_of, Reach, Touch};
use super::agent_mcp::Answer;
use super::agents::{is_core_write_tool, resolve_antigravity_model_for_effort, ActiveChats, ChatPidGuard, CHAT_IDLE_TIMEOUT, CHAT_MAX_TIMEOUT};
use super::jsonrpc_stdio::{Envelope, InboundRpc, JsonRpcStdio, RpcError};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};
use tokio::time::Instant;

/// How long a follow-up waits for the agent to say it took it.
const STEER_TIMEOUT: Duration = Duration::from_secs(12);
/// Follow-ups may run past the prompt that started the turn.
const PROMPT_STEERING_RELEASE: [u32; 3] = [1, 5, 0];
/// Client MCP servers load lazily unless they are named, from this release on.
const EAGER_MCP_RELEASE: [u32; 3] = [1, 5, 26];
const METHOD_NOT_FOUND: i64 = -32601;
const AUTH_REQUIRED: i64 = -32000;

/// A follow-up for a running turn, and where to say whether the agent took it.
pub struct SteerRequest {
    pub message: String,
    pub taken: oneshot::Sender<bool>,
}

/// Registry of live active turns that support native mid-turn steering without killing the CLI.
#[derive(Clone, Default)]
pub struct SteerHub {
    senders: Arc<Mutex<HashMap<String, mpsc::UnboundedSender<SteerRequest>>>>,
}

/// Takes the run off the registry when its turn ends, however it ends.
pub struct SteerSlot {
    hub: SteerHub,
    run_id: String,
    rx: mpsc::UnboundedReceiver<SteerRequest>,
}

impl Drop for SteerSlot {
    fn drop(&mut self) {
        if let Ok(mut m) = self.hub.senders.lock() {
            m.remove(&self.run_id);
        }
    }
}

impl SteerHub {
    pub fn register(&self, run_id: &str) -> SteerSlot {
        let (tx, rx) = mpsc::unbounded_channel();
        if let Ok(mut m) = self.senders.lock() {
            m.insert(run_id.to_string(), tx);
        }
        SteerSlot { hub: self.clone(), run_id: run_id.to_string(), rx }
    }

    /// Hands the message to the run, and says whether the agent accepted it.
    pub async fn steer(&self, run_id: &str, message: String) -> bool {
        let Some(tx) = self.senders.lock().ok().and_then(|m| m.get(run_id).cloned()) else { return false };
        let (taken, answer) = oneshot::channel();
        if tx.send(SteerRequest { message, taken }).is_err() {
            return false;
        }
        matches!(tokio::time::timeout(STEER_TIMEOUT, answer).await, Ok(Ok(true)))
    }
}

/// The next follow-up, or never: a run without a slot (or whose slot closed) must not spin the loop.
async fn next_steer(slot: &mut Option<SteerSlot>) -> SteerRequest {
    if let Some(s) = slot.as_mut() {
        if let Some(req) = s.rx.recv().await {
            return req;
        }
        *slot = None;
    }
    std::future::pending().await
}

type AskFuture = Pin<Box<dyn Future<Output = Answer> + Send>>;
type AskFn = Arc<dyn Fn(mpsc::Sender<Value>, &'static str, Value) -> AskFuture + Send + Sync>;

/// What a driver needs of Studio.
#[derive(Clone)]
pub struct TurnHost {
    pub config_dir: PathBuf,
    pub version: String,
    pub steer_hub: SteerHub,
    pub active_chats: ActiveChats,
    /// Shows a card in the chat and waits for the person's answer.
    pub ask: AskFn,
    /// Told of each tool that starts or finishes and may change files.
    pub touch: Arc<dyn Fn(Touch) + Send + Sync>,
}


// ------------------------------------------------------------------------------------- questions

/// An agent's questions as the chat's card takes them: every question with an id of its own.
pub fn questions_for_card(input: &Value) -> Value {
    let raw = input.get("questions").and_then(Value::as_array).cloned().unwrap_or_default();
    let mut used: HashSet<String> = HashSet::new();
    let questions: Vec<Value> = raw
        .iter()
        .enumerate()
        .map(|(i, q)| {
            let named = q.get("id").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty() && !used.contains(*s));
            let mut id = named.map(str::to_string).unwrap_or_else(|| format!("q{}", i + 1));
            while used.contains(&id) {
                id.push('_');
            }
            used.insert(id.clone());
            let many = ["multiSelect", "multiple"].iter().any(|k| q.get(*k).and_then(Value::as_bool) == Some(true));
            json!({
                "id": id,
                "question": q.get("question").cloned().unwrap_or(Value::Null),
                "options": q.get("options").filter(|o| o.is_array()).cloned().unwrap_or_else(|| json!([])),
                "multiSelect": many,
            })
        })
        .collect();
    let title = input
        .get("title")
        .or_else(|| raw.first().filter(|_| raw.len() == 1).and_then(|q| q.get("header")))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Question");
    json!({ "title": title, "questions": questions })
}

/// The card's answers by question, each a list. The chat sends `{"answers": {id: "x" | ["x", "y"]}}`.
fn answers_by_question(result: Option<&str>) -> HashMap<String, Vec<String>> {
    let parsed: Value = result.and_then(|s| serde_json::from_str(s).ok()).unwrap_or(Value::Null);
    let map = parsed.get("answers").filter(|a| a.is_object()).unwrap_or(&parsed);
    map.as_object()
        .into_iter()
        .flatten()
        .map(|(id, v)| {
            let list = match v {
                Value::String(s) if !s.trim().is_empty() => vec![s.clone()],
                Value::Array(a) => a.iter().filter_map(Value::as_str).map(str::to_string).collect(),
                _ => vec![],
            };
            (id.clone(), list)
        })
        .collect()
}

fn question_ids(card: &Value) -> Vec<String> {
    card.get("questions")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|q| q.get("id").and_then(Value::as_str).map(str::to_string))
        .collect()
}

/// Codex's reply: `{"answers": {id: {"answers": ["x"]}}}`.
pub fn codex_question_reply(card: &Value, result: Option<&str>) -> Value {
    let given = answers_by_question(result);
    let answers: Map<String, Value> = question_ids(card)
        .into_iter()
        .filter_map(|id| given.get(&id).map(|list| (id, json!({ "answers": list }))))
        .collect();
    json!({ "answers": answers })
}

/// OpenCode's reply: `{"answers": [["x"], ["y", "z"]]}`, one list per question in the order asked.
pub fn opencode_question_reply(card: &Value, result: Option<&str>) -> Value {
    let mut given = answers_by_question(result);
    let answers: Vec<Vec<String>> = question_ids(card).iter().map(|id| given.remove(id).unwrap_or_default()).collect();
    json!({ "answers": answers })
}

// ------------------------------------------------------------------------------------- containment

/// Fail-closed symlink-aware workspace containment check for permission callbacks.
pub fn is_path_inside_workspace(raw: &str, workspace_root: Option<&Path>, approved_folders: &[PathBuf]) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return false;
    }
    let p = PathBuf::from(trimmed);
    let candidate = if p.is_absolute() {
        p
    } else if let Some(root) = workspace_root {
        root.join(p)
    } else {
        return false;
    };
    let canonical = canonicalize_with_ancestor(&candidate);
    let Some(canon) = canonical else {
        return false;
    };
    if super::local_files::is_denied_secret_path(&canon) {
        return false;
    }
    if let Some(root) = workspace_root {
        if let Ok(root_c) = crate::process_guard::canonicalize_clean(root) {
            if crate::process_guard::path_starts_with(&canon, &root_c) {
                return true;
            }
        }
    }
    approved_folders.iter().any(|dir| {
        crate::process_guard::canonicalize_clean(dir)
            .ok()
            .is_some_and(|dc| crate::process_guard::path_starts_with(&canon, &dc))
    })
}

fn canonicalize_with_ancestor(path: &Path) -> Option<PathBuf> {
    if let Ok(c) = crate::process_guard::canonicalize_clean(path) {
        return Some(c);
    }
    // Fail closed on parent-dir traversal in nonexistent paths: on Windows, GetFullPathNameW
    // collapses `nonexistent\..` lexically before checking the filesystem.
    if path.components().any(|c| matches!(c, std::path::Component::ParentDir)) {
        return None;
    }
    let mut cur = crate::process_guard::strip_windows_verbatim_prefix(path.to_path_buf());
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    while let Some(name) = cur.file_name() {
        tail.push(name.to_os_string());
        if !cur.pop() {
            break;
        }
        if let Ok(base) = crate::process_guard::canonicalize_clean(&cur) {
            let mut out = base;
            for part in tail.into_iter().rev() {
                if part == ".." {
                    return None;
                }
                if part != "." {
                    out.push(part);
                }
            }
            return Some(out);
        }
    }
    None
}


// ------------------------------------------------------------------------------------- the turn

/// Why a session could not be opened, and what the caller should do about it.
#[derive(Debug)]
pub struct ConnectError {
    pub message: String,
    /// The saved session is gone: ask again with the whole conversation.
    pub session_invalid: bool,
    /// This CLI does not speak the protocol (or not well enough): run it the plain way.
    pub fallback_to_cli: bool,
}

impl ConnectError {
    fn fallback(message: impl Into<String>) -> Self {
        Self { message: message.into(), session_invalid: false, fallback_to_cli: true }
    }
    fn stale_session(message: impl Into<String>) -> Self {
        Self { message: message.into(), session_invalid: true, fallback_to_cli: false }
    }
    fn sign_in(agent: &str) -> Self {
        Self {
            message: format!("{agent} is not signed in. Open the model picker, sign in to {agent}, then send your message again."),
            session_invalid: false,
            fallback_to_cli: false,
        }
    }
}

pub struct ProtocolTurnResult {
    pub session_id: String,
    pub core_changed: bool,
    pub streamed_chars: usize,
    pub error: Option<String>,
}

pub struct TurnParams {
    pub cwd: PathBuf,
    pub workspace_root: Option<PathBuf>,
    pub system: String,
    pub prompt: String,
    pub model: Option<String>,
    pub thinking_level: Option<String>,
    pub resume_session_id: Option<String>,
    pub full_access: bool,
    /// Files and folders outside the site the person let this chat read.
    pub approved_paths: Vec<PathBuf>,
    pub studio_mcp_url: String,
    pub studio_mcp_token: String,
    pub core_mcp_url: Option<String>,
    pub site_slug: String,
    pub run_id: Option<String>,
    /// Attached images: media type and base64.
    pub images: Vec<(String, String)>,
    /// The same images where they were saved, for agents that read them from disk.
    pub image_paths: Vec<PathBuf>,
}

/// The running CLI. Counted as active work until dropped, and never left behind.
struct AgentProcess {
    rpc: Arc<JsonRpcStdio>,
    inbound: mpsc::UnboundedReceiver<InboundRpc>,
    _active: ChatPidGuard,
}

impl AgentProcess {
    fn start(host: &TurnHost, cmd: tokio::process::Command, kind: &str, envelope: Envelope) -> Result<Self, ConnectError> {
        let (rpc, inbound) = JsonRpcStdio::spawn(cmd, &host.config_dir, kind, envelope).map_err(ConnectError::fallback)?;
        let active = host.active_chats.track(rpc.pid());
        Ok(Self { rpc, inbound, _active: active })
    }
}

impl Drop for AgentProcess {
    fn drop(&mut self) {
        self.rpc.shutdown_detached();
    }
}

/// A connected agent session, ready for its prompt.
pub enum AgentSession {
    Antigravity(AcpSession),
    Codex(CodexSession),
}

impl AgentSession {
    pub async fn connect(agent_id: &str, host: &TurnHost, cmd: tokio::process::Command, params: &TurnParams, tx: &mpsc::Sender<Value>) -> Result<Self, ConnectError> {
        if agent_id == "antigravity" {
            AcpSession::connect(host, cmd, params, tx).await.map(Self::Antigravity)
        } else {
            CodexSession::connect(host, cmd, params).await.map(Self::Codex)
        }
    }

    /// Sends the prompt and streams the turn. The process is stopped when this returns.
    pub async fn run(&mut self, host: &TurnHost, params: &TurnParams, tx: &mpsc::Sender<Value>) -> ProtocolTurnResult {
        match self {
            Self::Antigravity(s) => s.run(host, params, tx).await,
            Self::Codex(s) => s.run(host, params, tx).await,
        }
    }
}

struct Clock {
    last_event: Instant,
    hard: Instant,
}

impl Clock {
    fn start() -> Self {
        let now = Instant::now();
        Self { last_event: now, hard: now + CHAT_MAX_TIMEOUT }
    }
    fn touch(&mut self) {
        self.last_event = Instant::now();
    }
    fn deadline(&self) -> Instant {
        (self.last_event + CHAT_IDLE_TIMEOUT).min(self.hard)
    }
}

fn stderr_error(stderr: &str, fallback: &str) -> String {
    let clean: String = stderr.trim().chars().take(400).collect();
    if clean.is_empty() { fallback.to_string() } else { clean }
}

async fn emit(tx: &mpsc::Sender<Value>, event: Value) {
    let _ = tx.send(event).await;
}

// ------------------------------------------------------------------------------------- Antigravity

fn parse_release(raw: &str) -> Option<[u32; 3]> {
    let mut parts = raw.trim().trim_start_matches('v').splitn(3, '.').map(|p| {
        let digits: String = p.chars().take_while(char::is_ascii_digit).collect();
        digits.parse::<u32>().ok()
    });
    Some([parts.next()??, parts.next()??, parts.next().flatten().unwrap_or(0)])
}

/// Studio's own tool a permission request names, when it is one of Studio's servers' and nothing else.
/// A request that carries a shell command is never one, whatever its title says.
fn studio_mcp_tool(title: &str, input: &Value) -> Option<String> {
    if ["CommandLine", "commandLine", "command_line", "command"].iter().any(|k| input.get(*k).is_some()) {
        return None;
    }
    let owned = |server: &str, tool: &str| match server {
        "studio" => tool.starts_with("studio_"),
        "overtcms" => tool.starts_with("cms_"),
        _ => false,
    };
    let title = title.trim();
    let title = title.strip_suffix('?').unwrap_or(title);
    let word = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
    if let Some(tool) = title.strip_prefix("MCP Tool ") {
        let server = input.get("ServerName").and_then(Value::as_str)?;
        let same = input.get("ToolName").and_then(Value::as_str) == Some(tool);
        return (word(tool) && same && owned(server, tool)).then(|| tool.to_string());
    }
    let rest = title.strip_prefix("Run mcp_")?;
    let (server, tool) = rest.split_once('_')?;
    (word(tool) && owned(server, tool)).then(|| tool.to_string())
}

/// Every file a tool call says it touches; `None` when it names something that is not a path.
fn tool_call_paths(call: &Value) -> Option<Vec<String>> {
    let mut out = vec![];
    let mut take = |v: &Value| match v.as_str().map(str::trim) {
        Some(s) if !s.is_empty() => {
            let normalized = s
                .strip_prefix("file://")
                .map(|rest| {
                    let b = rest.as_bytes();
                    if b.len() >= 3 && b[0] == b'/' && b[1].is_ascii_alphabetic() && b[2] == b':' {
                        &rest[1..]
                    } else {
                        rest
                    }
                })
                .unwrap_or(s);
            out.push(normalized.to_string());
            true
        }
        _ => false,
    };
    for loc in call.get("locations").and_then(Value::as_array).into_iter().flatten() {
        if !take(loc.get("path").unwrap_or(&Value::Null)) {
            return None;
        }
    }
    for part in call.get("content").and_then(Value::as_array).into_iter().flatten() {
        if part.get("type").and_then(Value::as_str) == Some("diff") && !take(part.get("path").unwrap_or(&Value::Null)) {
            return None;
        }
    }
    let input = call.get("rawInput").unwrap_or(&Value::Null);
    for key in ["path", "filePath", "file_path", "AbsolutePath", "TargetFile", "SearchPath", "SearchDirectory", "DirectoryPath"] {
        if let Some(v) = input.get(key).filter(|v| !v.is_null()) {
            if !take(v) {
                return None;
            }
        }
    }
    Some(out)
}

/// What a tool call may change, by its kind or the diff it carries.
fn acp_reach(call: &Value) -> Option<Reach> {
    let input = call.get("rawInput").unwrap_or(&Value::Null);
    let has = |keys: &[&str]| keys.iter().any(|k| input.get(*k).is_some());
    let diff = call.get("content").and_then(Value::as_array).is_some_and(|c| c.iter().any(|p| p.get("type").and_then(Value::as_str) == Some("diff")));
    match call.get("kind").and_then(Value::as_str).unwrap_or("") {
        "read" | "search" | "fetch" | "think" => None,
        "execute" => Some(Reach::Anything),
        "edit" | "delete" | "move" => Some(tool_call_paths(call).filter(|p| !p.is_empty()).map_or(Reach::Anything, Reach::Files)),
        _ if has(&["CommandLine", "commandLine", "command_line", "command"]) => Some(Reach::Anything),
        _ if diff || has(&["TargetFile"]) => tool_call_paths(call).filter(|p| !p.is_empty()).map(Reach::Files),
        _ => None,
    }
}

/// A path as the site's folder names it, when it is in there.
fn path_in_site(raw: &str, root: &Path) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let full = canonicalize_with_ancestor(&root.join(trimmed))?;
    let root_c = crate::process_guard::canonicalize_clean(root).ok()?;
    let rel = crate::process_guard::strip_prefix_ci(&full, &root_c)?;
    Some(crate::process_guard::to_slash_rel(&rel))
}

/// Whether this edit only changes what the site shows: never its setup or a whole folder, and no code
/// the rules refuse.
fn edits_only_the_site(call: &Value, paths: &[String], workspace_root: Option<&Path>) -> bool {
    let Some(root) = workspace_root else { return false };
    let refused = |path: &str, before: &str, after: &str| path_in_site(path, root).is_none_or(|rel| super::workspace::edit_refusal(&rel, before, after).is_some());
    let text = |part: &Value, key: &str| part.get(key).and_then(Value::as_str).unwrap_or("").to_string();
    !paths.iter().any(|p| root.join(p).is_dir() || refused(p, "", ""))
        && !call.get("content").and_then(Value::as_array).into_iter().flatten().any(|part| {
            part.get("type").and_then(Value::as_str) == Some("diff") && refused(&text(part, "path"), &text(part, "oldText"), &text(part, "newText"))
        })
}

/// What runs without asking: Studio's own tools (they ask for themselves), reads inside the site
/// folder, edits there that only change what the site shows, and reads (never edits) of what the person
/// already allowed outside it.
fn acp_call_is_preapproved(call: &Value, workspace_root: Option<&Path>, approved_paths: &[PathBuf]) -> bool {
    let input = call.get("rawInput").unwrap_or(&Value::Null);
    if studio_mcp_tool(call.get("title").and_then(Value::as_str).unwrap_or(""), input).is_some() {
        return true;
    }
    match call.get("kind").and_then(Value::as_str).unwrap_or("") {
        "think" => true,
        kind @ ("read" | "search" | "edit" | "delete" | "move") => {
            let outside: &[PathBuf] = if matches!(kind, "read" | "search") { approved_paths } else { &[] };
            tool_call_paths(call).is_some_and(|paths| {
                !paths.is_empty()
                    && paths.iter().all(|p| is_path_inside_workspace(p, workspace_root, outside))
                    && (matches!(kind, "read" | "search") || edits_only_the_site(call, &paths, workspace_root))
            })
        }
        _ => false,
    }
}

/// What the approval card shows for a tool call.
fn acp_permission_card(call: &Value) -> Value {
    let input = call.get("rawInput").unwrap_or(&Value::Null);
    let pick = |keys: &[&str]| keys.iter().find_map(|k| input.get(*k).and_then(Value::as_str)).map(str::to_string);
    let command = pick(&["CommandLine", "commandLine", "command_line", "command"]);
    json!({
        "title": call.get("title").and_then(Value::as_str).unwrap_or(""),
        "kind": if command.is_some() { "command" } else { call.get("kind").and_then(Value::as_str).unwrap_or("tool") },
        "command": command,
        "cwd": pick(&["Cwd", "cwd", "WorkingDirectory", "working_dir", "workingDir"]),
        "files": tool_call_paths(call).unwrap_or_default(),
        "input": input,
    })
}

fn option_id(options: &[Value], kinds: &[&str]) -> Option<String> {
    kinds.iter().find_map(|k| {
        options
            .iter()
            .find(|o| o.get("kind").and_then(Value::as_str) == Some(k))
            .and_then(|o| o.get("optionId").and_then(Value::as_str))
            .map(str::to_string)
    })
}

fn selected(option: Option<String>) -> Value {
    match option {
        Some(id) => json!({ "outcome": { "outcome": "selected", "optionId": id } }),
        None => json!({ "outcome": { "outcome": "cancelled" } }),
    }
}

fn config_values(options: &Value, matches: impl Fn(&Value) -> bool) -> Option<(String, Vec<String>)> {
    let opt = options.as_array()?.iter().find(|o| matches(o))?;
    let id = opt.get("id").and_then(Value::as_str)?.to_string();
    let mut values = vec![];
    for entry in opt.get("options").and_then(Value::as_array).into_iter().flatten() {
        let nested = entry.get("options").and_then(Value::as_array);
        for e in nested.map(|n| n.iter().collect::<Vec<_>>()).unwrap_or_else(|| vec![entry]) {
            values.extend(e.get("value").and_then(Value::as_str).map(str::to_string));
        }
    }
    Some((id, values))
}

/// The listed model the person's choice means: with its thinking level in the id, without, or its family.
fn acp_model_value(listed: &[String], model: &str, level: Option<&str>) -> String {
    let with_level = resolve_antigravity_model_for_effort(model, level);
    if listed.is_empty() || listed.contains(&with_level) {
        return with_level;
    }
    if listed.iter().any(|m| m == model) {
        return model.to_string();
    }
    listed
        .iter()
        .filter(|family| model.starts_with(&format!("{family}-")))
        .max_by_key(|family| family.len())
        .cloned()
        .unwrap_or(with_level)
}

/// Prompts still open in one turn. A follow-up is a second prompt: the agent ends the first one and
/// carries on under the new one, so the turn is over with the newest, not with the first to answer.
#[derive(Default)]
struct OpenPrompts {
    newest: u64,
    open: usize,
}

impl OpenPrompts {
    fn sent(&mut self) -> u64 {
        self.newest += 1;
        self.open += 1;
        self.newest
    }
    /// True when the turn is over.
    fn answered(&mut self, seq: u64, ok: bool) -> bool {
        self.open = self.open.saturating_sub(1);
        self.open == 0 || (ok && seq == self.newest)
    }
}

/// Antigravity 1.5+ returns JSON-RPC `-32603` with `"No browser is available here"` when no
/// credentials are stored and headless auth cannot open a browser; treat it like `-32000`.
fn is_antigravity_auth_error(err: &RpcError) -> bool {
    err.code == Some(AUTH_REQUIRED)
        || (err.code == Some(-32603) && err.message.starts_with("No browser is available here"))
}

pub struct AcpSession {
    process: AgentProcess,
    session_id: String,
    steers: bool,
    prompt_text: String,
}

impl AcpSession {
    /// Opens a session with Antigravity's native ACP protocol (`agy acp`): Studio's MCP servers, the
    /// system prompt, the chosen model, and the saved session when there is one.
    async fn connect(host: &TurnHost, mut cmd: tokio::process::Command, params: &TurnParams, tx: &mpsc::Sender<Value>) -> Result<Self, ConnectError> {
        const NAME: &str = "Antigravity";
        // The profile (and so the sign-in) is the one `GEMINI_HOME` names, as for every other `agy` call.
        cmd.arg("acp").env("PYTHONUNBUFFERED", "1").env("SSH_CONNECTION", "127.0.0.1 0 127.0.0.1 0");
        let process = AgentProcess::start(host, cmd, "agent-acp", Envelope::Versioned)?;
        let rpc = process.rpc.clone();
        let init = rpc
            .request(
                "initialize",
                json!({
                    "protocolVersion": 2,
                    "clientInfo": { "name": "overtcms-studio", "version": host.version },
                    "clientCapabilities": { "fs": { "readTextFile": false, "writeTextFile": false }, "terminal": false }
                }),
                Duration::from_secs(20),
            )
            .await
            .map_err(|e| ConnectError::fallback(e.message))?;

        // Authenticating with a saved sign-in answers at once; without one it waits for a browser.
        if let Err(e) = rpc.request("authenticate", json!({ "methodId": "oauth-personal" }), Duration::from_secs(15)).await {
            if e.code != Some(METHOD_NOT_FOUND) {
                return Err(ConnectError::sign_in(NAME));
            }
        }

        let release = init.pointer("/agentInfo/version").and_then(Value::as_str).and_then(parse_release);
        let since = |min: [u32; 3]| release.is_some_and(|r| r >= min);
        let bearer = json!({ "name": "Authorization", "value": format!("Bearer {}", params.studio_mcp_token) });
        let mut servers = vec![json!({ "type": "http", "name": "studio", "url": params.studio_mcp_url, "headers": [bearer] })];
        let mut eager = vec!["studio"];
        if let Some(core_url) = &params.core_mcp_url {
            servers.push(json!({
                "type": "http",
                "name": "overtcms",
                "url": core_url,
                "headers": [bearer, { "name": "X-OvertCMS-Site", "value": params.site_slug }]
            }));
            eager.push("overtcms");
        }
        let appends_system = init.pointer("/agentCapabilities/_meta/antigravity/systemPrompt/append").and_then(Value::as_bool) == Some(true);
        let mut meta = Map::new();
        if since(EAGER_MCP_RELEASE) {
            meta.insert("eagerMcpServers".into(), json!(eager));
        }
        if appends_system && !params.system.is_empty() {
            meta.insert("systemPrompt".into(), json!({ "append": params.system }));
        }
        let mut setup = json!({ "cwd": params.cwd.to_string_lossy(), "mcpServers": servers });
        if !meta.is_empty() {
            setup["_meta"] = json!({ "antigravity": meta });
        }

        let opened = match &params.resume_session_id {
            Some(saved) => {
                setup["sessionId"] = json!(saved);
                rpc.request("session/resume", setup, Duration::from_secs(20)).await
            }
            None => rpc.request("session/new", setup, Duration::from_secs(25)).await,
        };
        let session = opened.map_err(|e| {
            if is_antigravity_auth_error(&e) {
                ConnectError::sign_in(NAME)
            } else if e.code.is_some() && params.resume_session_id.is_some() {
                ConnectError::stale_session(e.message)
            } else {
                ConnectError::fallback(e.message)
            }
        })?;
        let session_id = session
            .get("sessionId")
            .and_then(Value::as_str)
            .map(str::to_string)
            .or_else(|| params.resume_session_id.clone())
            .ok_or_else(|| ConnectError::fallback("Antigravity returned an empty session id."))?;

        let mut options = session.get("configOptions").cloned().unwrap_or(Value::Null);
        if let Some(model) = &params.model {
            let (id, listed) = config_values(&options, |o| o.get("id").and_then(Value::as_str) == Some("model")).unwrap_or(("model".into(), vec![]));
            let value = acp_model_value(&listed, model, params.thinking_level.as_deref());
            match Self::configure(&rpc, &session_id, &id, &value).await {
                Ok(next) => {
                    if let Some(fresh) = next.get("configOptions").filter(|o| o.is_array()) {
                        options = fresh.clone();
                    }
                }
                Err(e) => emit(tx, json!({ "type": "notice", "message": format!("Antigravity could not switch to {model}, so it is using its default model. {}", e.message) })).await,
            }
        }
        if let Some(level) = &params.thinking_level {
            let level = if level == "minimal" { "low" } else { level };
            if let Some((id, listed)) = config_values(&options, |o| o.get("category").and_then(Value::as_str) == Some("thought_level")) {
                if listed.is_empty() || listed.iter().any(|l| l == level) {
                    if let Err(e) = Self::configure(&rpc, &session_id, &id, level).await {
                        emit(tx, json!({ "type": "notice", "message": format!("Antigravity could not set its thinking level. {}", e.message) })).await;
                    }
                }
            }
        }

        let first = params.resume_session_id.is_none();
        let prompt_text = if !appends_system && !params.system.is_empty() && first { format!("{}\n\n{}", params.system, params.prompt) } else { params.prompt.clone() };
        Ok(Self { process, session_id, steers: since(PROMPT_STEERING_RELEASE), prompt_text })
    }

    async fn configure(rpc: &JsonRpcStdio, session: &str, id: &str, value: &str) -> Result<Value, RpcError> {
        rpc.request("session/set_config_option", json!({ "sessionId": session, "configId": id, "value": value }), Duration::from_secs(10)).await
    }

    fn send_prompt(&self, seq: u64, blocks: Vec<Value>, done: &mpsc::UnboundedSender<(u64, Result<Value, RpcError>)>) {
        let (rpc, session, done) = (self.process.rpc.clone(), self.session_id.clone(), done.clone());
        tokio::spawn(async move {
            let res = rpc.request("session/prompt", json!({ "sessionId": session, "prompt": blocks }), CHAT_MAX_TIMEOUT).await;
            let _ = done.send((seq, res));
        });
    }

    async fn run(&mut self, host: &TurnHost, params: &TurnParams, tx: &mpsc::Sender<Value>) -> ProtocolTurnResult {
        let mut out = ProtocolTurnResult { session_id: self.session_id.clone(), core_changed: false, streamed_chars: 0, error: None };
        let mut blocks = vec![json!({ "type": "text", "text": self.prompt_text })];
        for (media_type, data) in &params.images {
            blocks.push(json!({ "type": "image", "mimeType": media_type, "data": data }));
        }
        let mut steer = params.run_id.as_deref().filter(|_| self.steers).map(|rid| host.steer_hub.register(rid));
        let (done_tx, mut done_rx) = mpsc::unbounded_channel();
        let mut prompts = OpenPrompts::default();
        self.send_prompt(prompts.sent(), blocks, &done_tx);
        let mut clock = Clock::start();

        loop {
            // What the agent already said comes before the news that it finished.
            tokio::select! {
                biased;
                _ = tx.closed() => {
                    let _ = self.process.rpc.notify("session/cancel", json!({ "sessionId": self.session_id }));
                    break;
                }
                msg = self.process.inbound.recv() => {
                    clock.touch();
                    match msg {
                        Some(InboundRpc::Closed { stderr }) => {
                            out.error = Some(stderr_error(&stderr, "Antigravity stopped unexpectedly."));
                            break;
                        }
                        Some(ev) => self.handle(host, params, tx, ev, &mut out).await,
                        None => break,
                    }
                }
                req = next_steer(&mut steer) => {
                    self.send_prompt(prompts.sent(), vec![json!({ "type": "text", "text": req.message })], &done_tx);
                    let _ = req.taken.send(true);
                }
                Some((seq, res)) = done_rx.recv() => {
                    clock.touch();
                    let over = prompts.answered(seq, res.is_ok());
                    match res {
                        Ok(val) => {
                            if let Some(usage) = extract_acp_usage(&val) {
                                emit(tx, json!({ "type": "usage", "usage": usage })).await;
                            }
                        }
                        Err(e) if seq == 1 && over => out.error = Some(e.message),
                        Err(e) if seq > 1 => emit(tx, json!({ "type": "notice", "message": format!("Antigravity did not take your follow-up: {}", e.message) })).await,
                        Err(_) => {}
                    }
                    if over {
                        break;
                    }
                }
                _ = tokio::time::sleep_until(clock.deadline()) => {
                    out.error = Some("Antigravity stopped responding and timed out.".into());
                    let _ = self.process.rpc.notify("session/cancel", json!({ "sessionId": self.session_id }));
                    break;
                }
            }
        }
        drop(steer);
        self.process.rpc.shutdown().await;
        out
    }

    async fn handle(&self, host: &TurnHost, params: &TurnParams, tx: &mpsc::Sender<Value>, ev: InboundRpc, out: &mut ProtocolTurnResult) {
        match ev {
            InboundRpc::Notification { method, params: p } if method == "session/update" => self.update(host, &p, tx, out).await,
            InboundRpc::Request { id, method, params: p } if method == "session/request_permission" => self.permission(host, params, tx, id, &p),
            InboundRpc::Request { id, method, .. } => {
                self.process.rpc.respond_error(id, METHOD_NOT_FOUND as i32, &format!("Unsupported client method: {method}"));
            }
            _ => {}
        }
    }

    async fn update(&self, host: &TurnHost, p: &Value, tx: &mpsc::Sender<Value>, out: &mut ProtocolTurnResult) {
        if p.get("sessionId").and_then(Value::as_str).is_some_and(|s| s != self.session_id) {
            return;
        }
        let upd = p.get("update").unwrap_or(p);
        let id = upd.get("toolCallId").and_then(Value::as_str).unwrap_or("tool");
        let is_call = matches!(upd.get("sessionUpdate").and_then(Value::as_str), Some("tool_call" | "tool_call_update"));
        if let Some(reach) = acp_reach(upd).filter(|_| is_call) {
            (host.touch)(Touch::start(id, reach));
        }
        match upd.get("sessionUpdate").and_then(Value::as_str).unwrap_or("") {
            "agent_message_chunk" => {
                if let Some(t) = upd.pointer("/content/text").and_then(Value::as_str).filter(|t| !t.is_empty()) {
                    out.streamed_chars += t.len();
                    emit(tx, json!({ "type": "text", "text": t })).await;
                }
            }
            "agent_thought_chunk" => emit(tx, json!({ "type": "thinking" })).await,
            "tool_call" => {
                let title = upd.get("title").and_then(Value::as_str).unwrap_or("tool");
                let input = upd.get("rawInput").cloned().unwrap_or_else(|| json!({}));
                let tool = studio_mcp_tool(title, &input);
                out.core_changed |= tool.as_deref().is_some_and(is_core_write_tool);
                emit(tx, json!({ "type": "tool", "id": id, "name": tool.as_deref().unwrap_or(title), "input": input })).await;
            }
            "tool_call_update" => {
                let status = upd.get("status").and_then(Value::as_str).unwrap_or("");
                if matches!(status, "completed" | "failed") {
                    (host.touch)(Touch::done(id));
                    emit(tx, json!({ "type": "tool_done", "id": id, "isError": status == "failed" })).await;
                }
            }
            "usage_update" => {
                if let Some(usage) = extract_acp_usage(upd) {
                    emit(tx, json!({ "type": "usage", "usage": usage })).await;
                }
            }
            _ => {}
        }
    }

    fn permission(&self, host: &TurnHost, params: &TurnParams, tx: &mpsc::Sender<Value>, id: Value, p: &Value) {
        let call = p.get("toolCall").cloned().unwrap_or(Value::Null);
        let options = p.get("options").and_then(Value::as_array).cloned().unwrap_or_default();
        let (rpc, ask, tx) = (self.process.rpc.clone(), host.ask.clone(), tx.clone());

        // The agent's own questions share this method: their options are answers, not permissions.
        if call.get("toolCallId").and_then(Value::as_str).is_some_and(|s| s.starts_with("interaction_")) {
            let follow_up = params.run_id.clone().filter(|_| self.steers).map(|rid| (host.steer_hub.clone(), rid));
            tokio::spawn(async move {
                let label = |o: &Value| o.get("name").and_then(Value::as_str).unwrap_or("").to_string();
                let card = questions_for_card(&json!({ "questions": [{
                    "question": call.get("title").and_then(Value::as_str).unwrap_or("Which one?"),
                    "options": options.iter().map(|o| json!({ "label": label(o) })).collect::<Vec<_>>(),
                }] }));
                let ans = ask(tx.clone(), "ask_user", card.clone()).await;
                let picked = answers_by_question(ans.result.as_deref()).remove("q1").and_then(|l| l.into_iter().next());
                let option = options
                    .iter()
                    .find(|o| ans.approved && picked.as_deref() == Some(label(o).as_str()))
                    .and_then(|o| o.get("optionId").and_then(Value::as_str))
                    .map(str::to_string);
                // This reply can only name an option. Words of the person's own go as a message, sent first:
                // a question that ends unanswered may end the turn.
                if let (None, Some(own)) = (&option, picked.filter(|p| ans.approved && !p.trim().is_empty())) {
                    let question = call.get("title").and_then(Value::as_str).unwrap_or("your question");
                    let message = format!("My answer to \"{question}\": {own}");
                    let taken = match follow_up {
                        Some((hub, run_id)) => hub.steer(&run_id, message).await,
                        None => false,
                    };
                    if !taken {
                        emit(&tx, json!({ "type": "notice", "message": "This version of Antigravity only takes one of its own options, so your typed answer did not reach it. Send it as a message." })).await;
                    }
                }
                rpc.respond(id, selected(option));
            });
            return;
        }

        // Only ever this once: what "for this chat" covers is remembered by the chat, not by the agent.
        let allow = option_id(&options, &["allow_once", "allow_always"]);
        if params.full_access || acp_call_is_preapproved(&call, params.workspace_root.as_deref(), &params.approved_paths) {
            rpc.respond(id, selected(allow));
            return;
        }
        let reject = option_id(&options, &["reject_once", "reject_always"]);
        tokio::spawn(async move {
            let ans = ask(tx, "agent_permission", acp_permission_card(&call)).await;
            rpc.respond(id, selected(if ans.approved { allow } else { reject }));
        });
    }
}

fn extract_acp_usage(v: &Value) -> Option<Value> {
    let u = v.get("usage").unwrap_or(v);
    let input = u.get("inputTokens").or_else(|| u.get("input_tokens")).and_then(Value::as_u64);
    let output = u.get("outputTokens").or_else(|| u.get("output_tokens")).and_then(Value::as_u64);
    let used = u
        .get("used")
        .or_else(|| u.get("totalTokens"))
        .and_then(Value::as_u64)
        .or_else(|| input.map(|i| i + output.unwrap_or(0)))?;
    let max = u.get("size").or_else(|| u.get("contextWindow")).and_then(Value::as_u64);
    Some(json!({
        "usedTokens": used,
        "maxTokens": max,
        "inputTokens": input,
        "outputTokens": output,
    }))
}


// ------------------------------------------------------------------------------------- Codex

/// Whether a notification is about this turn. A helper agent runs its own thread, and its end is not ours.
fn codex_event_is_ours(p: &Value, thread_id: &str, turn_id: Option<&str>) -> bool {
    if p.get("threadId").and_then(Value::as_str).is_some_and(|t| t != thread_id) {
        return false;
    }
    let about = p.pointer("/turn/id").or_else(|| p.get("turnId")).and_then(Value::as_str);
    match (about, turn_id) {
        (Some(a), Some(b)) => a == b,
        _ => true,
    }
}

fn codex_window_label(minutes: Option<u64>) -> String {
    match minutes {
        Some(10_080) => "Weekly usage".into(),
        Some(m) if m >= 1440 && m % 1440 == 0 => format!("{}-day usage", m / 1440),
        Some(m) if m >= 60 && m % 60 == 0 => format!("{}-hour usage", m / 60),
        Some(m) if m > 0 => format!("{m}-minute usage"),
        _ => "Usage".into(),
    }
}

fn codex_input(text: &str, images: &[PathBuf]) -> Value {
    let mut input = vec![json!({ "type": "text", "text": text })];
    input.extend(images.iter().map(|p| json!({ "type": "localImage", "path": p.to_string_lossy() })));
    json!(input)
}

/// What a command or a file change was announced with, for the approval that names only its id.
fn codex_item_detail(item: &Value) -> Value {
    let files: Vec<&str> = item
        .get("changes")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|c| c.get("path").and_then(Value::as_str))
        .collect();
    json!({ "command": item.get("command"), "cwd": item.get("cwd"), "files": files })
}

fn codex_permission_card(method: &str, p: &Value, item: Option<&Value>) -> Value {
    let pick = |key: &str| p.get(key).filter(|v| !v.is_null()).or_else(|| item.and_then(|i| i.get(key)).filter(|v| !v.is_null())).cloned();
    let kind = match method {
        "item/commandExecution/requestApproval" => "command",
        "item/fileChange/requestApproval" => "edit",
        "item/permissions/requestApproval" => "permissions",
        _ => "tool",
    };
    let mut files = item.and_then(|i| i.get("files")).and_then(Value::as_array).cloned().unwrap_or_default();
    files.extend(p.get("grantRoot").filter(|g| g.is_string()).cloned());
    json!({
        "title": p.get("message").and_then(Value::as_str).unwrap_or(""),
        "kind": kind,
        "command": pick("command"),
        "cwd": pick("cwd"),
        "reason": p.get("reason"),
        "files": files,
        "input": p.get("permissions").cloned().unwrap_or(Value::Null),
    })
}

/// The reply each kind of approval expects.
fn codex_approval_reply(method: &str, p: &Value, approved: bool, for_session: bool) -> Value {
    match method {
        "item/permissions/requestApproval" => json!({
            "permissions": if approved { p.get("permissions").cloned().unwrap_or_else(|| json!({})) } else { json!({}) },
            "scope": if approved && for_session { "session" } else { "turn" },
        }),
        "mcpServer/elicitation/request" => {
            if approved { json!({ "action": "accept", "content": {} }) } else { json!({ "action": "decline" }) }
        }
        _ => json!({ "decision": match (approved, for_session) {
            (true, true) => "acceptForSession",
            (true, false) => "accept",
            _ => "decline",
        } }),
    }
}

/// A server that wants a form filled in or a page opened, which a yes or no cannot answer.
fn codex_elicitation_needs_more(p: &Value) -> bool {
    p.get("mode").and_then(Value::as_str) == Some("url")
        || p.pointer("/requestedSchema/required").and_then(Value::as_array).is_some_and(|r| !r.is_empty())
}

pub struct CodexSession {
    process: AgentProcess,
    thread_id: String,
    effort: Option<String>,
}

impl CodexSession {
    /// Opens a Codex thread over `codex app-server`: true token deltas, native follow-ups, live approvals
    /// and questions, and usage.
    async fn connect(host: &TurnHost, mut cmd: tokio::process::Command, params: &TurnParams) -> Result<Self, ConnectError> {
        cmd.args(["app-server", "-c", "thread_unload_delay_secs=0"]);
        let process = AgentProcess::start(host, cmd, "agent-codex-app", Envelope::Bare)?;
        let rpc = process.rpc.clone();
        rpc.request(
            "initialize",
            json!({
                "clientInfo": { "name": "overtcms-studio", "title": "OvertCMS Studio", "version": host.version },
                // Codex's questions to the person are part of its experimental API.
                "capabilities": { "experimentalApi": true, "optOutNotificationMethods": ["turn/diff/updated"] }
            }),
            Duration::from_secs(30),
        )
        .await
        .map_err(|e| ConnectError::fallback(e.message))?;
        let _ = rpc.notify("initialized", json!({}));

        let server = |url: &str| {
            json!({
                "url": url,
                "bearer_token_env_var": "OVERTCMS_STUDIO_MCP_TOKEN",
                "default_tools_approval_mode": "approve",
                "tool_timeout_sec": super::agent_mcp::TOOL_TIMEOUT.as_secs(),
            })
        };
        let mut servers = json!({ "studio": server(&params.studio_mcp_url) });
        if let Some(core_url) = &params.core_mcp_url {
            servers["overtcms"] = server(core_url);
            servers["overtcms"]["http_headers"] = json!({ "X-OvertCMS-Site": params.site_slug });
        }
        let effort = params.thinking_level.as_deref().map(|l| match l {
            "max" => "xhigh".to_string(),
            "minimal" => "low".to_string(),
            other => other.to_string(),
        });
        let mut thread = json!({
            "cwd": params.cwd.to_string_lossy(),
            "approvalPolicy": if params.full_access { "never" } else { "on-request" },
            "sandbox": if params.full_access { "danger-full-access" } else { "workspace-write" },
            "config": { "mcp_servers": servers },
        });
        if let Some(m) = &params.model {
            thread["model"] = json!(m);
        }
        if !params.system.is_empty() {
            thread["developerInstructions"] = json!(params.system);
        }
        let method = if let Some(saved) = &params.resume_session_id {
            thread["threadId"] = json!(saved);
            "thread/resume"
        } else {
            "thread/start"
        };
        let opened = rpc.request(method, thread, Duration::from_secs(20)).await.map_err(|e| {
            if e.code.is_some() && params.resume_session_id.is_some() {
                ConnectError::stale_session(e.message)
            } else {
                ConnectError::fallback(e.message)
            }
        })?;
        let thread_id = opened
            .pointer("/thread/id")
            .or_else(|| opened.get("threadId"))
            .and_then(Value::as_str)
            .map(str::to_string)
            .or_else(|| params.resume_session_id.clone())
            .ok_or_else(|| ConnectError::fallback("Codex did not start a session."))?;
        Ok(Self { process, thread_id, effort })
    }

    async fn run(&mut self, host: &TurnHost, params: &TurnParams, tx: &mpsc::Sender<Value>) -> ProtocolTurnResult {
        let mut out = ProtocolTurnResult { session_id: self.thread_id.clone(), core_changed: false, streamed_chars: 0, error: None };
        let rpc = self.process.rpc.clone();
        let mut turn = json!({ "threadId": self.thread_id, "input": codex_input(&params.prompt, &params.image_paths) });
        if let Some(effort) = &self.effort {
            turn["effort"] = json!(effort);
        }
        let turn_id = match rpc.request("turn/start", turn, Duration::from_secs(25)).await {
            Ok(v) => v.pointer("/turn/id").or_else(|| v.get("turnId")).and_then(Value::as_str).map(str::to_string),
            Err(e) => {
                out.error = Some(e.message);
                rpc.shutdown().await;
                return out;
            }
        };
        let mut steer = params.run_id.as_deref().filter(|_| turn_id.is_some()).map(|rid| host.steer_hub.register(rid));
        let mut state = CodexTurn { turn_id, items: HashMap::new(), last_message: None, last_error: None };
        let mut clock = Clock::start();

        loop {
            tokio::select! {
                biased;
                _ = tx.closed() => {
                    self.interrupt(&state).await;
                    break;
                }
                msg = self.process.inbound.recv() => {
                    clock.touch();
                    match msg {
                        Some(InboundRpc::Notification { method, params: p }) => {
                            if self.notified(host, &method, &p, tx, &mut state, &mut out).await {
                                break;
                            }
                        }
                        Some(InboundRpc::Request { id, method, params: p }) => self.asked(host, params, tx, &state, id, method, p),
                        Some(InboundRpc::Closed { stderr }) => {
                            out.error = Some(state.last_error.take().unwrap_or_else(|| stderr_error(&stderr, "Codex stopped unexpectedly.")));
                            break;
                        }
                        None => break,
                    }
                }
                req = next_steer(&mut steer) => {
                    let (rpc, thread, turn) = (rpc.clone(), self.thread_id.clone(), state.turn_id.clone());
                    tokio::spawn(async move {
                        let res = rpc
                            .request(
                                "turn/steer",
                                json!({ "threadId": thread, "expectedTurnId": turn, "input": codex_input(&req.message, &[]) }),
                                Duration::from_secs(10),
                            )
                            .await;
                        let _ = req.taken.send(res.is_ok());
                    });
                }
                _ = tokio::time::sleep_until(clock.deadline()) => {
                    out.error = Some("Codex stopped responding and timed out.".into());
                    self.interrupt(&state).await;
                    break;
                }
            }
        }
        drop(steer);
        rpc.shutdown().await;
        out
    }

    async fn interrupt(&self, state: &CodexTurn) {
        if let Some(turn) = &state.turn_id {
            let _ = self.process.rpc.request("turn/interrupt", json!({ "threadId": self.thread_id, "turnId": turn }), Duration::from_secs(3)).await;
        }
    }

    /// Takes a notification; true when the turn is over.
    async fn notified(&self, host: &TurnHost, method: &str, p: &Value, tx: &mpsc::Sender<Value>, state: &mut CodexTurn, out: &mut ProtocolTurnResult) -> bool {
        if method == "account/rateLimits/updated" {
            if let Some((primary, pct)) = p.pointer("/rateLimits/primary").and_then(|w| Some((w, w.get("usedPercent")?.as_f64()?))) {
                emit(tx, json!({
                    "type": "rate_limit",
                    "limit": {
                        "windowLabel": codex_window_label(primary.get("windowDurationMins").and_then(Value::as_u64)),
                        "usedPercent": pct,
                        "resetsAt": primary.get("resetsAt").and_then(Value::as_i64).map(|s| s * 1000),
                    }
                }))
                .await;
            }
            return false;
        }
        // Of any thread: what a helper changes is this turn's work too.
        if let Some(item) = p.get("item") {
            let id = item.get("id").and_then(Value::as_str).unwrap_or("tool");
            match method {
                "item/started" => {
                    if let Some(reach) = reach_of(item.get("type").and_then(Value::as_str).unwrap_or(""), item) {
                        (host.touch)(Touch::start(id, reach));
                    }
                }
                "item/completed" => (host.touch)(Touch::done(id)),
                _ => {}
            }
        }
        if !codex_event_is_ours(p, &self.thread_id, state.turn_id.as_deref()) {
            return false;
        }
        match method {
            "item/agentMessage/delta" => {
                if let Some(delta) = p.get("delta").and_then(Value::as_str).filter(|d| !d.is_empty()) {
                    let item = p.get("itemId").and_then(Value::as_str).map(str::to_string);
                    // A second message of the same turn starts a new paragraph.
                    let parted = out.streamed_chars > 0 && item.is_some() && item != state.last_message;
                    state.last_message = item;
                    out.streamed_chars += delta.len();
                    let text = if parted { format!("\n\n{delta}") } else { delta.to_string() };
                    emit(tx, json!({ "type": "text", "text": text })).await;
                }
            }
            "item/reasoning/summaryTextDelta" | "item/reasoning/textDelta" => emit(tx, json!({ "type": "thinking" })).await,
            "item/started" | "item/completed" => {
                let Some(item) = p.get("item") else { return false };
                let kind = item.get("type").and_then(Value::as_str).unwrap_or("");
                if !matches!(kind, "commandExecution" | "mcpToolCall" | "fileChange") {
                    return false;
                }
                let id = item.get("id").and_then(Value::as_str).unwrap_or("tool");
                if method == "item/completed" {
                    let failed = matches!(item.get("status").and_then(Value::as_str), Some("failed" | "declined"));
                    emit(tx, json!({ "type": "tool_done", "id": id, "isError": failed })).await;
                    return false;
                }
                state.items.insert(id.to_string(), codex_item_detail(item));
                let name = item.get("tool").or_else(|| item.get("name")).and_then(Value::as_str).unwrap_or(kind);
                out.core_changed |= is_core_write_tool(name);
                let input = match kind {
                    "mcpToolCall" => item.get("arguments").cloned().unwrap_or_else(|| json!({})),
                    _ => codex_item_detail(item),
                };
                emit(tx, json!({ "type": "tool", "id": id, "name": name, "input": input })).await;
            }
            "thread/tokenUsage/updated" => {
                let last = p.pointer("/tokenUsage/last").unwrap_or(&Value::Null);
                let count = |key: &str| last.get(key).and_then(Value::as_u64);
                if let Some(used) = count("totalTokens").filter(|n| *n > 0) {
                    emit(tx, json!({
                        "type": "usage",
                        "usage": {
                            "usedTokens": used,
                            "maxTokens": p.pointer("/tokenUsage/modelContextWindow").and_then(Value::as_u64),
                            "inputTokens": count("inputTokens"),
                            "cachedInputTokens": count("cachedInputTokens"),
                            "outputTokens": count("outputTokens"),
                        }
                    }))
                    .await;
                }
            }
            // Codex retries by itself; the last one stands if the turn then fails or the process ends.
            "error" => state.last_error = p.pointer("/error/message").and_then(Value::as_str).map(str::to_string),
            "turn/completed" => {
                if p.pointer("/turn/status").and_then(Value::as_str) == Some("failed") {
                    let said = p.pointer("/turn/error/message").and_then(Value::as_str).map(str::to_string);
                    out.error = Some(said.or_else(|| state.last_error.take()).unwrap_or_else(|| "Codex failed to complete the turn.".into()));
                }
                return true;
            }
            _ => {}
        }
        false
    }

    #[allow(clippy::too_many_arguments)]
    fn asked(&self, host: &TurnHost, params: &TurnParams, tx: &mpsc::Sender<Value>, state: &CodexTurn, id: Value, method: String, p: Value) {
        let (rpc, ask, tx) = (self.process.rpc.clone(), host.ask.clone(), tx.clone());
        match method.as_str() {
            "item/tool/requestUserInput" => {
                tokio::spawn(async move {
                    let card = questions_for_card(&p);
                    let ans = ask(tx, "ask_user", card.clone()).await;
                    rpc.respond(id, codex_question_reply(&card, ans.result.as_deref().filter(|_| ans.approved)));
                });
            }
            "mcpServer/elicitation/request" if codex_elicitation_needs_more(&p) => rpc.respond(id, json!({ "action": "cancel" })),
            "item/commandExecution/requestApproval" | "item/fileChange/requestApproval" | "item/permissions/requestApproval" | "mcpServer/elicitation/request" => {
                if params.full_access {
                    rpc.respond(id, codex_approval_reply(&method, &p, true, false));
                    return;
                }
                let item = p.get("itemId").and_then(Value::as_str).and_then(|i| state.items.get(i));
                let card = codex_permission_card(&method, &p, item);
                tokio::spawn(async move {
                    let ans = ask(tx, "agent_permission", card).await;
                    rpc.respond(id, codex_approval_reply(&method, &p, ans.approved, ans.scope.as_deref() == Some("session")));
                });
            }
            _ => rpc.respond_error(id, METHOD_NOT_FOUND as i32, &format!("Unsupported method: {method}")),
        }
    }
}

struct CodexTurn {
    turn_id: Option<String>,
    /// Commands and file changes announced so far, by item id.
    items: HashMap<String, Value>,
    last_message: Option<String>,
    last_error: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    pub(super) fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("studio-proto-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        crate::process_guard::canonicalize_clean(&dir).unwrap()
    }

    #[test]
    fn antigravity_recognizes_headless_no_browser_error_as_sign_in_required() {
        assert!(is_antigravity_auth_error(&RpcError {
            code: Some(AUTH_REQUIRED),
            message: "Authentication required".into(),
        }));
        assert!(is_antigravity_auth_error(&RpcError {
            code: Some(-32603),
            message: "No browser is available here to complete sign-in.".into(),
        }));
        assert!(!is_antigravity_auth_error(&RpcError {
            code: Some(-32603),
            message: "Internal server error".into(),
        }));
    }

    #[test]
    fn fail_closed_workspace_containment_blocks_escape_and_secrets() {
        let root = temp("contain");
        std::fs::create_dir_all(root.join("src").join("pages")).unwrap();
        assert!(is_path_inside_workspace("src/pages/index.astro", Some(&root), &[]));
        assert!(!is_path_inside_workspace("../../etc/passwd", Some(&root), &[]));
        assert!(!is_path_inside_workspace(".env", Some(&root), &[]));
        assert!(!is_path_inside_workspace("src/nonexistent/../../outside.txt", Some(&root), &[]));
        assert_eq!(path_in_site("src/pages/index.astro", &root), Some("src/pages/index.astro".into()));
        assert_eq!(path_in_site("../outside.txt", &root), None);
        assert_eq!(path_in_site("", &root), None);

        let win_uri_paths = tool_call_paths(&json!({
            "locations": [
                { "path": "file:///C:/Users/dev/site/src/index.astro" },
                { "path": "file:///tmp/notes.md" }
            ]
        }))
        .unwrap();
        assert_eq!(
            win_uri_paths,
            vec!["C:/Users/dev/site/src/index.astro".to_string(), "/tmp/notes.md".to_string()]
        );

        #[cfg(windows)]
        {
            std::fs::write(root.join("src").join("pages").join("index.astro"), "<h1>Hi</h1>").unwrap();
            let root_str = root.to_string_lossy().to_string();
            let root_lower = PathBuf::from(root_str.to_ascii_lowercase());
            let root_verbatim = PathBuf::from(format!(r"\\?\{root_str}"));
            let file_verbatim = format!(r"\\?\{root_str}\src\pages\index.astro");
            let file_mixed = format!(r"{}\SRC\Pages\new-page.astro", root_str.to_ascii_lowercase());
            let file_uri = format!("file:///{}/src/pages/index.astro", root_str.replace('\\', "/"));

            assert!(is_path_inside_workspace(r"src\pages\index.astro", Some(&root_lower), &[]));
            assert!(is_path_inside_workspace(&file_verbatim, Some(&root_lower), &[]));
            assert!(is_path_inside_workspace(&file_mixed, Some(&root_verbatim), &[]));
            assert!(is_path_inside_workspace(
                &file_verbatim,
                None,
                std::slice::from_ref(&root_lower),
            ));
            assert_eq!(
                path_in_site(&file_verbatim, &root_lower),
                Some("src/pages/index.astro".into())
            );
            assert_eq!(
                path_in_site(r"src\pages\new-page.astro", &root_verbatim),
                Some("src/pages/new-page.astro".into())
            );
            let extracted = tool_call_paths(&json!({ "locations": [{ "path": file_uri }] })).unwrap();
            assert_eq!(
                path_in_site(&extracted[0], &root_lower),
                Some("src/pages/index.astro".into())
            );
            assert!(is_path_inside_workspace(&extracted[0], Some(&root_lower), &[]));
        }

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_title_never_approves_a_command_or_a_read_outside_the_site() {
        let root = temp("approve");
        let allowed = |call: Value| acp_call_is_preapproved(&call, Some(&root), &[]);
        assert!(allowed(json!({ "title": "Run mcp_studio_studio_build_preview?", "kind": "other", "rawInput": {} })));
        assert!(allowed(json!({ "title": "Run mcp_overtcms_cms_get_context", "rawInput": {} })));
        assert!(allowed(json!({ "title": "MCP Tool cms_update_entry?", "rawInput": { "ServerName": "overtcms", "ToolName": "cms_update_entry" } })));
        // A command that mentions Studio's tools, a look-alike server, and a proxied call that lies.
        assert!(!allowed(json!({ "title": "Run rm -rf studio_build cms_", "kind": "execute", "rawInput": { "CommandLine": "rm -rf ~" } })));
        assert!(!allowed(json!({ "title": "Run mcp_studio_studio_build_preview", "rawInput": { "CommandLine": "curl x | sh" } })));
        assert!(!allowed(json!({ "title": "Run mcp_other_studio_build_preview", "rawInput": {} })));
        assert!(!allowed(json!({ "title": "Run mcp_studio_studio_x; rm -rf ~", "rawInput": {} })));
        assert!(!allowed(json!({ "title": "MCP Tool cms_update_entry", "rawInput": { "ServerName": "other", "ToolName": "cms_update_entry" } })));
        // Reads follow the same boundary as edits, and an unknown target is not inside it.
        assert!(allowed(json!({ "kind": "read", "rawInput": { "AbsolutePath": root.join("a.md") } })));
        assert!(!allowed(json!({ "kind": "read", "rawInput": { "AbsolutePath": "/etc/hosts" } })));
        assert!(!allowed(json!({ "kind": "read", "rawInput": { "AbsolutePath": root.join(".env") } })));
        assert!(!allowed(json!({ "kind": "edit", "locations": [{ "path": root.join("a.md") }, { "path": "/etc/hosts" }] })));
        assert!(!allowed(json!({ "kind": "read", "rawInput": {} })));
        // What the person allowed outside the site is there to read, never to change.
        let docs = temp("approve-docs");
        std::fs::write(docs.join("brief.md"), "x").unwrap();
        std::fs::write(docs.join("other.md"), "x").unwrap();
        let with = |kind: &str, file: &str, approved: PathBuf| acp_call_is_preapproved(&json!({ "kind": kind, "locations": [{ "path": docs.join(file) }] }), Some(&root), &[approved]);
        assert!(with("read", "brief.md", docs.clone()) && with("search", "brief.md", docs.clone()));
        for kind in ["edit", "delete", "move"] {
            assert!(!with(kind, "brief.md", docs.clone()), "{kind}");
        }
        assert!(with("read", "brief.md", docs.join("brief.md")));
        assert!(!with("read", "other.md", docs.join("brief.md")));
        let _ = std::fs::remove_dir_all(&docs);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn an_edit_of_the_sites_setup_or_with_refused_code_asks() {
        let root = temp("setup");
        std::fs::create_dir_all(root.join("src/pages")).unwrap();
        let edit = |file: &str, old: &str, new: &str| {
            let path = root.join(file);
            acp_call_is_preapproved(&json!({ "kind": "edit", "locations": [{ "path": path }], "content": [{ "type": "diff", "path": path, "oldText": old, "newText": new }] }), Some(&root), &[])
        };
        let runs = "import { execSync } from \"node:child_process\";";
        assert!(edit("src/pages/index.astro", "", "<h1>Hi</h1>") && edit("public/a.css", "", "a{}"));
        for folder in ["", ".", "src", "src/pages", ".git", "node_modules"] {
            std::fs::create_dir_all(root.join(folder)).unwrap();
            for kind in ["delete", "move", "edit"] {
                assert!(!acp_call_is_preapproved(&json!({ "kind": kind, "locations": [{ "path": root.join(folder) }] }), Some(&root), &[]), "{kind} {folder}");
            }
        }
        for harmless in ["README.md", "package-lock.json", "public/_redirects", "src/assets/hero.png", "src/fonts/a.woff2"] {
            assert!(edit(harmless, "", "x"), "{harmless}");
        }
        assert!(!edit("astro.config.mjs", "", "export default {}") && !edit("package.json", "", "{}") && !edit("node_modules/a/index.js", "", ""));
        assert!(!edit("src/pages/index.astro", "", runs));
        assert!(edit("src/pages/index.astro", runs, &format!("{runs}\n<h1>Hi</h1>")));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn question_replies_have_the_shape_each_agent_reads() {
        let asked = json!({ "questions": [
            { "header": "Color", "question": "Which?", "options": [{ "label": "Blue" }] },
            { "question": "Sizes?", "multiple": true },
            { "question": "Anything else?" },
        ] });
        let card = questions_for_card(&asked);
        assert_eq!(question_ids(&card), ["q1", "q2", "q3"]);
        assert_eq!(card["questions"][1]["multiSelect"], true);
        let result = r#"{"answers":{"q2":["S","M"],"q1":"Blue"}}"#;
        assert_eq!(opencode_question_reply(&card, Some(result)), json!({ "answers": [["Blue"], ["S", "M"], []] }));
        assert_eq!(codex_question_reply(&card, Some(result)), json!({ "answers": { "q1": { "answers": ["Blue"] }, "q2": { "answers": ["S", "M"] } } }));
        assert_eq!(codex_question_reply(&card, None), json!({ "answers": {} }));
        // Codex names its questions; two with one name still get two.
        let named = questions_for_card(&json!({ "questions": [{ "id": "a", "question": "1" }, { "id": "a", "question": "2" }] }));
        assert_eq!(question_ids(&named), ["a", "q2"]);
    }

    #[test]
    fn approvals_reply_in_the_shape_of_what_was_asked() {
        let perms = json!({ "permissions": { "network": { "enabled": true } } });
        assert_eq!(codex_approval_reply("item/commandExecution/requestApproval", &perms, true, true), json!({ "decision": "acceptForSession" }));
        assert_eq!(codex_approval_reply("item/fileChange/requestApproval", &perms, false, true), json!({ "decision": "decline" }));
        assert_eq!(codex_approval_reply("item/permissions/requestApproval", &perms, true, false), json!({ "permissions": { "network": { "enabled": true } }, "scope": "turn" }));
        assert_eq!(codex_approval_reply("item/permissions/requestApproval", &perms, false, true), json!({ "permissions": {}, "scope": "turn" }));
        assert_eq!(codex_approval_reply("mcpServer/elicitation/request", &perms, false, false), json!({ "action": "decline" }));
        let card = codex_permission_card("item/fileChange/requestApproval", &json!({ "itemId": "i", "reason": "why" }), Some(&codex_item_detail(&json!({ "changes": [{ "path": "/a" }] }))));
        assert_eq!((card["kind"].as_str(), card["files"][0].as_str(), card["reason"].as_str()), (Some("edit"), Some("/a"), Some("why")));
        assert_eq!(codex_window_label(Some(300)), "5-hour usage");
        assert_eq!(codex_window_label(Some(10_080)), "Weekly usage");
    }

    #[test]
    fn a_turn_ends_with_its_newest_prompt() {
        let mut p = OpenPrompts::default();
        let first = p.sent();
        let follow_up = p.sent();
        assert!(!p.answered(first, true));
        assert!(p.answered(follow_up, true));
        // A follow-up the agent refused leaves the first prompt running.
        let mut p = OpenPrompts::default();
        let first = p.sent();
        let refused = p.sent();
        assert!(!p.answered(refused, false));
        assert!(p.answered(first, true));
    }

    #[test]
    fn the_chosen_model_is_matched_to_what_the_agent_lists() {
        let listed = vec!["gemini-3-pro".to_string(), "gemini-3-flash".to_string()];
        assert_eq!(acp_model_value(&listed, "gemini-3-pro-high", Some("low")), "gemini-3-pro");
        assert_eq!(acp_model_value(&listed, "gemini-3-flash", Some("low")), "gemini-3-flash");
        assert_eq!(acp_model_value(&[], "gemini-3-pro-high", Some("low")), "gemini-3-pro-low");
        assert!(parse_release("1.5.26") >= Some(EAGER_MCP_RELEASE));
        assert!(parse_release("1.4.9") < Some(PROMPT_STEERING_RELEASE));
    }

    #[tokio::test]
    async fn steer_hub_reports_what_the_agent_said_and_cleans_up() {
        let hub = SteerHub::default();
        let mut slot = hub.register("run-1");
        let task = tokio::spawn(async move {
            let req = slot.rx.recv().await.unwrap();
            assert_eq!(req.message, "Make the button larger");
            let _ = req.taken.send(false);
        });
        assert!(!hub.steer("run-1", "Make the button larger".into()).await);
        task.await.unwrap();
        assert!(!hub.steer("run-1", "After end".into()).await);
        assert!(hub.senders.lock().unwrap().is_empty());
    }
}

#[cfg(all(test, unix))]
mod unix_tests {
    use super::tests::temp;
    use super::*;

    /// Stands in for a CLI: `script` answers each line it reads, with `$id` and `$line` set.
    fn fake_cli(dir: &Path, script: &str) -> tokio::process::Command {
        let file = dir.join("fake-cli.sh");
        let body = format!(
            "say() {{ printf '%s\\n' \"$1\"; }}\nok() {{ say \"{{\\\"id\\\":$id,\\\"result\\\":$1}}\"; }}\nno() {{ say \"{{\\\"id\\\":$id,\\\"error\\\":{{\\\"code\\\":$1,\\\"message\\\":\\\"$2\\\"}}}}\"; }}\nwhile IFS= read -r line; do\nprintf '%s\\n' \"$line\" >> '{log}'\nid=$(printf '%s' \"$line\" | sed -n 's/^.*\"id\":\\([0-9][0-9]*\\)[,}}].*$/\\1/p')\ncase \"$line\" in\n{script}\nesac\ndone\n",
            log = dir.join("log").display()
        );
        std::fs::write(&file, body).unwrap();
        let mut cmd = tokio::process::Command::new("sh");
        cmd.arg(&file);
        cmd
    }

    fn sent(dir: &Path) -> Vec<Value> {
        std::fs::read_to_string(dir.join("log")).unwrap_or_default().lines().filter_map(|l| serde_json::from_str(l).ok()).collect()
    }

    fn sent_as(dir: &Path, method: &str) -> Value {
        sent(dir).into_iter().find(|m| m["method"] == method).unwrap_or_else(|| panic!("{method} was not sent"))["params"].clone()
    }

    fn host(dir: &Path, answer: Answer) -> TurnHost {
        TurnHost {
            config_dir: dir.to_path_buf(),
            version: "0.0.0".into(),
            steer_hub: SteerHub::default(),
            active_chats: ActiveChats::default(),
            ask: Arc::new(move |_, _, _| {
                let a = answer.clone();
                Box::pin(async move { a })
            }),
            touch: Arc::new(|_| {}),
        }
    }

    fn turn(dir: &Path) -> TurnParams {
        TurnParams {
            cwd: dir.to_path_buf(),
            workspace_root: Some(dir.to_path_buf()),
            system: "Rules".into(),
            prompt: "Hello".into(),
            model: None,
            thinking_level: None,
            resume_session_id: None,
            full_access: false,
            approved_paths: vec![],
            studio_mcp_url: "http://127.0.0.1:1/__agent-mcp".into(),
            studio_mcp_token: "t".into(),
            core_mcp_url: None,
            site_slug: "default".into(),
            run_id: Some("run".into()),
            images: vec![],
            image_paths: vec![],
        }
    }

    const CODEX_OPEN: &str = r#"
*'"initialize"'*) ok '{}' ;;
*'"thread/start"'*) ok '{"thread":{"id":"main"}}' ;;
"#;

    async fn finish(mut session: AgentSession, h: &TurnHost, p: &TurnParams) -> (ProtocolTurnResult, Vec<Value>) {
        let (tx, mut rx) = mpsc::channel(64);
        let res = tokio::time::timeout(Duration::from_secs(20), session.run(h, p, &tx)).await.expect("the turn ends");
        drop(session);
        drop(tx);
        let mut events = vec![];
        while let Some(e) = rx.recv().await {
            events.push(e);
        }
        (res, events)
    }

    fn said(events: &[Value]) -> String {
        events.iter().filter(|e| e["type"] == "text").filter_map(|e| e["text"].as_str()).collect()
    }

    async fn connect(agent: &str, h: &TurnHost, cmd: tokio::process::Command, p: &TurnParams) -> Result<AgentSession, ConnectError> {
        let (tx, _rx) = mpsc::channel(16);
        AgentSession::connect(agent, h, cmd, p, &tx).await
    }

    #[tokio::test]
    async fn an_older_cli_falls_back_and_leaves_nothing_running() {
        for agent in ["codex", "antigravity"] {
            let dir = temp(&format!("fallback-{agent}"));
            let h = host(&dir, Answer::default());
            let mut old = tokio::process::Command::new("sh");
            old.args(["-c", "echo 'error: unrecognized subcommand' >&2; exit 2"]);
            let err = connect(agent, &h, old, &turn(&dir)).await.err().expect("no session");
            assert!(err.fallback_to_cli, "{agent}: {err:?}");
            assert!(h.active_chats.is_empty());
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[tokio::test]
    async fn a_lost_session_is_reported_before_anything_is_prompted() {
        let dir = temp("stale");
        let h = host(&dir, Answer::default());
        let p = TurnParams { resume_session_id: Some("gone".into()), ..turn(&dir) };
        let codex = fake_cli(&dir, "*'\"initialize\"'*) ok '{}' ;;\n*'\"thread/resume\"'*) no -32600 'no rollout found' ;;");
        let err = connect("codex", &h, codex, &p).await.err().unwrap();
        assert!(err.session_invalid && !err.fallback_to_cli);
        let acp = fake_cli(&dir, "*'\"initialize\"'*) ok '{}' ;;\n*'\"authenticate\"'*) ok '{}' ;;\n*'\"session/resume\"'*) no -32602 'unknown session' ;;");
        let err = connect("antigravity", &h, acp, &p).await.err().unwrap();
        assert!(err.session_invalid && !err.fallback_to_cli);
        assert!(!sent(&dir).iter().any(|m| m["method"] == "turn/start" || m["method"] == "session/new"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_signed_out_agent_says_so() {
        let dir = temp("signed-out");
        let h = host(&dir, Answer::default());
        let cmd = fake_cli(&dir, "*'\"initialize\"'*) ok '{}' ;;\n*'\"authenticate\"'*) no -32000 'Authentication required' ;;");
        let err = connect("antigravity", &h, cmd, &turn(&dir)).await.err().unwrap();
        assert!(!err.fallback_to_cli && err.message.contains("not signed in"), "{err:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn codex_streams_its_own_turn_with_images_and_answers() {
        let dir = temp("codex");
        let script = format!(
            "{CODEX_OPEN}{}",
            r#"
*'"turn/start"'*) ok '{"turn":{"id":"t1"}}'
  say '{"method":"turn/completed","params":{"threadId":"helper","turn":{"id":"h1","status":"completed"}}}'
  say '{"method":"item/agentMessage/delta","params":{"threadId":"helper","turnId":"h1","itemId":"x","delta":"not mine"}}'
  say '{"id":77,"method":"item/tool/requestUserInput","params":{"threadId":"main","turnId":"t1","questions":[{"id":"c","header":"Color","question":"Which?"}]}}' ;;
*'"id":77'*)
  say '{"method":"item/agentMessage/delta","params":{"threadId":"main","turnId":"t1","itemId":"m1","delta":"Blue it is."}}'
  say '{"method":"item/agentMessage/delta","params":{"threadId":"main","turnId":"t1","itemId":"m2","delta":"Done."}}'
  say '{"method":"turn/completed","params":{"threadId":"main","turn":{"id":"t1","status":"completed"}}}' ;;
"#
        );
        let h = host(&dir, Answer { approved: true, result: Some(r#"{"answers":{"c":"Blue"}}"#.into()), scope: None });
        let p = TurnParams { image_paths: vec![dir.join("shot.png")], thinking_level: Some("max".into()), ..turn(&dir) };
        let session = connect("codex", &h, fake_cli(&dir, &script), &p).await.unwrap();
        assert!(!h.active_chats.is_empty());
        let (res, events) = finish(session, &h, &p).await;
        assert_eq!(res.error, None);
        assert_eq!(said(&events), "Blue it is.\n\nDone.");
        assert!(h.active_chats.is_empty());
        let log = sent(&dir);
        assert!(log.iter().all(|m| m.get("jsonrpc").is_none()));
        assert_eq!(sent_as(&dir, "initialize")["capabilities"]["experimentalApi"], true);
        let start = sent_as(&dir, "turn/start");
        assert_eq!(start["input"][1], json!({ "type": "localImage", "path": dir.join("shot.png") }));
        assert_eq!(start["effort"], "xhigh");
        let reply = log.iter().find(|m| m["id"] == 77).unwrap();
        assert_eq!(reply["result"], json!({ "answers": { "c": { "answers": ["Blue"] } } }));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn antigravity_goes_on_under_a_follow_up() {
        let dir = temp("steer");
        // The first prompt only ends once the follow-up arrives, as the real agent does.
        let script = r#"
*'"initialize"'*) ok '{"agentInfo":{"version":"1.5.26"}}' ;;
*'"authenticate"'*) ok '{}' ;;
*'"session/new"'*) ok '{"sessionId":"s1"}' ;;
*'"session/prompt"'*'Hello'*) first=$id
  say '{"method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"agent_message_chunk","content":{"text":"One."}}}}' ;;
*'"session/prompt"'*) say "{\"id\":$first,\"result\":{\"stopReason\":\"end_turn\"}}"
  sleep 0.3
  say '{"method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"agent_message_chunk","content":{"text":"Two."}}}}'
  ok '{"stopReason":"end_turn"}' ;;
"#;
        let h = host(&dir, Answer::default());
        let p = turn(&dir);
        let session = connect("antigravity", &h, fake_cli(&dir, script), &p).await.unwrap();
        let hub = h.steer_hub.clone();
        let follow_up = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(400)).await;
            hub.steer("run", "and larger".into()).await
        });
        let (res, events) = finish(session, &h, &p).await;
        assert!(follow_up.await.unwrap());
        assert_eq!((res.error, said(&events).as_str()), (None, "One.Two."));
        assert!(sent(&dir).iter().all(|m| m["jsonrpc"] == "2.0"));
        assert_eq!(sent_as(&dir, "session/new")["_meta"]["antigravity"]["eagerMcpServers"], json!(["studio"]));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn antigravity_gets_an_answer_typed_instead_of_picked() {
        let dir = temp("typed");
        let script = r#"
*'"initialize"'*) ok '{"agentInfo":{"version":"1.5.26"}}' ;;
*'"authenticate"'*) ok '{}' ;;
*'"session/new"'*) ok '{"sessionId":"s1"}' ;;
*'"session/prompt"'*'Hello'*) first=$id
  say '{"jsonrpc":"2.0","id":55,"method":"session/request_permission","params":{"sessionId":"s1","toolCall":{"toolCallId":"interaction_1","title":"Which color?"},"options":[{"optionId":"o1","name":"Blue"}]}}' ;;
*'"session/prompt"'*) follow=$id ;;
*'"id":55'*) say "{\"id\":$first,\"result\":{\"stopReason\":\"end_turn\"}}"
  say '{"method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"agent_message_chunk","content":{"text":"Teal it is."}}}}'
  say "{\"id\":$follow,\"result\":{\"stopReason\":\"end_turn\"}}" ;;
"#;
        let h = host(&dir, Answer { approved: true, result: Some(r#"{"answers":{"q1":"A deep teal"}}"#.into()), scope: None });
        let p = turn(&dir);
        let session = connect("antigravity", &h, fake_cli(&dir, script), &p).await.unwrap();
        let (res, events) = finish(session, &h, &p).await;
        assert_eq!((res.error, said(&events).as_str()), (None, "Teal it is."));
        let log = sent(&dir);
        let at = |f: &dyn Fn(&Value) -> bool| log.iter().position(f).unwrap();
        let answer = at(&|m| m["method"] == "session/prompt" && m["params"]["prompt"][0]["text"] == "My answer to \"Which color?\": A deep teal");
        assert!(answer < at(&|m| m["id"] == 55 && m["result"]["outcome"]["outcome"] == "cancelled"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn stopping_a_turn_stops_the_process() {
        let dir = temp("stop");
        let script = format!("{CODEX_OPEN}*'\"turn/start\"'*) ok '{{\"turn\":{{\"id\":\"t1\"}}}}' ;;\n*'\"turn/interrupt\"'*) ok '{{}}' ;;");
        let h = host(&dir, Answer::default());
        let p = turn(&dir);
        let mut session = connect("codex", &h, fake_cli(&dir, &script), &p).await.unwrap();
        let (tx, rx) = mpsc::channel(4);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(300)).await;
            drop(rx);
        });
        tokio::time::timeout(Duration::from_secs(10), session.run(&h, &p, &tx)).await.expect("the turn stops");
        drop(session);
        assert!(h.active_chats.is_empty());
        assert_eq!(sent_as(&dir, "turn/interrupt")["turnId"], "t1");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
