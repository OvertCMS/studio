//! Studio's loopback MCP server (`POST /__agent-mcp`) for local CLI coding agents.
//!
//! Gives CLI agents (Claude Code, Codex, OpenCode, Gemini CLI) the same Studio capabilities
//! available to API-key providers — Astro preview builds, dev server logs, skill playbooks,
//! and Canvas browser inspection/screenshots — without exposing Studio's session cookie.
//!
//! Core's own MCP server is reached through here too (`POST /__agent-mcp/core`): the agent never
//! holds a Core key, and a call that publishes, deletes or takes something down first waits for the
//! person's click on an approval card in the chat, exactly as it does for API-key models.
//!
//! Security model:
//! - Bound strictly to 127.0.0.1 and guarded by `host_ok` in `server/mod.rs`.
//! - Authenticated by a per-chat-run random bearer token registered before spawning the CLI
//!   and revoked automatically via RAII (`AgentMcpGuard`) the moment the CLI exits.
//! - Pinned to the single site slug & workspace directory active when the chat turn started.

use super::{constant_eq, error, json_response};
use crate::state::Shared;
use axum::body::Body;
use axum::http::{header, Method, Request, StatusCode};
use axum::response::{IntoResponse, Response};
use base64::Engine;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[derive(Clone)]
pub struct AgentMcpSession {
    pub workspace_root: Option<PathBuf>,
    pub conn_id: String,
    pub site_slug: String,
    pub created_at: Instant,
    /// Core's MCP endpoint, for a local Core and an agent Studio connects to it.
    pub core_mcp_url: Option<String>,
    /// Schema changes ask first (Settings → AI & models → Schema changes).
    pub ask_schema: bool,
    /// Full access mode: auto-approves routine edits and non-secret local file reads.
    pub full_access: bool,
    /// Extra folders pre-approved by the user for this turn/session (e.g. attached files or "Allow folder for this chat").
    pub approved_folders: Arc<Mutex<Vec<PathBuf>>>,
    /// Repeatable tool categories approved by the user for the rest of this chat turn/session.
    pub approved_tools: Arc<Mutex<HashSet<String>>>,
    /// The chat's event stream: questions for the person go out here.
    pub chat: tokio::sync::mpsc::Sender<Value>,
}

#[derive(Default)]
pub struct AgentMcp {
    sessions: Mutex<HashMap<String, AgentMcpSession>>,
    asks: Mutex<HashMap<String, tokio::sync::oneshot::Sender<Answer>>>,
}

/// The person's answer to a question a running agent asked.
#[derive(Clone, Default, Debug, serde::Deserialize)]
pub struct Answer {
    #[serde(default)]
    pub approved: bool,
    /// What to tell the agent, when there is more to say than yes or no.
    #[serde(default)]
    pub result: Option<String>,
    /// Optional approval persistence scope: `"once"` or `"session"`.
    #[serde(default)]
    pub scope: Option<String>,
}

/// Shorter than the time after which a silent agent is stopped, and than the MCP timeouts Studio sets.
const ASK_TIMEOUT: Duration = Duration::from_secs(540);
/// What Studio tells each CLI to wait for one of its MCP tools (builds and approvals take a while).
pub const TOOL_TIMEOUT: Duration = Duration::from_secs(600);
const DECLINED: &str = "The person declined this action, so nothing was changed. Do not retry unless they ask.";

struct AskGuard<'a>(&'a AgentMcp, String);

impl Drop for AskGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut m) = self.0.asks.lock() {
            m.remove(&self.1);
        }
    }
}

pub struct AgentMcpGuard {
    st: Shared,
    pub token: String,
}

impl Drop for AgentMcpGuard {
    fn drop(&mut self) {
        if let Ok(mut map) = self.st.agent_mcp.sessions.lock() {
            map.remove(&self.token);
        }
    }
}

impl AgentMcp {
    /// Shows the person a card in the chat and waits for their click. No answer is a no.
    pub async fn ask(&self, chat: &tokio::sync::mpsc::Sender<Value>, tool: &str, input: &Value) -> Answer {
        let id = {
            use rand::RngCore;
            let mut b = [0u8; 12];
            rand::thread_rng().fill_bytes(&mut b);
            hex::encode(b)
        };
        let (tx, rx) = tokio::sync::oneshot::channel();
        if let Ok(mut m) = self.asks.lock() {
            m.insert(id.clone(), tx);
        }
        let _guard = AskGuard(self, id.clone());
        if chat.send(json!({ "type": "ask", "id": id, "tool": tool, "input": input })).await.is_err() {
            return Answer::default();
        }
        match tokio::time::timeout(ASK_TIMEOUT, rx).await {
            Ok(Ok(a)) => a,
            Ok(Err(_)) => Answer::default(),
            Err(_) => Answer {
                approved: false,
                result: Some("The person has not answered yet, so nothing was changed. Say what you need approved and end your turn.".into()),
                scope: None,
            },
        }
    }

    /// The chat's answer to a question (`POST /desktop-api/v1/agents/{id}/answer`).
    pub fn answer(&self, id: &str, answer: Answer) -> bool {
        let waiting = self.asks.lock().ok().and_then(|mut m| m.remove(id));
        waiting.is_some_and(|tx| tx.send(answer).is_ok())
    }

    pub fn register(
        st: &Shared,
        workspace_root: Option<PathBuf>,
        conn_id: String,
        site_slug: String,
        core_mcp_url: Option<String>,
        ask_schema: bool,
        full_access: bool,
        approved_folders: Vec<PathBuf>,
        chat: tokio::sync::mpsc::Sender<Value>,
    ) -> AgentMcpGuard {
        let token = {
            use rand::RngCore;
            let mut b = [0u8; 24];
            rand::thread_rng().fill_bytes(&mut b);
            hex::encode(b)
        };
        if let Ok(mut map) = st.agent_mcp.sessions.lock() {
            // Opportunistically expire any session older than 2 hours.
            map.retain(|_, s| s.created_at.elapsed() < Duration::from_secs(7200));
            map.insert(
                token.clone(),
                AgentMcpSession {
                    workspace_root,
                    conn_id,
                    site_slug,
                    created_at: Instant::now(),
                    core_mcp_url,
                    ask_schema,
                    full_access,
                    approved_folders: Arc::new(Mutex::new(approved_folders)),
                    approved_tools: Arc::new(Mutex::new(HashSet::new())),
                    chat,
                },
            );
        }
        AgentMcpGuard { st: st.clone(), token }
    }

    fn verify(&self, bearer: &str) -> Option<AgentMcpSession> {
        let map = self.sessions.lock().ok()?;
        for (tok, sess) in map.iter() {
            if tok.len() == bearer.len() && constant_eq(tok.as_bytes(), bearer.as_bytes()) {
                return Some(sess.clone());
            }
        }
        None
    }
}

fn extract_bearer(req: &Request<Body>) -> Option<String> {
    let raw = req.headers().get(header::AUTHORIZATION)?.to_str().ok()?.trim();
    let rest = raw.strip_prefix("Bearer ").or_else(|| raw.strip_prefix("bearer "))?;
    let tok = rest.trim();
    (!tok.is_empty()).then(|| tok.to_string())
}

fn rpc_ok(id: Value, result: Value) -> Response {
    json_response(StatusCode::OK, json!({ "jsonrpc": "2.0", "id": id, "result": result }))
}

fn rpc_err(id: Value, code: i32, message: &str) -> Response {
    json_response(StatusCode::OK, json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } }))
}

fn tool_text(text: String, is_error: bool) -> Value {
    json!({
        "content": [{ "type": "text", "text": text }],
        "isError": is_error,
    })
}

fn tool_definitions() -> Value {
    json!([
        {
            "name": "studio_build_preview",
            "description": "Run a full Astro static preview build of this site workspace to verify TypeScript, Astro components, dynamic routes, and Core delivery queries. Returns build status, pageCount, jsBytes, and compiler output.",
            "inputSchema": {
                "type": "object",
                "properties": {}
            }
        },
        {
            "name": "studio_dev_server_logs",
            "description": "Read the output and status of the site's local Astro dev server (compile errors, failed imports, runtime warnings). Optionally restart the dev server first.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "errorsOnly": { "type": "boolean", "description": "Return only stderr lines." },
                    "restart": { "type": "boolean", "description": "Restart the dev server before reading logs." },
                    "limit": { "type": "integer", "description": "Maximum log lines to return (default 120)." }
                }
            }
        },
        {
            "name": "studio_list_skills",
            "description": "List OvertCMS Studio's static-site craft playbooks available in .overtcms/skills/.",
            "inputSchema": {
                "type": "object",
                "properties": {}
            }
        },
        {
            "name": "studio_load_skill",
            "description": "Load one or more OvertCMS Studio playbooks by id (e.g. design-direction, seo-and-aeo, headless-forms, motion-and-interaction, web-performance).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string", "description": "Single skill id." },
                    "ids": { "type": "array", "items": { "type": "string" }, "description": "Multiple skill ids to load in one call." }
                }
            }
        },
        {
            "name": "studio_browser_screenshot",
            "description": "Capture a live JPEG screenshot of the active Studio Canvas browser view, plus current URL, viewport dimensions, error overlay, and recent console errors.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "scroll": { "type": "string", "enum": ["top", "bottom"], "description": "Optional scroll position before capture." }
                }
            }
        },
        {
            "name": "studio_browser_console",
            "description": "Read console logs and runtime errors from the active Studio Canvas browser view.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "level": { "type": "string", "enum": ["all", "errors", "warnings"], "description": "Filter by log level (default all)." },
                    "limit": { "type": "integer", "description": "Maximum entries to return (default 60)." }
                }
            }
        },
        {
            "name": "studio_browser_snapshot",
            "description": "Read the structured DOM outline of the active Studio Canvas page: title, URL, headings, landmarks, interactive elements with ref ids, and Astro source files (passwords masked).",
            "inputSchema": {
                "type": "object",
                "properties": {}
            }
        },
        {
            "name": "studio_browser_click",
            "description": "Click an element on the active Studio Canvas page by snapshot ref (e.g. \"e4\"), CSS selector, or visible text.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "ref": { "type": "string", "description": "Element ref id from studio_browser_snapshot." },
                    "selector": { "type": "string", "description": "CSS selector." },
                    "text": { "type": "string", "description": "Visible link or button text." }
                }
            }
        },
        {
            "name": "studio_browser_type",
            "description": "Type text into an input or textarea on the active Studio Canvas page by ref, selector, or accessible label.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "ref": { "type": "string" },
                    "selector": { "type": "string" },
                    "label": { "type": "string" },
                    "text": { "type": "string" },
                    "submit": { "type": "boolean", "description": "Submit the enclosing form after typing." }
                },
                "required": ["text"]
            }
        },
        {
            "name": "studio_browser_navigate",
            "description": "Navigate the active Studio Canvas tab to another route on the active site's local dev or preview server.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Route path on the active site (e.g. \"/about\" or \"/pricing\")." }
                },
                "required": ["path"]
            }
        },
        {
            "name": "studio_browser_network",
            "description": "Read recent network requests (failed or all) captured from the active Studio Canvas page.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "failedOnly": { "type": "boolean", "description": "Return only 4xx/5xx/network errors (default false)." },
                    "limit": { "type": "integer", "description": "Maximum requests to return (default 40)." }
                }
            }
        },
        {
            "name": "studio_browser_device",
            "description": "Switch the active Studio Canvas preview viewport between desktop and mobile (390px) to inspect responsive layouts.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "device": { "type": "string", "enum": ["desktop", "mobile"] }
                },
                "required": ["device"]
            }
        },
        {
            "name": "studio_review_page",
            "description": "Inspect the rendered page in the Studio Canvas across BOTH desktop and mobile (390px) viewports: checks error overlay, console/network failures, horizontal overflow, heading hierarchy, title/meta/canonical/JSON-LD, image dimensions and alt text, contrast/labels/focus, and attaches live desktop + mobile screenshots.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Optional site path to navigate to before reviewing (e.g. \"/\" or \"/pricing\")." },
                    "mobile": { "type": "boolean", "description": "Include mobile 390px review and screenshot (default true)." }
                }
            }
        },
        {
            "name": "studio_request_env_var",
            "description": "Ask the user to enter a build-time environment variable (API key, analytics ID, embed token) in a secure card in the chat. Studio stores the value encrypted and does not return it. Never print a value in a page, a log or an error. Use the PUBLIC_ prefix for browser-exposed keys and no prefix for build-only secrets. Call studio_list_env_vars first.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "key": { "type": "string", "description": "Uppercase name, e.g. PUBLIC_POSTHOG_KEY or GITHUB_TOKEN. Must not start with OVERTCMS_." },
                    "label": { "type": "string", "description": "Short human title for the card." },
                    "reason": { "type": "string", "description": "One sentence: what the site uses it for." },
                    "placeholder": { "type": "string", "description": "Example format, e.g. \"phc_...\"." },
                    "docsUrl": { "type": "string", "description": "https:// link to where the user finds it." },
                    "secret": { "type": "boolean", "description": "Mask the input (default: true unless PUBLIC_)." }
                },
                "required": ["key"]
            }
        },
        {
            "name": "studio_list_env_vars",
            "description": "List the names (never values) of user-defined build-time environment variables configured for this site in Studio Settings → Environment.",
            "inputSchema": {
                "type": "object",
                "properties": {}
            }
        },
        {
            "name": "studio_read_local_file",
            "description": "Read a local file on this computer (PDF, Markdown, text, JSON, CSV, or source code) as read-only reference material. Credential and secret files are always blocked. Outside the site folder, asks the user once in Ask mode.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Absolute path on this computer (supports ~/, e.g. ~/Documents/brand-brief.pdf)." },
                    "startLine": { "type": "integer", "description": "Optional 1-based start line." },
                    "endLine": { "type": "integer", "description": "Optional 1-based end line." }
                },
                "required": ["path"]
            }
        },
        {
            "name": "studio_list_local_dir",
            "description": "List files and subfolders inside a local folder on this computer (read-only). Secret files are excluded. Outside the site folder, asks the user once in Ask mode.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Absolute folder path on this computer (supports ~/)." },
                    "limit": { "type": "integer", "description": "Maximum entries to return (default 100)." }
                },
                "required": ["path"]
            }
        },
        {
            "name": "studio_ask_user",
            "description": "Ask the user 1 to 4 concise structured questions (single-choice, multi-select, or free text) when an important design, content, or configuration decision is genuinely ambiguous. Pauses until the user answers.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "title": { "type": "string", "description": "Short heading for the prompt card." },
                    "questions": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "id": { "type": "string" },
                                "question": { "type": "string" },
                                "multiSelect": { "type": "boolean" },
                                "options": {
                                    "type": "array",
                                    "items": {
                                        "type": "object",
                                        "properties": {
                                            "label": { "type": "string" },
                                            "description": { "type": "string" }
                                        },
                                        "required": ["label"]
                                    }
                                }
                            },
                            "required": ["id", "question"]
                        }
                    }
                },
                "required": ["questions"]
            }
        }
    ])
}

/// What a Core MCP call needs before it may run.
#[derive(Debug, PartialEq, Clone, Copy)]
enum Gate {
    /// Reads and draft work, which the key Studio uses for it cannot take further.
    Free,
    /// The person's click first.
    Ask,
}

/// An object with its own keys in lower case; none when two would be the same, or one is not ASCII.
fn plain_keys(v: &Value) -> Option<Value> {
    let Some(obj) = v.as_object() else { return Some(json!({})) };
    let mut out = serde_json::Map::new();
    for (k, x) in obj {
        if !k.is_ascii() || out.insert(k.to_ascii_lowercase(), x.clone()).is_some() {
            return None;
        }
    }
    Some(Value::Object(out))
}

/// The boundary API-key models have (`src/ai/tools.ts`), for Core's own tools. Anything Studio does not
/// know asks: Core may gain tools before Studio does.
fn gate_of(tool: &str, args: &Value, ask_schema: bool) -> Gate {
    // Core reads argument names whatever their case, so `Action` is `action` here too; two names it
    // could take for the same one are never let through on Studio's reading of them.
    let Some(args) = plain_keys(args) else { return Gate::Ask };
    let args = &args;
    let text = |v: &Value, key: &str| v.get(key).and_then(Value::as_str).unwrap_or("").trim().to_ascii_lowercase();
    let action = text(args, "action");
    let goes_live = |v: &Value| !matches!(text(v, "status").as_str(), "" | "draft") || ["scheduledat", "unpublishat", "clearunpublishat"].iter().any(|k| v.get(*k).is_some_and(|x| !x.is_null() && x != &Value::Bool(false)));
    let ask = |yes: bool| if yes { Gate::Ask } else { Gate::Free };
    match tool {
        "cms_get_context" | "cms_get_post_type_schema" | "cms_search_reference_options" | "cms_query_entries" | "cms_get_entry" | "cms_upload_media" => Gate::Free,
        "cms_create_entry" | "cms_update_entry" => ask(goes_live(args)),
        "cms_batch_entries" => {
            let drafts = args.get("items").and_then(Value::as_array).is_some_and(|items| {
                items.iter().all(|i| plain_keys(i).is_some_and(|i| matches!(text(&i, "op").as_str(), "create" | "update") && !goes_live(&i)))
            });
            ask(!drafts)
        }
        "cms_manage_schema" => {
            let builds = matches!(action.as_str(), "create_component" | "update_component" | "create_post_type" | "update_post_type");
            let breaking = args.get("confirmbreakingchange").and_then(Value::as_bool).unwrap_or(false);
            ask(!builds || breaking || ask_schema)
        }
        "cms_manage_site" => ask(!matches!(action.as_str(), "" | "get" | "update")),
        "cms_manage_visibility" => ask(!matches!(action.as_str(), "" | "get" | "update" | "preview")),
        "cms_manage_redirects" => ask(!matches!(action.as_str(), "" | "list" | "create")),
        // Core refuses `list_submissions` to this key: what visitors sent stays out of the chat.
        "cms_manage_forms" => ask(!matches!(action.as_str(), "" | "list" | "get" | "create" | "update" | "list_submissions")),
        _ => Gate::Ask,
    }
}

/// Answers a call that may take minutes. An event stream starts at once and is kept alive, so the
/// agent's HTTP client does not give up while a site builds or the person reads the card.
fn answer_slowly<F>(streams: bool, work: F) -> impl std::future::Future<Output = Response>
where
    F: std::future::Future<Output = Value> + Send + 'static,
{
    use axum::response::sse::{Event, KeepAlive, Sse};
    async move {
        if !streams {
            return json_response(StatusCode::OK, work.await);
        }
        let stream = futures_util::stream::once(async move { Ok::<_, std::convert::Infallible>(Event::default().event("message").data(work.await.to_string())) });
        Sse::new(stream).keep_alive(KeepAlive::new().interval(Duration::from_secs(10))).into_response()
    }
}

fn accepts_stream(req: &Request<Body>) -> bool {
    req.headers().get(header::ACCEPT).and_then(|v| v.to_str().ok()).is_some_and(|a| a.contains("text/event-stream"))
}

/// Core's MCP server, for the agent of one chat turn (`/__agent-mcp/core`).
pub async fn handle_core(st: &Shared, req: Request<Body>) -> Response {
    if req.method() != Method::POST {
        return StatusCode::METHOD_NOT_ALLOWED.into_response();
    }
    let session = match extract_bearer(&req).and_then(|t| st.agent_mcp.verify(&t)) {
        Some(s) => s,
        None => return error(StatusCode::UNAUTHORIZED, "unauthorized", "Invalid or expired agent MCP token."),
    };
    let Some(core_url) = session.core_mcp_url.clone() else {
        return error(StatusCode::NOT_FOUND, "no_core", "This chat has no local OvertCMS Core.");
    };
    let streams = accepts_stream(&req);
    let protocol = req.headers().get("mcp-protocol-version").cloned();
    // Media goes up inside the call (base64).
    let bytes = match axum::body::to_bytes(req.into_body(), 48 * 1024 * 1024).await {
        Ok(b) => b,
        Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "too_large", "MCP request body too large."),
    };
    let call: Value = match serde_json::from_slice(&bytes) {
        Ok(v) => v,
        Err(e) => return rpc_err(Value::Null, -32700, &format!("Parse error: {e}")),
    };
    // One call at a time: a batch could carry one Studio does not look at.
    if !call.is_object() {
        return rpc_err(Value::Null, -32600, "Send one request at a time.");
    }
    let id = call.get("id").cloned().unwrap_or(Value::Null);
    let method = call.get("method").and_then(Value::as_str).unwrap_or("").to_string();
    // Only what Studio read goes on, under the names it read it by.
    let resend = |params: Option<Value>| {
        let mut m = serde_json::Map::from_iter([("jsonrpc".to_string(), json!("2.0")), ("method".to_string(), json!(method))]);
        if let Some(i) = call.get("id") {
            m.insert("id".into(), i.clone());
        }
        if let Some(p) = params {
            m.insert("params".into(), p);
        }
        Value::Object(m)
    };
    if method != "tools/call" {
        let call = resend(call.get("params").cloned());
        return match forward_core(st, &session, &core_url, &call, protocol, false).await {
            Ok((StatusCode::ACCEPTED, _)) => StatusCode::ACCEPTED.into_response(),
            Ok((status, v)) => json_response(status, v),
            Err(e) => rpc_err(id, -32603, &e),
        };
    }
    if let Err(out) = same_site(st, &session, "this tool") {
        return rpc_ok(id, out);
    }
    let params = call.get("params").cloned().unwrap_or(Value::Null);
    let tool = params.get("name").and_then(Value::as_str).unwrap_or("").to_string();
    let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
    let gate = gate_of(&tool, &args, session.ask_schema && !session.full_access);
    let session_approved = gate == Gate::Ask
        && tool == "cms_manage_schema"
        && session.approved_tools.lock().ok().is_some_and(|m| m.contains(&tool));
    let needs_prompt = gate == Gate::Ask && !session_approved;
    let call = resend(Some(json!({ "name": tool, "arguments": args })));
    let st = st.clone();
    answer_slowly(streams && needs_prompt, async move {
        if needs_prompt {
            let a = st.agent_mcp.ask(&session.chat, &tool, &args).await;
            if !a.approved {
                return json!({ "jsonrpc": "2.0", "id": id, "result": tool_text(a.result.unwrap_or_else(|| DECLINED.into()), true) });
            }
            if a.scope.as_deref() == Some("session") && tool == "cms_manage_schema" {
                if let Ok(mut m) = session.approved_tools.lock() {
                    m.insert(tool.clone());
                }
            }
            if let Err(out) = same_site(&st, &session, &tool) {
                return json!({ "jsonrpc": "2.0", "id": id, "result": out });
            }
        }
        match forward_core(&st, &session, &core_url, &call, protocol, gate == Gate::Ask).await {
            Ok((_, v)) if v.get("jsonrpc").is_some() => v,
            Ok((status, _)) => json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32603, "message": format!("OvertCMS Core answered {status}.") } }),
            Err(e) => json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32603, "message": e } }),
        }
    })
    .await
}

async fn forward_core(
    st: &Shared,
    session: &AgentMcpSession,
    core_url: &str,
    call: &Value,
    protocol: Option<axum::http::HeaderValue>,
    approved: bool,
) -> Result<(StatusCode, Value), String> {
    for attempt in 0..2 {
        let key = st
            .local_core
            .ensure_agent_api_key(&st.http, &session.site_slug, approved)
            .await
            .ok_or_else(|| "OvertCMS Core is not ready. Try again in a moment.".to_string())?;
        let mut r = st
            .http
            .post(core_url)
            .bearer_auth(&key)
            .header("X-OvertCMS-Site", &session.site_slug)
            .header(header::ACCEPT, "application/json, text/event-stream")
            .timeout(Duration::from_secs(120))
            .json(call);
        if let Some(p) = &protocol {
            r = r.header("Mcp-Protocol-Version", p);
        }
        let res = r.send().await.map_err(|_| "Could not reach OvertCMS Core.".to_string())?;
        let status = StatusCode::from_u16(res.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
        if status == StatusCode::UNAUTHORIZED && attempt == 0 {
            st.local_core.forget_agent_api_key(&session.site_slug, approved);
            continue;
        }
        let body = res.bytes().await.map_err(|_| "OvertCMS Core stopped answering.".to_string())?;
        return Ok((status, serde_json::from_slice(&body).unwrap_or(Value::Null)));
    }
    Err("OvertCMS Core refused Studio's key.".into())
}

/// A turn works on the connection and site it started on: switching either mid-run never moves it to another.
fn same_site_conn(
    conn: Option<crate::settings::Connection>,
    session: &AgentMcpSession,
    name: &str,
) -> Result<crate::settings::Connection, Value> {
    let Some(conn) = conn else {
        return Err(tool_text("No active Studio connection.".into(), true));
    };
    if conn.id != session.conn_id {
        return Err(tool_text(
            format!("Active connection changed; start a new turn before calling {name}."),
            true,
        ));
    }
    if conn.active_site_slug() != session.site_slug {
        return Err(tool_text(
            format!("Active site changed from \"{}\" to \"{}\"; start a new turn before calling {name}.", session.site_slug, conn.active_site_slug()),
            true,
        ));
    }
    Ok(conn)
}

fn same_site(st: &Shared, session: &AgentMcpSession, name: &str) -> Result<crate::settings::Connection, Value> {
    same_site_conn(st.active(), session, name)
}

pub async fn handle(st: &Shared, req: Request<Body>) -> Response {
    if req.method() == Method::GET || req.method() == Method::DELETE {
        // Streamable HTTP MCP probes or session teardown.
        return StatusCode::METHOD_NOT_ALLOWED.into_response();
    }
    if req.method() != Method::POST {
        return error(StatusCode::METHOD_NOT_ALLOWED, "method_not_allowed", "POST required.");
    }
    let Some(token) = extract_bearer(&req) else {
        return error(StatusCode::UNAUTHORIZED, "unauthorized", "Missing bearer token.");
    };
    let Some(session) = st.agent_mcp.verify(&token) else {
        return error(StatusCode::UNAUTHORIZED, "unauthorized", "Invalid or expired agent MCP token.");
    };

    let streams = accepts_stream(&req);
    let bytes = match axum::body::to_bytes(req.into_body(), 1024 * 1024).await {
        Ok(b) => b,
        Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "too_large", "MCP request body too large."),
    };
    let v: Value = match serde_json::from_slice(&bytes) {
        Ok(v) => v,
        Err(e) => return rpc_err(Value::Null, -32700, &format!("Parse error: {e}")),
    };
    let id = v.get("id").cloned().unwrap_or(Value::Null);
    let method = v.get("method").and_then(Value::as_str).unwrap_or("");
    let params = v.get("params").cloned().unwrap_or_else(|| json!({}));

    match method {
        "initialize" => rpc_ok(
            id,
            json!({
                "protocolVersion": "2024-11-05",
                "capabilities": { "tools": {} },
                "serverInfo": { "name": "overtcms-studio", "version": st.version },
            }),
        ),
        "notifications/initialized" | "notifications/cancelled" => StatusCode::ACCEPTED.into_response(),
        "ping" => rpc_ok(id, json!({})),
        "tools/list" => rpc_ok(id, json!({ "tools": tool_definitions() })),
        "tools/call" => {
            let name = params.get("name").and_then(Value::as_str).unwrap_or("").to_string();
            let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
            let slow = matches!(
                name.as_str(),
                "studio_build_preview"
                    | "studio_request_env_var"
                    | "studio_review_page"
                    | "studio_dev_server_logs"
                    | "studio_read_local_file"
                    | "studio_list_local_dir"
                    | "studio_ask_user"
                    | "studio_browser_navigate"
            ) || canvas_act(&name).is_some();
            let st = st.clone();
            answer_slowly(streams && slow, async move {
                let res = call_tool(&st, &session, &name, args).await;
                json!({ "jsonrpc": "2.0", "id": id, "result": res })
            })
            .await
        }
        _ => rpc_err(id, -32601, &format!("Method not found: {method}")),
    }
}

/// Shows the Canvas as a phone or a desktop, and waits until its view has changed. False if it did not.
async fn show_device(st: &Shared, canvas_id: &str, mobile: bool) -> bool {
    if st.canvas.is_mobile(canvas_id) == mobile {
        return true;
    }
    let _ = st.events.send(json!({ "type": "canvas-device", "id": canvas_id, "mobile": mobile }));
    for _ in 0..30 {
        tokio::time::sleep(Duration::from_millis(100)).await;
        if st.canvas.is_mobile(canvas_id) == mobile {
            // The page loads again as the new device sees it.
            tokio::time::sleep(Duration::from_millis(400)).await;
            for _ in 0..30 {
                let idle = st.canvas.eval(canvas_id, "window.__overtCanvas ? window.__overtCanvas.idle().ready : false", Duration::from_secs(2)).await;
                if matches!(idle, Ok(Value::Bool(true))) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
            return true;
        }
    }
    false
}

/// Looks at the page as a desktop, then as a phone, and leaves the Canvas the way the person had it.
/// `None` for a viewport the Canvas did not change to (or that was not asked for).
async fn look_at_viewports<T, S, L>(was_mobile: bool, include_mobile: bool, show: impl Fn(bool) -> S, look: impl Fn(bool) -> L) -> (Option<T>, Option<T>)
where
    S: std::future::Future<Output = bool>,
    L: std::future::Future<Output = T>,
{
    let desktop = if show(false).await { Some(look(false).await) } else { None };
    let mobile = if include_mobile && desktop.is_some() && show(true).await { Some(look(true).await) } else { None };
    show(was_mobile).await;
    (desktop, mobile)
}

/// Checks that a `studio_review_page` navigation target stays strictly on the active dev or preview origin.
fn is_allowed_review_target(target: &str, allowed_origins: &[String]) -> bool {
    let Ok(u) = url::Url::parse(target) else { return false };
    if !matches!(u.scheme(), "http" | "https") {
        return false;
    }
    let orig = u.origin().ascii_serialization();
    allowed_origins.iter().any(|a| {
        url::Url::parse(a)
            .ok()
            .is_some_and(|au| au.origin().ascii_serialization() == orig)
    })
}

/// What a tool does to the page in the Canvas: reads it, or acts in it as the person would.
#[derive(Clone, Copy, Debug, PartialEq)]
enum CanvasAct {
    Read,
    Act,
}

fn canvas_act(tool: &str) -> Option<CanvasAct> {
    match tool {
        "studio_browser_click" | "studio_browser_type" => Some(CanvasAct::Act),
        "studio_browser_console" | "studio_browser_screenshot" | "studio_browser_snapshot" | "studio_browser_network" | "studio_review_page" => Some(CanvasAct::Read),
        _ => None,
    }
}

/// Whether a tool asks first on the page the Canvas is on. The site's own dev server and preview are
/// free. Anywhere else (the Admin, another website) the page may be signed in as the person, so an
/// agent there acts with their account: it asks in every mode, as publishing and deleting do.
/// Gives the page's origin to ask about.
fn canvas_asks(page: &str, own_origins: &[String]) -> Option<String> {
    if page.is_empty() || page.starts_with("about:") || is_allowed_review_target(page, own_origins) {
        return None;
    }
    Some(url::Url::parse(page).map(|u| u.origin().ascii_serialization()).unwrap_or_else(|_| page.to_string()))
}

/// The origins the Canvas shows the site itself from: its preview, and its dev server.
fn site_origins(st: &Shared) -> Vec<String> {
    let mut own = vec![st.preview_url()];
    own.extend(st.dev.status().url);
    own
}

/// The Canvas page a tool was let on: the view that was looked at, and the origin it was on. The tool
/// goes through here, so it can neither read nor act anywhere else.
struct CanvasPage<'a> {
    canvas: &'a crate::canvas::Canvas,
    id: String,
    origin: String,
}

impl<'a> CanvasPage<'a> {
    fn new(st: &'a Shared, id: String, address: &str) -> Self {
        Self { canvas: &st.canvas, id, origin: crate::canvas::origin_of(address) }
    }
    async fn eval(&self, expr: &str, timeout: Duration) -> Result<Value, String> {
        self.canvas.eval_on(&self.id, &self.origin, expr, timeout).await
    }
    async fn screenshot(&self, max_width: f64, quality: f64) -> Result<Vec<u8>, String> {
        self.canvas.screenshot_on(&self.id, &self.origin, Some(max_width), quality).await
    }
}

/// Holds a Canvas tool until the person allows it on this page (see `canvas_asks`). Reading may be
/// allowed for the rest of the chat; each click and each text is asked for on its own. `None`: no
/// Canvas is open.
async fn canvas_allowed<'a>(st: &'a Shared, session: &AgentMcpSession, tool: &str, act: CanvasAct, args: &Value) -> Result<Option<CanvasPage<'a>>, Value> {
    let Some(canvas_id) = st.canvas.active_id() else { return Ok(None) };
    // Where the browser itself says it is, never what the page says, nor what it is only loading yet.
    let page = st.canvas.read_state(&canvas_id).await.map_err(|e| tool_text(e, true))?.committed;
    let on = CanvasPage::new(st, canvas_id.clone(), &page);
    let Some(origin) = canvas_asks(&page, &site_origins(st)) else { return Ok(Some(on)) };
    let kept = format!("canvas-read:{origin}");
    if act == CanvasAct::Read && session.approved_tools.lock().ok().is_some_and(|m| m.contains(&kept)) {
        return Ok(Some(on));
    }
    // Without its query: an address may carry a sign-in token, and the card stays in the chat.
    let shown = page.split(['?', '#']).next().unwrap_or(&page);
    let input = json!({ "page": shown, "origin": origin, "act": tool.trim_start_matches("studio_browser_"), "reads": act == CanvasAct::Read, "input": args });
    let a = st.agent_mcp.ask(&session.chat, "canvas_page", &input).await;
    if !a.approved {
        return Err(tool_text(a.result.unwrap_or_else(|| DECLINED.into()), true));
    }
    // The page may have moved while the card waited: the yes was for the page it named.
    let now = st.canvas.read_state(&canvas_id).await.map_err(|e| tool_text(e, true))?.committed;
    let moved = match act {
        CanvasAct::Read => crate::canvas::origin_of(&now) != on.origin,
        CanvasAct::Act => now != page,
    };
    if moved || st.canvas.active_id().as_deref() != Some(canvas_id.as_str()) {
        return Err(tool_text("The Canvas moved to another page while this waited for approval, so nothing was done. Look at the page again first.".into(), true));
    }
    if act == CanvasAct::Read && a.scope.as_deref() == Some("session") {
        if let Ok(mut m) = session.approved_tools.lock() {
            m.insert(kept);
        }
    }
    Ok(Some(on))
}

fn local_path_preapproved(session: &AgentMcpSession, target: &Path) -> bool {
    if session.full_access {
        return true;
    }
    if let Some(root) = &session.workspace_root {
        if super::local_files::is_inside_dir(target, root) {
            return true;
        }
    }
    if let Ok(folders) = session.approved_folders.lock() {
        if folders.iter().any(|dir| super::local_files::is_inside_dir(target, dir)) {
            return true;
        }
    }
    false
}

async fn call_tool(st: &Shared, session: &AgentMcpSession, name: &str, args: Value) -> Value {
    let active_conn = match same_site(st, session, name) {
        Ok(c) => c,
        Err(out) => return out,
    };
    // A review of a named page goes to the site's own page first: nothing is read where the Canvas is now.
    let opens_own_page = name == "studio_review_page" && args.get("path").and_then(Value::as_str).is_some_and(|p| !p.trim().is_empty());
    let page = match canvas_act(name).filter(|_| !opens_own_page) {
        Some(act) => match canvas_allowed(st, session, name, act, &args).await {
            Ok(page) => page,
            Err(out) => return out,
        },
        None => None,
    };
    match name {
        "studio_request_env_var" => {
            let a = st.agent_mcp.ask(&session.chat, "request_env_var", &args).await;
            tool_text(a.result.unwrap_or_else(|| "The person did not enter it. Keep the feature gated so the site works without it.".into()), !a.approved)
        }
        "studio_ask_user" => {
            let a = st.agent_mcp.ask(&session.chat, "ask_user", &args).await;
            if !a.approved {
                return tool_text(a.result.unwrap_or_else(|| "The person skipped these questions. Make a sensible default choice or ask in chat.".into()), true);
            }
            tool_text(a.result.unwrap_or_else(|| "{}".into()), false)
        }
        "studio_read_local_file" => {
            let raw_path = args.get("path").and_then(Value::as_str).unwrap_or("");
            let canonical = match super::local_files::resolve_safe_local_path(raw_path) {
                Ok(p) => p,
                Err((_, _, msg)) => return tool_text(msg, true),
            };
            if !local_path_preapproved(session, &canonical) {
                let folder = canonical.parent().unwrap_or(&canonical).to_path_buf();
                let ask_input = json!({
                    "path": canonical.to_string_lossy(),
                    "dir": folder.to_string_lossy(),
                });
                let a = st.agent_mcp.ask(&session.chat, "read_local_file", &ask_input).await;
                if !a.approved {
                    return tool_text(a.result.unwrap_or_else(|| DECLINED.into()), true);
                }
                if a.scope.as_deref() == Some("session") {
                    if let Ok(mut folders) = session.approved_folders.lock() {
                        if !folders.contains(&folder) {
                            folders.push(folder);
                        }
                    }
                }
            }
            let start = args.get("startLine").and_then(Value::as_u64).map(|v| v as usize);
            let end = args.get("endLine").and_then(Value::as_u64).map(|v| v as usize);
            match super::local_files::read_local_file(&canonical.to_string_lossy(), start, end).await {
                Ok(v) => tool_text(serde_json::to_string_pretty(&v).unwrap_or_default(), false),
                Err((_, _, msg)) => tool_text(msg, true),
            }
        }
        "studio_list_local_dir" => {
            let raw_path = args.get("path").and_then(Value::as_str).unwrap_or("");
            let canonical = match super::local_files::resolve_safe_local_path(raw_path) {
                Ok(p) => p,
                Err((_, _, msg)) => return tool_text(msg, true),
            };
            if !local_path_preapproved(session, &canonical) {
                let ask_input = json!({
                    "path": canonical.to_string_lossy(),
                    "dir": canonical.to_string_lossy(),
                });
                let a = st.agent_mcp.ask(&session.chat, "list_local_dir", &ask_input).await;
                if !a.approved {
                    return tool_text(a.result.unwrap_or_else(|| DECLINED.into()), true);
                }
                if a.scope.as_deref() == Some("session") {
                    if let Ok(mut folders) = session.approved_folders.lock() {
                        if !folders.contains(&canonical) {
                            folders.push(canonical.clone());
                        }
                    }
                }
            }
            let limit = args.get("limit").and_then(Value::as_u64).map(|v| v as usize);
            match super::local_files::list_local_dir(&canonical.to_string_lossy(), limit) {
                Ok(v) => tool_text(serde_json::to_string_pretty(&v).unwrap_or_default(), false),
                Err((_, _, msg)) => tool_text(msg, true),
            }
        }
        "studio_build_preview" => {
            let Some(root) = &session.workspace_root else {
                return tool_text("No site folder is connected for this workspace.".into(), true);
            };
            let out = super::workspace::build_for_agent(st, root, &active_conn).await;
            let ok = out.get("ok").and_then(Value::as_bool).unwrap_or(false);
            tool_text(serde_json::to_string_pretty(&out).unwrap_or_default(), !ok)
        }
        "studio_dev_server_logs" => {
            if args.get("restart").and_then(Value::as_bool).unwrap_or(false) {
                st.dev.restart(st, &active_conn).await;
            }
            let status = st.dev.status();
            let errors_only = args.get("errorsOnly").and_then(Value::as_bool).unwrap_or(false);
            let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(120).clamp(1, 600) as usize;
            let lines: Vec<String> = st
                .dev
                .logs_since(0, 600)
                .into_iter()
                .filter(|l| !errors_only || l.stream == "err")
                .map(|l| if l.stream == "err" { format!("! {}", l.text) } else { l.text })
                .collect();
            let start = lines.len().saturating_sub(limit);
            let out = json!({
                "state": status.state,
                "url": status.url,
                "error": status.error,
                "lines": &lines[start..],
            });
            tool_text(serde_json::to_string_pretty(&out).unwrap_or_default(), false)
        }
        "studio_list_env_vars" => {
            match super::site_env::list_summaries(&st.config_dir, &active_conn.id, &session.site_slug) {
                Ok(vars) => {
                    let keys: Vec<Value> = vars
                        .into_iter()
                        .map(|v| json!({ "key": v.key, "scope": if v.is_public { "public" } else { "build-only" } }))
                        .collect();
                    tool_text(serde_json::to_string_pretty(&json!({ "vars": keys })).unwrap_or_default(), false)
                }
                Err(e) => tool_text(format!("Could not read site environment variables: {e}"), true),
            }
        }
        "studio_list_skills" => {
            let Some(root) = &session.workspace_root else {
                return tool_text("No site folder is connected.".into(), true);
            };
            let idx = root.join(".overtcms").join("skills").join("INDEX.md");
            match std::fs::read_to_string(&idx) {
                Ok(text) => tool_text(text, false),
                Err(_) => tool_text("No Studio skills materialized in .overtcms/skills/ yet.".into(), true),
            }
        }
        "studio_load_skill" => {
            let Some(root) = &session.workspace_root else {
                return tool_text("No site folder is connected.".into(), true);
            };
            let mut ids: Vec<String> = vec![];
            if let Some(single) = args.get("id").and_then(Value::as_str) {
                if !single.trim().is_empty() {
                    ids.push(single.trim().to_string());
                }
            }
            if let Some(arr) = args.get("ids").and_then(Value::as_array) {
                for item in arr {
                    if let Some(s) = item.as_str() {
                        if !s.trim().is_empty() && !ids.contains(&s.trim().to_string()) {
                            ids.push(s.trim().to_string());
                        }
                    }
                }
            }
            if ids.is_empty() {
                return tool_text("Provide `id` or `ids`.".into(), true);
            }
            let dir = root.join(".overtcms").join("skills");
            let mut parts: Vec<String> = vec![];
            let mut missing: Vec<String> = vec![];
            for raw in ids.into_iter().take(8) {
                let clean: String = raw
                    .to_ascii_lowercase()
                    .chars()
                    .filter(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == '-')
                    .collect();
                let path = dir.join(format!("{clean}.md"));
                match std::fs::read_to_string(&path) {
                    Ok(body) => {
                        // Label third-party custom skills honestly and neutralize closing tags.
                        let source = if clean.starts_with("custom-") { "custom" } else { "studio" };
                        let safe_body = body.replace("</skill>", "&lt;/skill&gt;");
                        parts.push(format!("<skill source=\"{source}\" id=\"{clean}\">\n{safe_body}\n</skill>"));
                    }
                    Err(_) => missing.push(raw),
                }
            }
            if parts.is_empty() {
                return tool_text(format!("Skill(s) not found: {}", missing.join(", ")), true);
            }
            if !missing.is_empty() {
                parts.push(format!("Missing skills: {}", missing.join(", ")));
            }
            tool_text(parts.join("\n\n"), false)
        }
        "studio_browser_console" => {
            let Some(page) = page else {
                return tool_text("No Canvas browser tab is open in Studio right now. Ask the user to open the Canvas or run studio_build_preview.".into(), true);
            };
            let level = match args.get("level").and_then(Value::as_str) {
                Some("errors") => "\"error\"",
                Some("warnings") => "\"warn+\"",
                _ => "undefined",
            };
            let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(60).clamp(1, 400) as usize;
            let expr = format!("window.__overtCanvas ? window.__overtCanvas.logs(0, {level}) : []");
            match page.eval(&expr, Duration::from_secs(5)).await {
                Ok(Value::Array(arr)) => {
                    let start = arr.len().saturating_sub(limit);
                    let out = json!({ "total": arr.len(), "entries": &arr[start..] });
                    tool_text(serde_json::to_string_pretty(&out).unwrap_or_default(), false)
                }
                Ok(other) => tool_text(other.to_string(), false),
                Err(e) => tool_text(format!("Could not read Canvas console: {e}"), true),
            }
        }
        "studio_browser_screenshot" => {
            let Some(page) = page else {
                return tool_text("No Canvas browser tab is open in Studio right now.".into(), true);
            };
            if let Some(scroll) = args.get("scroll").and_then(Value::as_str) {
                if scroll == "top" || scroll == "bottom" {
                    let _ = page.eval(&format!("window.__overtCanvas && window.__overtCanvas.scroll({{\"to\":{}}})", json!(scroll)), Duration::from_secs(3)).await;
                    tokio::time::sleep(Duration::from_millis(150)).await;
                }
            }
            let meta = page
                .eval("window.__overtCanvas ? window.__overtCanvas.where() : null", Duration::from_secs(3))
                .await
                .unwrap_or(Value::Null);
            let errors = page
                .eval("window.__overtCanvas ? window.__overtCanvas.logs(0, \"error\").slice(-5) : []", Duration::from_secs(3))
                .await
                .unwrap_or_else(|_| json!([]));
            match page.screenshot(1280.0, 0.75).await {
                Ok(bytes) => {
                    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
                    let summary = serde_json::to_string_pretty(&json!({ "page": meta, "consoleErrors": errors })).unwrap_or_default();
                    json!({
                        "content": [
                            { "type": "text", "text": summary },
                            { "type": "image", "data": b64, "mimeType": "image/jpeg" }
                        ],
                        "isError": false
                    })
                }
                Err(e) => tool_text(format!("Screenshot failed: {e}"), true),
            }
        }
        "studio_browser_snapshot" => {
            let Some(page) = page else {
                return tool_text("No Canvas browser tab is open in Studio right now.".into(), true);
            };
            match page.eval("window.__overtCanvas ? window.__overtCanvas.outline() : null", Duration::from_secs(5)).await {
                Ok(val) => tool_text(serde_json::to_string_pretty(&val).unwrap_or_default(), false),
                Err(e) => tool_text(format!("Could not read Canvas snapshot: {e}"), true),
            }
        }
        "studio_browser_click" => {
            let Some(page) = page else {
                return tool_text("No Canvas browser tab is open in Studio right now.".into(), true);
            };
            let arg_json = serde_json::to_string(&args).unwrap_or_else(|_| "{}".into());
            let expr = format!("window.__overtCanvas ? window.__overtCanvas.click({arg_json}) : 'Canvas helper unavailable'");
            match page.eval(&expr, Duration::from_secs(5)).await {
                Ok(val) => tool_text(val.as_str().map(str::to_string).unwrap_or_else(|| val.to_string()), false),
                Err(e) => tool_text(format!("Click failed: {e}"), true),
            }
        }
        "studio_browser_type" => {
            let Some(page) = page else {
                return tool_text("No Canvas browser tab is open in Studio right now.".into(), true);
            };
            let arg_json = serde_json::to_string(&args).unwrap_or_else(|_| "{}".into());
            let expr = format!("window.__overtCanvas ? window.__overtCanvas.type({arg_json}) : 'Canvas helper unavailable'");
            match page.eval(&expr, Duration::from_secs(5)).await {
                Ok(val) => tool_text(val.as_str().map(str::to_string).unwrap_or_else(|| val.to_string()), false),
                Err(e) => tool_text(format!("Type failed: {e}"), true),
            }
        }
        "studio_browser_navigate" => {
            let Some(canvas_id) = st.canvas.active_id() else {
                return tool_text("No Canvas browser tab is open in Studio right now.".into(), true);
            };
            let path = args.get("path").and_then(Value::as_str).unwrap_or("/").trim();
            let dev_url = st.dev.status().url;
            let preview_url = st.preview_url();
            let base = dev_url.unwrap_or(preview_url);
            let target = if path.starts_with("http://") || path.starts_with("https://") {
                path.to_string()
            } else {
                format!("{}/{}", base.trim_end_matches('/'), path.trim_start_matches('/'))
            };
            if !is_allowed_review_target(&target, &site_origins(st)) {
                return tool_text(format!("Refused to navigate outside the active site's local dev/preview origin: {target}"), true);
            }
            if let Err(e) = st.canvas.navigate(&canvas_id, &target) {
                return tool_text(format!("Could not navigate to {target}: {e}"), true);
            }
            tokio::time::sleep(Duration::from_millis(750)).await;
            let meta = CanvasPage::new(st, canvas_id, &target)
                .eval("window.__overtCanvas ? window.__overtCanvas.where() : null", Duration::from_secs(3))
                .await
                .unwrap_or(Value::Null);
            tool_text(serde_json::to_string_pretty(&json!({ "navigated": target, "page": meta })).unwrap_or_default(), false)
        }
        "studio_browser_network" => {
            let Some(page) = page else {
                return tool_text("No Canvas browser tab is open in Studio right now.".into(), true);
            };
            let failed_only = args.get("failedOnly").and_then(Value::as_bool).unwrap_or(false);
            let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(40).clamp(1, 200) as usize;
            let expr = format!(
                "window.__overtCanvas ? window.__overtCanvas.net(0, {}) : []",
                if failed_only { "true" } else { "false" }
            );
            match page.eval(&expr, Duration::from_secs(5)).await {
                Ok(Value::Array(arr)) => {
                    let start = arr.len().saturating_sub(limit);
                    tool_text(serde_json::to_string_pretty(&json!({ "total": arr.len(), "requests": &arr[start..] })).unwrap_or_default(), false)
                }
                Ok(other) => tool_text(other.to_string(), false),
                Err(e) => tool_text(format!("Could not read network log: {e}"), true),
            }
        }
        "studio_browser_device" => {
            let Some(canvas_id) = st.canvas.active_id() else {
                return tool_text("No Canvas browser tab is open in Studio right now.".into(), true);
            };
            let mobile = args.get("device").and_then(Value::as_str).unwrap_or("desktop") == "mobile";
            if !show_device(st, &canvas_id, mobile).await {
                return tool_text("The Canvas did not change its viewport: it may be closed or hidden. Ask the user to open the Canvas.".into(), true);
            }
            tool_text(json!({ "device": if mobile { "mobile" } else { "desktop" } }).to_string(), false)
        }
        "studio_review_page" => {
            let mut page = page;
            if let Some(path) = args.get("path").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
                let Some(canvas_id) = st.canvas.active_id() else {
                    return tool_text("No Canvas browser tab is open in Studio right now. Run studio_build_preview to verify the build.".into(), true);
                };
                let dev_url = st.dev.status().url;
                let preview_url = st.preview_url();
                let base = dev_url.unwrap_or(preview_url);
                let target = if path.starts_with("http://") || path.starts_with("https://") {
                    path.to_string()
                } else {
                    format!("{}/{}", base.trim_end_matches('/'), path.trim_start_matches('/'))
                };
                if !is_allowed_review_target(&target, &site_origins(st)) {
                    return tool_text(
                        format!("Refused to navigate studio_review_page outside the active dev/preview origin: {target}"),
                        true,
                    );
                }
                if let Err(e) = st.canvas.navigate(&canvas_id, &target) {
                    return tool_text(format!("Could not navigate to {target}: {e}"), true);
                }
                // A slow page is waited for: until it is there, the one before it still is.
                for _ in 0..12 {
                    tokio::time::sleep(Duration::from_millis(900)).await;
                    if !st.canvas.read_state(&canvas_id).await.is_ok_and(|s| s.loading) {
                        break;
                    }
                }
                page = Some(CanvasPage::new(st, canvas_id, &target));
            }
            let Some(page) = page else {
                return tool_text("No Canvas browser tab is open in Studio right now. Run studio_build_preview to verify the build.".into(), true);
            };
            let include_mobile = args.get("mobile").and_then(Value::as_bool).unwrap_or(true);
            let look = |mobile: bool| {
                let page = &page;
                async move {
                    let report = page
                        .eval("window.__overtCanvas && window.__overtCanvas.review ? window.__overtCanvas.review() : null", Duration::from_secs(8))
                        .await
                        .unwrap_or_else(|e| json!({ "error": e }));
                    let shot = page.screenshot(if mobile { 420.0 } else { 1280.0 }, 0.72).await.ok();
                    (report, shot)
                }
            };
            let was_mobile = st.canvas.is_mobile(&page.id);
            let (desktop, mobile) = look_at_viewports(was_mobile, include_mobile, |mobile| show_device(st, &page.id, mobile), look).await;
            let Some((desktop_report, desktop_shot)) = desktop else {
                return tool_text("The Canvas did not change to its desktop viewport: it may be closed or hidden. Ask the user to open the Canvas.".into(), true);
            };
            let (mobile_report, mobile_shot) = mobile.unwrap_or_else(|| (json!({ "error": "The Canvas did not change to its mobile viewport, so mobile was not checked." }), None));
            let mut content = Vec::new();
            let combined = if include_mobile {
                json!({ "desktop": desktop_report, "mobile": mobile_report })
            } else {
                desktop_report
            };
            content.push(json!({
                "type": "text",
                "text": serde_json::to_string_pretty(&combined).unwrap_or_default()
            }));
            if let Some(bytes) = desktop_shot {
                content.push(json!({
                    "type": "image",
                    "data": base64::engine::general_purpose::STANDARD.encode(&bytes),
                    "mimeType": "image/jpeg"
                }));
            }
            if let Some(bytes) = mobile_shot {
                content.push(json!({
                    "type": "image",
                    "data": base64::engine::general_purpose::STANDARD.encode(&bytes),
                    "mimeType": "image/jpeg"
                }));
            }
            json!({ "content": content, "isError": false })
        }
        _ => tool_text(format!("Unknown Studio tool: {name}"), true),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clearing_a_take_down_time_asks_first() {
        let gate = |v: Value| gate_of("cms_update_entry", &v, false);
        assert!(matches!(gate(json!({"id": "1", "data": {}, "ClearUnpublishAt": true})), Gate::Ask));
        assert!(matches!(gate(json!({"id": "1", "data": {}, "clearUnpublishAt": false})), Gate::Free));
    }

    #[tokio::test]
    async fn a_review_sees_both_viewports_and_leaves_the_canvas_as_it_was() {
        for was in [true, false] {
            for include_mobile in [true, false] {
                let now = std::cell::Cell::new(was);
                let show = |mobile| {
                    now.set(mobile);
                    async { true }
                };
                let look = |_| std::future::ready(now.get());
                let (desktop, mobile) = look_at_viewports(was, include_mobile, show, look).await;
                assert_eq!(desktop, Some(false), "the desktop check ran on the desktop page");
                assert_eq!(mobile, include_mobile.then_some(true));
                assert_eq!(now.get(), was);
            }
        }
        let (desktop, mobile) = look_at_viewports(true, true, |_| async { false }, std::future::ready).await;
        assert_eq!((desktop, mobile), (None, None));
    }

    #[test]
    fn typing_names_its_field_by_label() {
        let defs = tool_definitions();
        let tool = defs.as_array().unwrap().iter().find(|d| d["name"] == "studio_browser_type").unwrap();
        assert!(tool["inputSchema"]["properties"]["label"].is_object());
        assert_eq!(tool["inputSchema"]["required"], json!(["text"]));
    }

    #[test]
    fn tool_definitions_cover_core_studio_checks() {
        let defs = tool_definitions();
        let names: Vec<&str> = defs
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v.get("name").and_then(Value::as_str))
            .collect();
        assert!(names.contains(&"studio_build_preview"));
        assert!(names.contains(&"studio_dev_server_logs"));
        assert!(names.contains(&"studio_review_page"));
        assert!(names.contains(&"studio_load_skill"));
        assert!(names.contains(&"studio_request_env_var"));
        assert!(names.contains(&"studio_read_local_file"));
        assert!(names.contains(&"studio_list_local_dir"));
        assert!(names.contains(&"studio_ask_user"));
        assert!(names.contains(&"studio_browser_snapshot"));
        assert!(names.contains(&"studio_browser_click"));
        assert!(names.contains(&"studio_browser_type"));
        assert!(names.contains(&"studio_browser_navigate"));
        assert!(names.contains(&"studio_browser_network"));
        assert!(names.contains(&"studio_browser_device"));
        // Publish and delete are Core's tools, behind the approval gate below: never Studio's own.
        assert!(!names.iter().any(|n| n.contains("publish") || n.contains("delete")));
    }

    #[test]
    fn core_calls_that_publish_delete_or_take_down_wait_for_the_person() {
        let gate = |tool: &str, args: Value| gate_of(tool, &args, false);
        for (tool, args) in [
            ("cms_get_context", json!({})),
            ("cms_create_entry", json!({ "postType": "posts", "data": {} })),
            ("cms_create_entry", json!({ "status": "draft" })),
            ("cms_update_entry", json!({ "idOrSlug": "a", "data": {} })),
            ("cms_batch_entries", json!({ "items": [{ "op": "create" }, { "op": "update" }] })),
            ("cms_manage_schema", json!({ "action": "create_post_type", "slug": "a" })),
            ("cms_manage_forms", json!({ "action": "create" })),
            ("cms_manage_forms", json!({})),
            ("cms_manage_visibility", json!({ "action": "update" })),
            ("cms_manage_redirects", json!({ "action": "create" })),
        ] {
            assert_eq!(gate(tool, args.clone()), Gate::Free, "{tool} {args}");
        }
        for (tool, args) in [
            ("cms_transition_entry", json!({ "action": "publish" })),
            ("cms_transition_entry", json!({ "action": "trash" })),
            ("cms_create_entry", json!({ "status": "Published" })),
            ("cms_create_entry", json!({ "scheduledAt": "2030-01-01T00:00:00Z" })),
            ("cms_batch_entries", json!({ "items": [{ "op": "create" }, { "op": "trash" }] })),
            ("cms_batch_entries", json!({ "items": [{ "op": "create", "status": "published" }] })),
            ("cms_batch_entries", json!({ "items": [{}] })),
            ("cms_batch_entries", json!({})),
            ("cms_manage_schema", json!({ "action": "delete_post_type", "slug": "a" })),
            ("cms_manage_schema", json!({ "action": " DELETE_component ", "slug": "a" })),
            ("cms_manage_schema", json!({ "action": "update_post_type", "confirmBreakingChange": true })),
            ("cms_manage_forms", json!({ "action": "Delete", "slug": "contact" })),
            ("cms_manage_redirects", json!({ "action": "delete" })),
            ("cms_something_new", json!({})),
            // Core matches names without regard to case: neither spelling slips past.
            ("cms_manage_forms", json!({ "Action": "delete", "slug": "contact" })),
            ("cms_manage_forms", json!({ "action": "get", "ACTION": "delete" })),
        ] {
            assert_eq!(gate(tool, args.clone()), Gate::Ask, "{tool} {args}");
        }
        // Settings → "Ask first" for schema changes holds for CLI agents too.
        assert_eq!(gate_of("cms_manage_schema", &json!({ "action": "create_component" }), true), Gate::Ask);
    }

    #[tokio::test]
    async fn a_question_waits_for_its_own_answer_and_a_closed_chat_is_a_no() {
        let mcp = AgentMcp::default();
        let (tx, mut rx) = tokio::sync::mpsc::channel::<Value>(4);
        let args = json!({ "action": "delete" });
        let (answer, _) = tokio::join!(mcp.ask(&tx, "cms_manage_forms", &args), async {
            let ev = rx.recv().await.unwrap();
            assert_eq!(ev["tool"], "cms_manage_forms");
            assert!(!mcp.answer("other", Answer { approved: true, result: None, scope: None }));
            assert!(mcp.answer(ev["id"].as_str().unwrap(), Answer { approved: true, result: None, scope: Some("session".into()) }));
        });
        assert!(answer.approved);
        assert_eq!(answer.scope.as_deref(), Some("session"));
        drop(rx);
        assert!(!mcp.ask(&tx, "cms_manage_forms", &args).await.approved);
        assert!(mcp.asks.lock().unwrap().is_empty());
    }

    #[test]
    fn canvas_tools_ask_first_on_the_admin_and_other_sites() {
        let own = vec!["http://127.0.0.1:47821".to_string(), "http://127.0.0.1:4321".to_string()];
        for page in ["", "about:blank", "http://127.0.0.1:4321/contact", "http://127.0.0.1:47821/"] {
            assert_eq!(canvas_asks(page, &own), None, "{page}");
        }
        assert_eq!(canvas_asks("http://127.0.0.1:47824/?site=a", &own).as_deref(), Some("http://127.0.0.1:47824"));
        assert_eq!(canvas_asks("https://admin.example.com/entries", &own).as_deref(), Some("https://admin.example.com"));
        assert_eq!(canvas_asks("http://127.0.0.1:4321@evil.example/", &own).as_deref(), Some("http://evil.example"));
        // Every tool that touches the page is held; only those that act in it are asked for each time.
        for d in tool_definitions().as_array().unwrap() {
            let name = d["name"].as_str().unwrap();
            let touches = name == "studio_review_page" || (name.starts_with("studio_browser_") && !matches!(name, "studio_browser_navigate" | "studio_browser_device"));
            assert_eq!(canvas_act(name).is_some(), touches, "{name}");
        }
        assert_eq!(canvas_act("studio_browser_click"), Some(CanvasAct::Act));
        assert_eq!(canvas_act("studio_browser_type"), Some(CanvasAct::Act));
    }

    #[test]
    fn review_page_only_allows_dev_and_preview_origins() {
        let allowed = vec!["http://127.0.0.1:4321".to_string(), "http://127.0.0.1:47821".to_string()];
        assert!(is_allowed_review_target("http://127.0.0.1:4321/about", &allowed));
        assert!(is_allowed_review_target("http://127.0.0.1:47821/", &allowed));
        assert!(!is_allowed_review_target("https://evil.example/phish", &allowed));
        assert!(!is_allowed_review_target("http://127.0.0.1:47820/admin", &allowed));
        assert!(!is_allowed_review_target("file:///etc/passwd", &allowed));
    }

    #[test]
    fn same_site_binds_both_conn_id_and_site_slug() {
        let (tx, _rx) = tokio::sync::mpsc::channel(1);
        let session = AgentMcpSession {
            workspace_root: None,
            conn_id: "conn-a".into(),
            site_slug: "blog".into(),
            created_at: Instant::now(),
            core_mcp_url: None,
            ask_schema: true,
            full_access: false,
            approved_folders: Arc::new(Mutex::new(vec![])),
            approved_tools: Arc::new(Mutex::new(HashSet::new())),
            chat: tx,
        };
        let conn = |id: &str, slug: &str| {
            let mut c = crate::settings::Connection::local("http://127.0.0.1:47825".into());
            c.id = id.into();
            c.active_site = Some(slug.into());
            c
        };

        assert!(same_site_conn(None, &session, "studio_build_preview").is_err());
        assert!(same_site_conn(Some(conn("conn-b", "blog")), &session, "studio_build_preview").is_err());
        assert!(same_site_conn(Some(conn("conn-a", "shop")), &session, "studio_build_preview").is_err());
        let ok = same_site_conn(Some(conn("conn-a", "blog")), &session, "studio_build_preview").expect("matching conn and slug");
        assert_eq!(ok.id, "conn-a");
        assert_eq!(ok.active_site_slug(), "blog");
    }
}
