//! `/workspace-api/v1/…`: the site's code, in a folder on this computer.
//!
//! The same contract, limits and confinement as the managed workspace and the web build's
//! `scripts/workspace-middleware.ts`, so Studio's agent works the same everywhere:
//! - writes only to static-site files under `src/` and `public/` (config files stay as they are),
//!   with an extension allow-list, file and workspace size limits, and a scan that blocks Node
//!   system modules, shell execution and server-side rendering;
//! - every write is a snapshot in a history the app keeps (`snapshots.rs`), so Undo can return the
//!   code to any earlier turn;
//! - builds run Astro with the app's own Node in a scrubbed environment (no secrets from this
//!   computer), one at a time, and must produce a static site only.
//! What changes on the desktop is speed: nothing goes over the network to build or preview.

use super::snapshots::{chat_id, Owner, Snapshots};
use super::{error, json_response, webfetch};
use crate::settings::{Connection, ConnectionKind};
use crate::state::Shared;
use axum::body::Body;
use axum::http::{header, HeaderValue, Method, Request, StatusCode};
use axum::response::Response;
use regex::Regex;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

/// The last publish build, for `sync/pack-dist` alone.
pub(super) const PUBLISH_DIST: &str = ".preview-dist-publish";
const IGNORED_DIRS: &[&str] = &[".git", ".overtcms", ".agents", "node_modules", ".astro", "dist", ".preview-dist", ".next"];
pub(super) const MAX_FILE_BYTES: usize = 256 * 1024;
const MAX_WORKSPACE_FILES: usize = 300;
const MAX_WORKSPACE_BYTES: u64 = 10 * 1024 * 1024;
const MAX_OUTPUT_FILES: usize = 500;
const MAX_OUTPUT_BYTES: u64 = 25 * 1024 * 1024;
const BUILD_TIMEOUT: Duration = Duration::from_secs(90);
const MAX_SEARCH_HITS: usize = 80;
const MAX_READ_LINES: usize = 600;

const SRC_EXT: &[&str] = &["astro", "css", "scss", "ts", "tsx", "js", "jsx", "mjs", "json", "md", "mdx", "svg", "txt", "html"];
const DOC_EXT: &[&str] = &["md", "markdown"];
const PUBLIC_EXT: &[&str] = &[
    "svg", "png", "jpg", "jpeg", "webp", "avif", "gif", "ico", "woff2", "woff", "ttf", "otf", "mp4", "webm", "mp3", "ogg", "wav", "pdf", "txt",
    "xml", "json", "webmanifest", "css", "js",
];
pub const OUTPUT_EXT: &[&str] = &[
    "html", "css", "js", "mjs", "json", "xml", "txt", "md", "svg", "png", "jpg", "jpeg", "webp", "avif", "gif", "ico", "woff2", "woff", "ttf",
    "otf", "mp4", "webm", "mp3", "ogg", "wav", "pdf", "webmanifest", "map",
];
const SCANNED_EXT: &[&str] = &["astro", "ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts", "svelte", "vue", "mdx", "html"];

/// What may stand between two parts of a statement: spaces and comments.
const GAP: &str = r"(?:\s|/\*(?s:.*?)\*/|//[^\n]*\n)*";
const NODE_MODULES: &str = "child_process|fs|net|dgram|tls|dns|http|https|http2|os|vm|worker_threads|cluster|inspector|module|v8|process|perf_hooks|async_hooks|readline|repl|tty|zlib|crypto|diagnostics_channel";

fn forbidden_rules() -> &'static [(&'static str, Regex)] {
    static RULES: OnceLock<Vec<(&'static str, Regex)>> = OnceLock::new();
    RULES.get_or_init(|| {
        // Each way a module is named: `… from "x"`, `import "x"`, `import("x")`, `require("x")`.
        let named = format!(r"(?:\bfrom{GAP}|\bimport{GAP}(?:\({GAP})?|\brequire{GAP}\({GAP})");
        // `import(` as code, not the word before a parenthesis in a page's text.
        let call = format!(r"(?:\bimport(?:/\*(?s:.*?)\*/)*\(|(?:[=(,;:{{&|?!]|=>|\b(?:await|return|void|yield)\b){GAP}import{GAP}\(){GAP}");
        [
            ("node system module", format!(r#"(?i){named}["'`]\s*(?:(?:node:\s*)?(?:{NODE_MODULES})(?:/[\w/]+)?|node:(?:wasi|sea|test|sqlite)[\w/]*)\s*["'`]"#)),
            // Written so that what it loads cannot be read here: escapes, pieces put together, a variable.
            ("hidden import", format!(r#"{named}(?:"[^"\n]*\\[^"\n]*"|'[^'\n]*\\[^'\n]*')"#)),
            ("computed import", format!(r#"\bimport{GAP}\({GAP}(?:"[^"\n]*"{GAP}[^\s,)/]|'[^'\n]*'{GAP}[^\s,)/]|`[^`]*[$\\][^`]*`|`[^`]*`{GAP}[^\s,)/])"#)),
            ("computed import", format!(r#"{call}[^\s"'`/)]|\bimport\s*\([^()\n]*\)\s*\.\s*then\b"#)),
            ("dynamic require", r"\brequire\s*\(".into()),
            ("shell execution", r"\b(?:execSync|execFileSync|spawnSync|execFile|child_process)\b".into()),
            ("process internals", r"\bprocess\s*(?:\?\s*)?\.\s*(?:binding|dlopen|mainModule|kill|exit|chdir|abort|umask|setuid|setgid|_linkedBinding)\b".into()),
            ("process internals", r"\bgetBuiltinModule\b|\bprocess\s*(?:\?\s*\.\s*)?\[".into()),
            // Under another name, or taken apart: what is done with it then no longer says `process`.
            ("process internals", r"\b(?:const|let|var)\s+[\w$]+\s*(?::[^=;\n]+)?=\s*\(*\s*process\s*(?:[;,)!\n]|as\b|$)|[\w$\])]\s*=\s*\(*\s*process\s*(?:;|!|as\b)".into()),
            ("process internals", r"\{[^{}]*(?:\[|\.\.\.|\b(?:binding|dlopen|mainModule|kill|exit|chdir|abort|umask|setuid|setgid|_linkedBinding)\b)[^{}]*\}\s*=\s*\(*\s*process\b".into()),
            ("hidden name", r#"[\w$)\]]\[\s*(?:"[^"\n]*"|'[^'\n]*')\s*\+\s*["'`]"#.into()),
            ("global process escape", r#"\b(?:globalThis|global|window)\s*(?:\?\s*\.\s*)?\[\s*["'`]process["'`]\s*\]|\bglobalThis\s*(?:\?\s*)?\.\s*process\b"#.into()),
            ("non-node runtime", r"\b(?:Deno|Bun)\s*\.".into()),
            ("dynamic code eval", r#"\b(?:eval\s*\(|new\s+Function\s*\(|Function\s*\(\s*["'`]|constructor\s*\(\s*["'`])"#.into()),
            ("astro ssr prerender disable", r"(?i)\bexport\s+const\s+prerender\s*=\s*false\b".into()),
        ]
        .into_iter()
        .map(|(n, r): (_, String)| (n, Regex::new(&r).expect("rule")))
        .collect()
    })
}

/// Folders of the computer itself, which no site has at its root: `/logo.svg` and `/src/a.ts` are the site's.
const SYSTEM_DIRS: &str = "@fs|Users|Volumes|Applications|Library|System|private|etc|var|usr|opt|tmp|root|proc";

/// A file that code in `clean` loads from outside the site's folder, by its path.
fn loads_from_outside(clean: &str, content: &str) -> bool {
    static RE: OnceLock<[Regex; 4]> = OnceLock::new();
    let [named, glob, literal, system] = RE.get_or_init(|| {
        [
            format!(r#"(?:\bfrom{GAP}|\bimport{GAP}(?:\({GAP})?)["'`]([^"'`\n]+)["'`]"#),
            r"\bimport\s*\.\s*meta\s*\.\s*glob\w*\s*(?:<[^()]*>)?\s*\(([^)]*)\)".into(),
            r#"["'`]!?([./][^"'`\n]*)["'`]"#.into(),
            format!(r"^(?:file:|[A-Za-z]:[\\/]|/+(?:{SYSTEM_DIRS})/)"),
        ]
        .map(|r: String| Regex::new(&r).expect("rule"))
    });
    let outside = |path: &str| {
        let path = path.split('?').next().unwrap_or(path);
        if system.is_match(path) {
            return true;
        }
        let relative = path.starts_with('.');
        // How deep in the site it is; a package's own path may not climb at all.
        let mut depth = if relative { clean.matches('/').count() } else { 0 };
        for part in path.split('/') {
            match part {
                "" | "." => {}
                ".." if depth == 0 || !(relative || path.starts_with('/')) => return true,
                ".." => depth -= 1,
                _ => depth += 1,
            }
        }
        false
    };
    named.captures_iter(content).any(|c| outside(&c[1])) || glob.captures_iter(content).any(|c| literal.captures_iter(&c[1]).any(|l| outside(&l[1])))
}

fn ext_of(p: &str) -> String {
    Path::new(p).extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase()
}

pub(super) type Fail = (StatusCode, &'static str, String);

pub(super) fn fail(status: StatusCode, code: &'static str, msg: impl Into<String>) -> Fail {
    (status, code, msg.into())
}

/// The workspace folder of the active connection (and active site for multi-site local Core).
pub(super) fn root_of(st: &Shared) -> Result<(PathBuf, Connection), Fail> {
    let conn = st.active().ok_or_else(|| fail(StatusCode::NOT_FOUND, "workspace_unavailable", "Studio is not connected to a site yet."))?;
    let dir = conn
        .active_workspace_dir()
        .ok_or_else(|| fail(StatusCode::NOT_FOUND, "workspace_unavailable", "This site has no local code folder yet."))?;
    let root = crate::process_guard::canonicalize_clean(&dir).map_err(|_| fail(StatusCode::NOT_FOUND, "workspace_unavailable", format!("The site folder {dir} is not there any more.")))?;
    Ok((root, conn))
}

pub(super) fn safe_path(root: &Path, rel: &str) -> Result<(PathBuf, String), Fail> {
    let trimmed = rel.trim();
    if trimmed.is_empty() || trimmed.starts_with('/') || trimmed.starts_with('\\') || trimmed.contains('\0') {
        return Err(fail(StatusCode::BAD_REQUEST, "invalid_path", "File path must be a relative path inside the workspace."));
    }
    let mut segs: Vec<String> = vec![];
    for c in Path::new(&trimmed.replace('\\', "/")).components() {
        match c {
            Component::Normal(s) => segs.push(s.to_string_lossy().to_string()),
            Component::CurDir => {}
            Component::ParentDir => {
                if segs.pop().is_none() {
                    return Err(fail(StatusCode::FORBIDDEN, "invalid_path", "File path cannot escape workspace."));
                }
            }
            _ => return Err(fail(StatusCode::FORBIDDEN, "invalid_path", "File path cannot escape workspace.")),
        }
    }
    if segs.is_empty() {
        return Err(fail(StatusCode::FORBIDDEN, "invalid_path", "File path cannot escape workspace."));
    }
    let clean = segs.join("/");
    for s in &segs {
        if IGNORED_DIRS.iter().any(|d| d.eq_ignore_ascii_case(s)) || s.starts_with('.') {
            return Err(fail(StatusCode::FORBIDDEN, "invalid_path", format!("Path \"{clean}\" is managed or hidden and cannot be accessed.")));
        }
        if crate::process_guard::is_windows_reserved_name(s)
            || s.split('.').next().is_some_and(|stem| crate::process_guard::is_windows_reserved_name(stem.trim_end_matches(' ')))
            || crate::process_guard::has_invalid_ntfs_chars(s)
            || s.ends_with('.')
            || s.ends_with(' ')
        {
            return Err(fail(StatusCode::BAD_REQUEST, "invalid_path", format!("Path \"{clean}\" uses a reserved or unsupported file name.")));
        }
    }
    let full = root.join(&clean);
    // No step of the way may be a link (it could point outside the workspace).
    let mut cur = root.to_path_buf();
    for s in &segs {
        cur.push(s);
        if fs::symlink_metadata(&cur).map(|m| m.file_type().is_symlink()).unwrap_or(false) {
            return Err(fail(StatusCode::FORBIDDEN, "invalid_path", "Symlinks cannot be read or modified."));
        }
    }
    Ok((full, clean))
}

/// True for local planning/notes Markdown files (stored in `docs/`, `src/docs/`, or workspace root)
/// that preview in Studio's Canvas and stay strictly local — never flagged as unpublished site
/// design/layout code or pushed to OvertCMS Cloud.
pub(super) fn is_local_doc_path(clean: &str) -> bool {
    let ext = ext_of(clean);
    if !DOC_EXT.contains(&ext.as_str()) {
        return false;
    }
    clean.starts_with("docs/") || clean.starts_with("src/docs/") || !clean.contains('/')
}

pub(super) fn validate_writable(clean: &str) -> Option<String> {
    let ext = ext_of(clean);
    if clean.starts_with("docs/") {
        return (!DOC_EXT.contains(&ext.as_str())).then(|| format!("Extension \".{ext}\" is not permitted in docs/; only Markdown (.md) notes belong there."));
    }
    if clean.starts_with("src/") {
        return (!SRC_EXT.contains(&ext.as_str())).then(|| format!("Extension \".{ext}\" is not permitted in src/ for static sites."));
    }
    if clean.starts_with("public/") {
        return (!PUBLIC_EXT.contains(&ext.as_str())).then(|| format!("Extension \".{ext}\" is not permitted in public/ for static sites."));
    }
    Some(format!("File \"{clean}\" is locked; Studio can only modify static site files inside src/ and public/ (or local Markdown notes in docs/)."))
}

pub(super) fn validate_source(clean: &str, content: &str) -> Option<String> {
    broken_rule(clean, content).map(|name| format!("Blocked {name} in {clean}: Studio workspaces are confined to static websites only."))
}

fn broken_rule(clean: &str, content: &str) -> Option<&'static str> {
    let ext = ext_of(clean);
    // Vite runs what a page imports, whatever it is called.
    let known = |ext: &str| ext != "xml" && [SRC_EXT, PUBLIC_EXT, DOC_EXT].iter().any(|list| list.contains(&ext));
    let unknown = !known(&ext) && ext != "lock" && !clean.ends_with("-lock.yaml");
    // A feed or sitemap may quote code. Its XML declaration is no JavaScript or TypeScript, so it cannot
    // run; a tag or a comment can start a script (`<rss>0;` imported as `feed.xml?a.ts`).
    let start = content.trim_start_matches('\u{feff}').trim_start();
    let markup = ["xml", "rss", "atom", "xsl"].contains(&ext.as_str()) && start.starts_with("<?xml ");
    if !SCANNED_EXT.contains(&ext.as_str()) && (!unknown || markup) {
        return None;
    }
    forbidden_rules()
        .iter()
        .find(|(_, re)| re.is_match(content))
        .map(|(name, _)| *name)
        .or_else(|| loads_from_outside(clean, content).then_some("import from outside the site"))
}

/// Whether a file runs on this computer other than as the site's own page: when the site is shown or
/// built, when its packages are installed, or when Git or an AI agent works in the folder. A README, a
/// picture or a host's `_redirects` never does. So does the folder that holds such files, and the
/// site's own folder (`""`).
fn is_setup(clean: &str) -> bool {
    const CODE: &[&str] = &["js", "mjs", "cjs", "jsx", "ts", "mts", "cts", "tsx", "sh", "bash", "zsh", "command", "py", "rb", "pl"];
    const FILES: &[&str] = &[
        "package.json", ".npmrc", ".yarnrc", ".yarnrc.yml", "bunfig.toml", ".postcssrc", ".postcssrc.json", ".postcssrc.yml", ".postcssrc.yaml", ".mcp.json", "opencode.json", "opencode.jsonc",
        "makefile", "lefthook.yml", ".lintstagedrc", ".lintstagedrc.json",
    ];
    const FOLDERS: &[&str] = &["node_modules", ".git", ".husky", ".claude", ".codex", ".gemini", ".opencode", ".cursor", ".vscode"];
    // In an agent's folder these are Markdown, and may name commands to run.
    const RUN_BY_AGENTS: &[&str] = &["skills", "commands", "command", "agents", "agent"];
    // The disk does not tell cases apart.
    let clean = clean.to_ascii_lowercase();
    let parts: Vec<&str> = clean.split('/').collect();
    let ext = ext_of(&clean);
    if parts.iter().any(|p| FOLDERS.contains(p)) {
        let notes = DOC_EXT.contains(&ext.as_str()) && !parts.iter().any(|p| RUN_BY_AGENTS.contains(p));
        return !notes && clean != ".vscode/extensions.json";
    }
    if ["src/", "public/", "docs/"].iter().any(|own| clean.starts_with(own)) {
        return false;
    }
    clean.is_empty() || parts.last().is_some_and(|name| FILES.contains(name)) || (CODE.contains(&ext.as_str()) && !clean.ends_with(".d.ts"))
}

/// Why an agent's edit can do more on this computer than show a page: a file that decides what runs, or
/// code the rules refuse that was not in the file `before`. What a site already does is not the edit's doing.
pub(super) fn edit_refusal(clean: &str, before: &str, after: &str) -> Option<&'static str> {
    if is_setup(clean) {
        return Some("a file of the site's setup");
    }
    broken_rule(clean, after).filter(|_| broken_rule(clean, before).is_none())
}

pub struct FileEntry {
    pub path: String,
    pub bytes: u64,
}

pub fn walk_files(root: &Path, start: &Path) -> Vec<FileEntry> {
    let mut out = vec![];
    let mut stack = vec![start.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(rd) = fs::read_dir(&dir) else { continue };
        for ent in rd.flatten() {
            let name = ent.file_name().to_string_lossy().to_string();
            let Ok(ft) = ent.file_type() else { continue };
            if ft.is_symlink() || name.starts_with('.') {
                continue;
            }
            let full = ent.path();
            if ft.is_dir() {
                if !IGNORED_DIRS.contains(&name.as_str()) {
                    stack.push(full);
                }
            } else if ft.is_file() {
                let rel = full.strip_prefix(root).map(|p| p.to_string_lossy().replace('\\', "/")).unwrap_or_default();
                out.push(FileEntry { path: rel, bytes: ent.metadata().map(|m| m.len()).unwrap_or(0) });
            }
        }
    }
    out.sort_by(|a, b| a.path.cmp(&b.path));
    out
}

pub(super) fn check_quota(root: &Path, target: &str, incoming: u64) -> Option<String> {
    let files = walk_files(root, root);
    let exists = files.iter().any(|f| f.path == target);
    let total: u64 = files.iter().filter(|f| f.path != target).map(|f| f.bytes).sum();
    if files.len() + usize::from(!exists) > MAX_WORKSPACE_FILES {
        return Some(format!("Workspace exceeds maximum of {MAX_WORKSPACE_FILES} files."));
    }
    (total + incoming > MAX_WORKSPACE_BYTES).then(|| "Workspace exceeds 10 MiB total source limit.".to_string())
}

// -------------------------------------------------------------------------------------- routes

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct Edit {
    #[serde(default)]
    target: String,
    #[serde(default)]
    replacement: String,
    #[serde(default)]
    replace_all: bool,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct Body_ {
    path: Option<String>,
    content: Option<String>,
    target: Option<String>,
    replacement: Option<String>,
    #[serde(default)]
    replace_all: bool,
    edits: Option<Vec<Edit>>,
    query: Option<String>,
    dir: Option<String>,
    glob: Option<String>,
    context_lines: Option<usize>,
    commit: Option<String>,
    after_commit: Option<String>,
    /// Files of that turn to leave as they are (someone else changed them while it ran).
    #[serde(default)]
    keep: Vec<String>,
    #[serde(default)]
    force: bool,
    mode: Option<String>,
    url: Option<String>,
    core_url: Option<String>,
    delivery_url: Option<String>,
    site_slug: Option<String>,
    site_url: Option<String>,
}

fn query_map(req: &Request<Body>) -> HashMap<String, String> {
    req.uri()
        .query()
        .map(|q| url::form_urlencoded::parse(q.as_bytes()).into_owned().collect())
        .unwrap_or_default()
}

async fn read_body(req: Request<Body>, max: usize) -> Result<Body_, Fail> {
    let bytes = axum::body::to_bytes(req.into_body(), max).await.map_err(|_| fail(StatusCode::PAYLOAD_TOO_LARGE, "body_too_large", "Request body too large"))?;
    if bytes.iter().all(|b| b.is_ascii_whitespace()) {
        return Ok(Body_::default());
    }
    serde_json::from_slice(&bytes).map_err(|e| fail(StatusCode::BAD_REQUEST, "invalid_json", e.to_string()))
}

pub async fn handle(st: &Shared, path: String, req: Request<Body>) -> Response {
    match route(st, &path, req).await {
        Ok(r) => r,
        Err((status, code, msg)) => error(status, code, &msg),
    }
}

async fn route(st: &Shared, path: &str, req: Request<Body>) -> Result<Response, Fail> {
    let method = req.method().clone();
    if method == Method::POST && path == "/web-fetch" {
        let b = read_body(req, 64 * 1024).await?;
        let url = b.url.unwrap_or_default();
        if url.trim().is_empty() {
            return Err(fail(StatusCode::BAD_REQUEST, "invalid_url", "url is required"));
        }
        return match webfetch::fetch(&st.http, &url).await {
            Ok(v) => Ok(json_response(StatusCode::OK, v)),
            Err((status, msg)) => Err(fail(StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY), "web_fetch_error", msg)),
        };
    }

    let (root, conn) = root_of(st)?;
    // Reject workspace requests whose `X-OvertCMS-Site` header does not match the active site.
    if let Some(expected_site) = req
        .headers()
        .get("x-overtcms-site")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let active_site = conn.active_site_slug();
        if expected_site != active_site {
            return Err(fail(
                StatusCode::CONFLICT,
                "site_mismatch",
                format!("Active site is \"{active_site}\", not \"{expected_site}\". Switch back to \"{expected_site}\" before editing."),
            ));
        }
    }
    let chat = chat_id(req.headers().get("x-overtcms-chat").and_then(|v| v.to_str().ok()));
    let repo = Snapshots::of(st, &root).by(chat);
    repo.ensure();
    // Syncing with OvertCMS Cloud: the folder's fingerprints, raw files, Cloud's copy, pulling in.
    if let Some(rest) = path.strip_prefix("/sync/") {
        return super::sync::workspace(st, &root, &repo, &method, rest, req).await;
    }
    let q = query_map(&req);

    match (method.clone(), path) {
        (Method::GET, "/status") | (Method::POST, "/init") => Ok(json_response(StatusCode::OK, status(st, &root, &repo))),

        (Method::GET, "/files") => {
            let start = match q.get("dir").map(|d| d.trim()).filter(|d| !d.is_empty()) {
                Some(d) => safe_path(&root, d)?.0,
                None => root.clone(),
            };
            let pattern = q.get("pattern").filter(|p| !p.trim().is_empty()).and_then(|p| globset::Glob::new(p).ok()).map(|g| g.compile_matcher());
            let files: Vec<Value> = walk_files(&root, &start)
                .into_iter()
                .filter(|f| pattern.as_ref().is_none_or(|m| m.is_match(&f.path) || m.is_match(Path::new(&f.path).file_name().unwrap_or_default())))
                .map(|f| json!({ "path": f.path, "bytes": f.bytes }))
                .collect();
            Ok(json_response(StatusCode::OK, json!({ "files": files })))
        }

        (Method::GET, "/file") => {
            let (full, clean) = safe_path(&root, q.get("path").map(String::as_str).unwrap_or(""))?;
            if !full.is_file() {
                return Err(fail(StatusCode::NOT_FOUND, "file_not_found", format!("File \"{clean}\" does not exist.")));
            }
            let raw = fs::read(&full).map_err(|e| fail(StatusCode::INTERNAL_SERVER_ERROR, "workspace_error", e.to_string()))?;
            let text = String::from_utf8_lossy(&raw);
            let lines = split_lines_crlf(&text);
            let total = lines.len();
            let want_raw = q.get("raw").is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"));
            if want_raw {
                if raw.len() > 1024 * 1024 {
                    return Err(fail(StatusCode::PAYLOAD_TOO_LARGE, "file_too_large", format!("File \"{clean}\" is too large to preview (over 1 MB).")));
                }
                return Ok(json_response(StatusCode::OK, json!({ "path": clean, "content": text.into_owned(), "startLine": 1, "endLine": total, "totalLines": total })));
            }
            let start = q.get("startLine").and_then(|v| v.parse::<usize>().ok()).filter(|v| *v >= 1).unwrap_or(1);
            let req_end = q.get("endLine").and_then(|v| v.parse::<usize>().ok()).filter(|v| *v >= 1).unwrap_or(total);
            let end = total.min(start.max(req_end.min(start + MAX_READ_LINES - 1)));
            let numbered: Vec<String> = lines.iter().enumerate().skip(start - 1).take(end.saturating_sub(start - 1)).map(|(i, l)| format!("{}: {}", i + 1, l)).collect();
            Ok(json_response(StatusCode::OK, json!({ "path": clean, "content": numbered.join("\n"), "startLine": start, "endLine": end, "totalLines": total })))
        }

        (Method::PUT, "/file") => {
            let b = read_body(req, 512 * 1024).await?;
            let (full, clean) = safe_path(&root, b.path.as_deref().unwrap_or(""))?;
            if let Some(e) = validate_writable(&clean) {
                return Err(fail(StatusCode::FORBIDDEN, "immutable_or_forbidden", e));
            }
            let content = b.content.unwrap_or_default();
            // Snapshot pending user edits BEFORE writing so Undo only reverts this AI write.
            let step = [clean.clone()];
            let (_, before, head) = repo.change(&step, Owner::Agent, "studio: before write", &format!("studio: write {clean}"), || write_checked(&root, &full, &clean, &content))?;
            Ok(json_response(StatusCode::OK, json!({ "path": clean, "bytes": content.len(), "commit": head, "prevCommit": before })))
        }

        (Method::PATCH, "/file") => {
            let b = read_body(req, 512 * 1024).await?;
            let (full, clean) = safe_path(&root, b.path.as_deref().unwrap_or(""))?;
            if let Some(e) = validate_writable(&clean) {
                return Err(fail(StatusCode::FORBIDDEN, "immutable_or_forbidden", e));
            }
            if !full.is_file() {
                return Err(fail(StatusCode::NOT_FOUND, "file_not_found", format!("File \"{clean}\" does not exist.")));
            }
            let edits: Vec<Edit> = match b.edits {
                Some(e) if !e.is_empty() => e,
                _ => vec![Edit { target: b.target.unwrap_or_default(), replacement: b.replacement.unwrap_or_default(), replace_all: b.replace_all }],
            };
            let src = fs::read_to_string(&full).map_err(|e| fail(StatusCode::INTERNAL_SERVER_ERROR, "workspace_error", e.to_string()))?;
            let (src, replacements) = apply_patch_edits(src, &edits, &clean)?;
            let step = [clean.clone()];
            let (_, before, head) = repo.change(&step, Owner::Agent, "studio: before edit", &format!("studio: edit {clean}"), || write_checked(&root, &full, &clean, &src))?;
            Ok(json_response(StatusCode::OK, json!({ "path": clean, "bytes": src.len(), "replacements": replacements, "commit": head, "prevCommit": before })))
        }

        (Method::DELETE, "/file") => {
            let (full, clean) = safe_path(&root, q.get("path").map(String::as_str).unwrap_or(""))?;
            if let Some(e) = validate_writable(&clean) {
                return Err(fail(StatusCode::FORBIDDEN, "immutable_or_forbidden", e));
            }
            if !full.is_file() {
                return Err(fail(StatusCode::NOT_FOUND, "file_not_found", format!("File \"{clean}\" does not exist.")));
            }
            let step = [clean.clone()];
            let (_, before, head) = repo.change(&step, Owner::Agent, "studio: before delete", &format!("studio: delete {clean}"), || {
                crate::process_guard::remove_file_retry(&full).map_err(|e| fail(StatusCode::INTERNAL_SERVER_ERROR, "workspace_error", e.to_string()))
            })?;
            Ok(json_response(StatusCode::OK, json!({ "path": clean, "commit": head, "prevCommit": before })))
        }

        (Method::POST, "/search") => {
            let b = read_body(req, 64 * 1024).await?;
            let query = b.query.unwrap_or_default();
            let query = query.trim();
            if query.is_empty() {
                return Err(fail(StatusCode::BAD_REQUEST, "invalid_query", "query is required"));
            }
            let start = match b.dir.as_deref().map(str::trim).filter(|d| !d.is_empty()) {
                Some(d) => safe_path(&root, d)?.0,
                None => root.clone(),
            };
            let glob = b.glob.filter(|g| !g.trim().is_empty()).and_then(|g| globset::Glob::new(&g).ok()).map(|g| g.compile_matcher());
            let re = Regex::new(&format!("(?i){query}")).ok();
            let low = query.to_lowercase();
            let ctx = b.context_lines.unwrap_or(0).min(5);
            let mut hits = vec![];
            'files: for f in walk_files(&root, &start) {
                if f.bytes as usize > MAX_FILE_BYTES {
                    continue;
                }
                if let Some(g) = &glob {
                    if !(g.is_match(&f.path) || g.is_match(Path::new(&f.path).file_name().unwrap_or_default())) {
                        continue;
                    }
                }
                let Ok(buf) = fs::read(root.join(&f.path)) else { continue };
                if buf.contains(&0) {
                    continue;
                }
                let text = String::from_utf8_lossy(&buf);
                let lines = split_lines_crlf(&text);
                for (i, line) in lines.iter().enumerate() {
                    let found = match &re {
                        Some(r) => r.is_match(line),
                        None => line.to_lowercase().contains(&low),
                    };
                    if !found {
                        continue;
                    }
                    let s = line.trim();
                    let snippet = if s.chars().count() > 180 { format!("{}…", s.chars().take(180).collect::<String>()) } else { s.to_string() };
                    let mut hit = json!({ "path": f.path, "line": i + 1, "snippet": snippet });
                    if ctx > 0 {
                        let from = i.saturating_sub(ctx);
                        let to = (i + ctx + 1).min(lines.len());
                        hit["context"] = json!((from..to).map(|j| format!("{}: {}", j + 1, lines[j])).collect::<Vec<_>>().join("\n"));
                    }
                    hits.push(hit);
                    if hits.len() >= MAX_SEARCH_HITS {
                        break 'files;
                    }
                }
            }
            Ok(json_response(StatusCode::OK, json!({ "hits": hits })))
        }

        (Method::GET, "/diff") => {
            let from = q.get("from").map(String::as_str).unwrap_or("").trim();
            let to = q.get("to").map(String::as_str).unwrap_or("").trim();
            let valid_sha = |s: &str| (7..=40).contains(&s.len()) && s.chars().all(|c| c.is_ascii_hexdigit());
            if !valid_sha(from) || !valid_sha(to) {
                return Err(fail(StatusCode::BAD_REQUEST, "invalid_commit", "valid from and to commit SHAs are required"));
            }
            if !repo.commit_exists(from) || !repo.commit_exists(to) {
                return Err(fail(StatusCode::NOT_FOUND, "commit_not_found", "Requested snapshot commit was not found."));
            }
            if let Some(raw_path) = q.get("path").map(|s| s.trim()).filter(|s| !s.is_empty()) {
                let (_, clean) = safe_path(&root, raw_path)?;
                let out = repo
                    .file_diff(from, to, &clean)
                    .map_err(|e| fail(StatusCode::INTERNAL_SERVER_ERROR, "diff_failed", e))?;
                return Ok(json_response(StatusCode::OK, out));
            }
            let out = repo
                .diff_summary(from, to)
                .map_err(|e| fail(StatusCode::INTERNAL_SERVER_ERROR, "diff_failed", e))?;
            Ok(json_response(StatusCode::OK, out))
        }

        (Method::POST, "/revert") => {
            let b = read_body(req, 256 * 1024).await?;
            let sha = b.commit.unwrap_or_default();
            let sha = sha.trim();
            if !(7..=40).contains(&sha.len()) || !sha.chars().all(|c| c.is_ascii_hexdigit()) {
                return Err(fail(StatusCode::BAD_REQUEST, "invalid_commit", "valid commit SHA required"));
            }
            let after_clean = b.after_commit.as_deref().map(str::trim).filter(|s| !s.is_empty());
            if let Some(after) = after_clean {
                if !(7..=40).contains(&after.len()) || !after.chars().all(|c| c.is_ascii_hexdigit()) {
                    return Err(fail(StatusCode::BAD_REQUEST, "invalid_commit", "valid afterCommit SHA required"));
                }
            }
            repo.revert_turn(sha, after_clean, b.force, &b.keep)?;
            Ok(json_response(StatusCode::OK, status(st, &root, &repo)))
        }

        (Method::GET, "/export") => {
            let slug = slug_of(&root);
            let zip = export_zip(&root, &slug).map_err(|e| fail(StatusCode::INTERNAL_SERVER_ERROR, "export_failed", e))?;
            let mut res = Response::new(Body::from(zip));
            let h = res.headers_mut();
            h.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/zip"));
            if let Ok(v) = HeaderValue::from_str(&format!("attachment; filename=\"{slug}-site.zip\"")) {
                h.insert(header::CONTENT_DISPOSITION, v);
            }
            h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            Ok(res)
        }

        (Method::POST, "/install") => {
            let _one_at_a_time = st.build_lock.lock().await;
            match install_packages(&st.config_dir, &root).await {
                Ok(output) => Ok(json_response(
                    StatusCode::OK,
                    json!({ "ok": true, "installed": astro_entry(&root).is_some(), "output": output }),
                )),
                Err(msg) => Ok(json_response(
                    StatusCode::OK,
                    json!({ "ok": false, "installed": astro_entry(&root).is_some(), "error": msg }),
                )),
            }
        }

        (Method::POST, "/build") => {
            let b = read_body(req, 4096).await?;
            let mode = if b.mode.as_deref() == Some("publish") { "publish" } else { "preview" };
            let overrides = BuildOverrides {
                core_url: b.core_url,
                delivery_url: b.delivery_url,
                site_slug: b.site_slug,
                site_url: b.site_url,
            };
            Ok(json_response(StatusCode::OK, build(st, &root, &conn, mode, overrides).await))
        }

        _ => Err(fail(StatusCode::NOT_FOUND, "not_found", "Unknown workspace route")),
    }
}

fn split_lines_crlf(text: &str) -> Vec<&str> {
    text.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect()
}

fn crlf_offset_map(src: &str) -> (String, Vec<usize>) {
    let mut lf = String::with_capacity(src.len());
    let mut map = Vec::with_capacity(src.len() + 1);
    let bytes = src.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\r' && i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
            map.push(i);
            lf.push('\n');
            i += 2;
        } else {
            let ch = src[i..].chars().next().unwrap();
            let ch_len = ch.len_utf8();
            for j in 0..ch_len {
                map.push(i + j);
            }
            lf.push(ch);
            i += ch_len;
        }
    }
    map.push(bytes.len());
    (lf, map)
}

fn apply_patch_edits(mut src: String, edits: &[Edit], clean: &str) -> Result<(String, usize), Fail> {
    let mut replacements = 0usize;
    for e in edits {
        if e.target.is_empty() {
            return Err(fail(StatusCode::BAD_REQUEST, "invalid_target", "target is required"));
        }
        let count = src.matches(e.target.as_str()).count();
        if count > 0 {
            if count > 1 && !e.replace_all {
                return Err(fail(
                    StatusCode::BAD_REQUEST,
                    "target_ambiguous",
                    format!("Target matched {count} places in {clean}; include more surrounding context or pass replaceAll: true."),
                ));
            }
            if e.replace_all {
                src = src.replace(e.target.as_str(), &e.replacement);
                replacements += count;
            } else {
                src = src.replacen(e.target.as_str(), &e.replacement, 1);
                replacements += 1;
            }
            continue;
        }

        if src.contains("\r\n") && !e.target.contains("\r\n") {
            let (lf, map) = crlf_offset_map(&src);
            let matches: Vec<(usize, &str)> = lf.match_indices(e.target.as_str()).collect();
            if matches.is_empty() {
                return Err(fail(StatusCode::BAD_REQUEST, "target_not_found", format!("Target text not found in {clean}.")));
            }
            if matches.len() > 1 && !e.replace_all {
                return Err(fail(
                    StatusCode::BAD_REQUEST,
                    "target_ambiguous",
                    format!("Target matched {} places in {clean}; include more surrounding context or pass replaceAll: true.", matches.len()),
                ));
            }
            let replacement_crlf = e.replacement.replace("\r\n", "\n").replace('\n', "\r\n");
            let mut out = String::with_capacity(src.len() + replacement_crlf.len() * matches.len());
            let mut cursor = 0usize;
            for (lf_start, _) in &matches {
                let lf_end = lf_start + e.target.len();
                let src_start = map[*lf_start];
                let src_end = map[lf_end];
                out.push_str(&src[cursor..src_start]);
                out.push_str(&replacement_crlf);
                cursor = src_end;
                replacements += 1;
                if !e.replace_all {
                    break;
                }
            }
            out.push_str(&src[cursor..]);
            src = out;
            continue;
        }

        return Err(fail(StatusCode::BAD_REQUEST, "target_not_found", format!("Target text not found in {clean}.")));
    }
    Ok((src, replacements))
}

fn write_checked(root: &Path, full: &Path, clean: &str, content: &str) -> Result<(), Fail> {
    if content.len() > MAX_FILE_BYTES {
        return Err(fail(StatusCode::PAYLOAD_TOO_LARGE, "file_too_large", "File exceeds 256 KiB limit."));
    }
    if let Some(e) = validate_source(clean, content) {
        return Err(fail(StatusCode::FORBIDDEN, "unsafe_code_blocked", e));
    }
    if let Some(e) = check_quota(root, clean, content.len() as u64) {
        return Err(fail(StatusCode::PAYLOAD_TOO_LARGE, "quota_exceeded", e));
    }
    if let Some(dir) = full.parent() {
        fs::create_dir_all(dir).map_err(|e| fail(StatusCode::INTERNAL_SERVER_ERROR, "workspace_error", e.to_string()))?;
    }
    fs::write(full, content).map_err(|e| fail(StatusCode::INTERNAL_SERVER_ERROR, "workspace_error", e.to_string()))
}

fn status(st: &Shared, root: &Path, repo: &Snapshots) -> Value {
    let initialized = root.join("package.json").is_file();
    json!({
        "initialized": initialized,
        "hasPreview": root.join(".preview-dist").join("index.html").is_file(),
        "previewUrl": st.preview_url(),
        "headCommit": repo.head(),
        "fileCount": if initialized { walk_files(root, root).len() } else { 0 },
    })
}

pub fn slug_of(root: &Path) -> String {
    let s: String = root.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default().chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-').collect();
    if s.is_empty() {
        "site".into()
    } else {
        s
    }
}

pub fn export_zip(root: &Path, folder: &str) -> Result<Vec<u8>, String> {
    let mut buf = std::io::Cursor::new(Vec::new());
    {
        let mut zw = zip::ZipWriter::new(&mut buf);
        let opts = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
        for f in walk_files(root, root) {
            let data = fs::read(root.join(&f.path)).map_err(|e| e.to_string())?;
            zw.start_file(format!("{folder}/{}", f.path), opts).map_err(|e| e.to_string())?;
            zw.write_all(&data).map_err(|e| e.to_string())?;
        }
        zw.finish().map_err(|e| e.to_string())?;
    }
    Ok(buf.into_inner())
}

// -------------------------------------------------------------------------------------- build

pub(super) const PATH_SEP: char = if cfg!(windows) { ';' } else { ':' };

pub(super) fn system_path_fallback() -> String {
    #[cfg(windows)]
    {
        let root = std::env::var("SYSTEMROOT").unwrap_or_else(|_| r"C:\Windows".into());
        format!(r"{root}\System32;{root}")
    }
    #[cfg(not(windows))]
    {
        "/usr/bin:/bin".into()
    }
}

/// The app's own Node: bundled in `Contents/Resources/bin/` (outside `Contents/MacOS/` so macOS
/// never gives spawned Node processes a bouncing Dock icon), else on this computer.
pub fn node_binary() -> Option<PathBuf> {
    if let Some(exe) = std::env::current_exe().ok() {
        if let Some(dir) = exe.parent() {
            let mut dirs: Vec<PathBuf> = vec![];
            if let Some(contents) = dir.parent() {
                dirs.push(contents.join("Resources").join("bin"));
            }
            dirs.push(dir.join("bin"));
            dirs.push(dir.join("resources").join("bin"));
            dirs.push(dir.to_path_buf());
            #[cfg(debug_assertions)]
            dirs.push(Path::new(env!("CARGO_MANIFEST_DIR")).join("resources").join("bin"));
            for d in dirs {
                for name in ["node", "node.exe"] {
                    let p = d.join(name);
                    if p.is_file() {
                        return Some(p);
                    }
                }
            }
        }
    }
    #[cfg(windows)]
    {
        for key in ["ProgramFiles", "ProgramFiles(x86)"] {
            if let Some(base) = std::env::var_os(key) {
                let p = PathBuf::from(base).join("nodejs").join("node.exe");
                if p.is_file() {
                    return Some(p);
                }
            }
        }
    }
    #[cfg(not(windows))]
    for d in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"] {
        let p = Path::new(d).join("node");
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

/// Astro's command-line entry, as its package declares it (`bin`), run with the app's own Node.
fn astro_entry(root: &Path) -> Option<PathBuf> {
    let pkg_dir = root.join("node_modules").join("astro");
    let pkg: Value = serde_json::from_str(&fs::read_to_string(pkg_dir.join("package.json")).ok()?).ok()?;
    let bin = match pkg.get("bin")? {
        Value::String(s) => s.clone(),
        Value::Object(m) => m.get("astro")?.as_str()?.to_string(),
        _ => return None,
    };
    let entry = pkg_dir.join(bin);
    entry.is_file().then_some(entry)
}

/// Finds npm as `(program, prefix_args)`: prefers Studio's own bundled `node` + `../npm/bin/npm-cli.js`
/// so sites install and build on a clean Mac without Node.js or npm installed, falling back to a
/// sibling `npm` or PATH `npm`.
pub(super) fn npm_command() -> Option<(PathBuf, Vec<String>)> {
    if let Some(node) = node_binary() {
        if let Some(bin_dir) = node.parent() {
            if let Some(res_dir) = bin_dir.parent() {
                let cli_js = res_dir.join("npm").join("bin").join("npm-cli.js");
                if cli_js.is_file() {
                    return Some((node, vec![cli_js.to_string_lossy().to_string()]));
                }
            }
            for name in ["npm", "npm.cmd"] {
                let p = bin_dir.join(name);
                if p.is_file() {
                    return Some((p, vec![]));
                }
            }
        }
    }
    super::agents::find_bin(&["npm"]).map(|p| (p, vec![]))
}

const INSTALL_TIMEOUT: Duration = Duration::from_secs(180);
const INSTALL_MARKER: &str = ".studio-npm-installing";

/// True when `node_modules` is missing Astro or was left half-installed by an interrupted run.
pub(super) fn needs_install(root: &Path) -> bool {
    let nm = root.join("node_modules");
    !nm.join("astro").join("dist").join("index.js").is_file() || nm.join(INSTALL_MARKER).exists()
}

#[cfg(any(windows, test))]
const WINDOWS_FORWARDED_ENV_VARS: &[&str] = &[
    "SYSTEMROOT",
    "SYSTEMDRIVE",
    "WINDIR",
    "COMSPEC",
    "PATHEXT",
    "PROGRAMDATA",
    "OS",
    "NUMBER_OF_PROCESSORS",
];

/// A command that runs a site's own code (its packages' scripts, its build, its dev server): in the
/// site's folder, with nothing of this computer's or Studio's environment but what is set here.
pub(super) fn site_command(program: &Path, root: &Path, path: &str, home: &Path, site_env: &[(String, String)]) -> tokio::process::Command {
    let mut cmd = tokio::process::Command::new(program);
    crate::process_guard::hide_console_window(&mut cmd);
    cmd.current_dir(root).env_clear().envs(site_env.iter().map(|(k, v)| (k, v))).env("PATH", path).env("HOME", home);
    #[cfg(windows)]
    {
        for key in WINDOWS_FORWARDED_ENV_VARS {
            if let Some(val) = std::env::var_os(key) {
                cmd.env(key, val);
            }
        }
        cmd.env("USERPROFILE", home)
            .env("APPDATA", home)
            .env("LOCALAPPDATA", home)
            .env("TEMP", home)
            .env("TMP", home);
    }
    cmd
}

/// The installs and builds running now, by process group.
static SITE_COMMANDS: Mutex<Vec<u32>> = Mutex::new(Vec::new());

/// Stops every install and build at once, for the app quitting: none may go on without it, or be in
/// the way of the next launch.
pub(super) fn stop_site_commands() {
    let pids = SITE_COMMANDS.lock().map(|mut p| std::mem::take(&mut *p)).unwrap_or_default();
    for pid in pids {
        crate::process_guard::terminate_process_group(pid, 1500);
    }
}

/// A running command's whole process group: stopped when this is dropped, also when the task waiting
/// for it is, and by the next launch if Studio crashes.
struct GroupGuard {
    pid: u32,
    config_dir: PathBuf,
}

impl GroupGuard {
    fn new(config_dir: &Path, pid: u32, kind: &str) -> Self {
        crate::process_guard::register_child(config_dir, pid, kind);
        if let Ok(mut p) = SITE_COMMANDS.lock() {
            p.push(pid);
        }
        Self { pid, config_dir: config_dir.to_path_buf() }
    }
}

impl Drop for GroupGuard {
    fn drop(&mut self) {
        let mine = SITE_COMMANDS.lock().is_ok_and(|mut p| {
            let before = p.len();
            p.retain(|x| *x != self.pid);
            p.len() != before
        });
        #[cfg(unix)]
        if mine {
            // Nothing it started outlives it.
            unsafe { libc::kill(-(self.pid as i32), libc::SIGKILL) };
        }
        #[cfg(target_os = "windows")]
        if mine {
            crate::process_guard::terminate_process_group(self.pid, 0);
        }
        #[cfg(all(not(unix), not(target_os = "windows")))]
        let _ = mine;
        crate::process_guard::unregister_child(&self.config_dir, self.pid);
    }
}

/// Runs a command in a process group of its own, stopped as a whole if `timeout` passes or the
/// caller stops waiting.
async fn run_site_command(config_dir: &Path, kind: &str, mut cmd: tokio::process::Command, timeout: Duration) -> Result<std::process::Output, String> {
    cmd.stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    #[cfg(unix)]
    cmd.process_group(0);
    let child = cmd.spawn().map_err(|e| e.to_string())?;
    let _group = child.id().map(|pid| GroupGuard::new(config_dir, pid, kind));
    match tokio::time::timeout(timeout, child.wait_with_output()).await {
        Ok(res) => res.map_err(|e| e.to_string()),
        Err(_) => Err(format!("timed out after {} seconds", timeout.as_secs())),
    }
}

/// Installs npm packages for a site folder when `node_modules` is missing or interrupted.
pub(super) async fn install_packages(config_dir: &Path, root: &Path) -> Result<String, String> {
    if !root.join("package.json").is_file() {
        return Err("This folder has no package.json.".into());
    }
    let Some((npm_prog, npm_prefix_args)) = npm_command() else {
        return Err("Studio could not find its bundled npm runtime. Reinstall OvertCMS Studio or install Node.js.".into());
    };
    let nm = root.join("node_modules");
    let marker = nm.join(INSTALL_MARKER);
    // If an earlier install was interrupted mid-extract, wipe the partial node_modules first so npm
    // cannot skip half-unpacked packages (e.g. missing dist/esm/index.js).
    if marker.exists() {
        let _ = crate::process_guard::remove_dir_all_retry(&nm);
    }
    let _ = fs::create_dir_all(&nm);
    let _ = fs::write(&marker, b"1");

    let tmp_home = std::env::temp_dir().join("overtcms-studio-npm");
    let npm_cache = tmp_home.join(".npm-cache");
    let _ = fs::create_dir_all(&npm_cache);
    let mut path_parts: Vec<String> = vec![];
    if let Some(node_dir) = node_binary().and_then(|n| n.parent().map(|p| p.to_string_lossy().to_string())) {
        path_parts.push(node_dir);
    }
    if let Some(npm_dir) = npm_prog.parent().map(|p| p.to_string_lossy().to_string()) {
        if !path_parts.contains(&npm_dir) {
            path_parts.push(npm_dir);
        }
    }
    path_parts.push(super::agents::search_path().to_string());
    let path_sep = PATH_SEP.to_string();
    let mut cmd = site_command(&npm_prog, root, &path_parts.join(&path_sep), &tmp_home, &[]);
    cmd.args(&npm_prefix_args)
        .args(["install", "--no-audit", "--no-fund", "--prefer-offline"])
        .env("npm_config_cache", &npm_cache)
        .env("NO_COLOR", "1")
        .env("CI", "1");
    let output = match run_site_command(config_dir, "npm-install", cmd, INSTALL_TIMEOUT).await {
        Ok(o) => o,
        Err(msg) => return Err(format!("npm install {msg}.")),
    };
    let combined = strip_ansi(&format!("{}\n{}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr)));
    let tail: String = {
        let chars: Vec<char> = combined.trim().chars().collect();
        chars[chars.len().saturating_sub(4000)..].iter().collect()
    };
    if !output.status.success() {
        return Err(if tail.is_empty() { "npm install failed.".into() } else { format!("npm install failed:\n{tail}") });
    }
    let _ = crate::process_guard::remove_file_retry(&marker);
    Ok(tail)
}

#[derive(Default)]
struct BuildOverrides {
    core_url: Option<String>,
    delivery_url: Option<String>,
    site_slug: Option<String>,
    /// Where the site will be live: what canonical links and the sitemap fall back to.
    site_url: Option<String>,
}

pub(super) async fn build_for_agent(st: &Shared, root: &Path, conn: &Connection) -> Value {
    build(st, root, conn, "preview", BuildOverrides::default()).await
}

async fn build(st: &Shared, root: &Path, conn: &Connection, mode: &str, overrides: BuildOverrides) -> Value {
    let _one_at_a_time = st.build_lock.lock().await;
    let started = Instant::now();
    let preview_url = st.preview_url();
    let done = |ok: bool, output: String, err: Option<String>, stats: Option<(usize, u64)>| {
        let mut v = json!({ "ok": ok, "mode": mode, "previewUrl": preview_url, "durationMs": started.elapsed().as_millis() as u64, "output": output });
        if let Some((pages, js_bytes)) = stats {
            v["pageCount"] = json!(pages);
            v["jsBytes"] = json!(js_bytes);
        }
        if let Some(e) = err {
            v["error"] = json!(e);
        }
        v
    };

    let Some(node) = node_binary() else {
        return done(false, String::new(), Some("Studio could not find its Node runtime.".into()), None);
    };
    let astro = match (!needs_install(root)).then(|| astro_entry(root)).flatten() {
        Some(a) => a,
        None => {
            if let Err(msg) = install_packages(&st.config_dir, root).await {
                return done(false, msg.clone(), Some(msg), None);
            }
            match astro_entry(root) {
                Some(a) => a,
                None => {
                    let msg = "Astro is not installed in this folder after npm install.".to_string();
                    return done(false, msg.clone(), Some(msg), None);
                }
            }
        }
    };

    let out_dir = root.join(".preview-dist-next");
    let _ = crate::process_guard::remove_dir_all_retry(&out_dir);
    let tmp_home = std::env::temp_dir().join("overtcms-studio-build");
    let _ = fs::create_dir_all(&tmp_home);
    let node_dir = node.parent().map(|p| p.to_string_lossy().to_string()).unwrap_or_default();
    let core_url = overrides
        .core_url
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| match conn.kind {
            ConnectionKind::Core => conn.core_url.clone().unwrap_or_default(),
            ConnectionKind::Cloud => String::new(),
        });

    let local_site_slug = conn.active_site_slug();
    let site_slug = overrides
        .site_slug
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| local_site_slug.clone());
    let delivery_url = overrides
        .delivery_url
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            if conn.kind == ConnectionKind::Core && !core_url.is_empty() {
                if mode != "publish" && conn.builtin {
                    Some(format!("{}/__site-draft/{}/{}/delivery/v1", st.origin(), st.draft_secret, site_slug))
                } else {
                    Some(format!("{}/__site-delivery/{}/delivery/v1", st.origin(), site_slug))
                }
            } else {
                None
            }
        });

    // Scrubbed: nothing from this computer's environment reaches the site's build.
    // Always load encrypted site env vars from the LOCAL site slug (`conn.active_site_slug()`),
    // never the Cloud delivery override slug.
    let user_env = match super::site_env::load_for_process(&st.config_dir, &conn.id, &local_site_slug) {
        Ok(v) => v,
        Err(e) => {
            let _ = crate::process_guard::remove_dir_all_retry(&out_dir);
            return done(false, e.clone(), Some(format!("Could not read this site's environment variables: {e}")), None);
        }
    };
    let build_path = format!("{node_dir}{PATH_SEP}{}", system_path_fallback());
    let mut cmd = site_command(&node, root, &build_path, &tmp_home, &user_env);
    cmd.arg(&astro)
        .args(["build", "--outDir"])
        .arg(&out_dir)
        .env("NODE_ENV", "production")
        .env("ASTRO_TELEMETRY_DISABLED", "1")
        .env("OVERTCMS_BUILD_MODE", mode)
        .env("OVERTCMS_URL", &core_url)
        .env("OVERTCMS_SITE", &site_slug);
    if let Some(delivery) = delivery_url {
        cmd.env("OVERTCMS_DELIVERY_URL", delivery);
    }
    // As Cloud's own builds do, so a site published from here has the same canonical address.
    if let Some(site_url) = overrides.site_url.as_deref().and_then(public_origin) {
        cmd.env("SITE_URL", site_url);
    }
    let output = match run_site_command(&st.config_dir, "build", cmd, BUILD_TIMEOUT).await {
        Ok(o) => o,
        Err(msg) => {
            let _ = crate::process_guard::remove_dir_all_retry(&out_dir);
            return done(false, String::new(), Some(format!("The build {msg}.")), None);
        }
    };
    let combined = format!("{}\n{}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr));
    let combined = super::site_env::scrub_known_secrets(&strip_ansi(combined.trim()), &user_env);
    let tail: String = {
        let chars: Vec<char> = combined.chars().collect();
        chars[chars.len().saturating_sub(8000)..].iter().collect()
    };
    if !output.status.success() || !out_dir.join("index.html").is_file() {
        let _ = crate::process_guard::remove_dir_all_retry(&out_dir);
        return done(false, tail, Some("Build failed".into()), None);
    }
    if let Some(e) = verify_static_output(&out_dir) {
        let _ = crate::process_guard::remove_dir_all_retry(&out_dir);
        return done(false, e.clone(), Some(e), None);
    }
    if mode == "publish" {
        let mut extra_origins: Vec<String> = Vec::new();
        for raw in [Some(st.origin()), conn.core_url.clone()].into_iter().flatten() {
            if let Ok(u) = url::Url::parse(&raw) {
                if let (Some(host), Some(port)) = (u.host_str(), u.port()) {
                    let is_loop = matches!(host, "127.0.0.1" | "localhost" | "[::1]" | "::1");
                    if is_loop {
                        for h in ["127.0.0.1", "localhost", "[::1]"] {
                            let hp = format!("{h}:{port}");
                            if !extra_origins.contains(&hp) {
                                extra_origins.push(hp);
                            }
                        }
                    } else {
                        let hp = format!("{host}:{port}");
                        if !extra_origins.contains(&hp) {
                            extra_origins.push(hp);
                        }
                    }
                }
            }
        }
        if let Some(e) = verify_no_loopback_urls(&out_dir, &extra_origins) {
            let _ = crate::process_guard::remove_dir_all_retry(&out_dir);
            return done(false, e.clone(), Some(e), None);
        }
    }
    let stats = collect_build_stats(&out_dir);
    // A publish build has its own folder: a preview build (which holds drafts) that finishes before
    // it is packed can never take its place.
    let final_dir = root.join(if mode == "publish" { PUBLISH_DIST } else { ".preview-dist" });
    let old = root.join(format!(".preview-dist-old-{}", started.elapsed().as_nanos()));
    if final_dir.exists() && crate::process_guard::rename_retry(&final_dir, &old).is_err() {
        let _ = crate::process_guard::remove_dir_all_retry(&final_dir);
    }
    if let Err(e) = crate::process_guard::rename_retry(&out_dir, &final_dir) {
        return done(false, tail, Some(format!("Could not swap in the new build: {e}")), None);
    }
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(5)).await;
        let _ = crate::process_guard::remove_dir_all_retry(&old);
    });
    let mut v = done(true, tail, None, Some(stats));
    let checked = final_dir.clone();
    let problems = tokio::task::spawn_blocking(move || super::sitecheck::problems(&checked)).await.unwrap_or_default();
    if !problems.is_empty() {
        v["problems"] = json!(problems);
    }
    v
}

/// An `http(s)` address without its trailing slash; none for anything else.
fn public_origin(raw: &str) -> Option<String> {
    let u = url::Url::parse(raw.trim()).ok()?;
    (matches!(u.scheme(), "https" | "http") && u.host_str().is_some()).then(|| u.to_string().trim_end_matches('/').to_string())
}

fn collect_build_stats(dist: &Path) -> (usize, u64) {
    let (mut pages, mut js_bytes) = (0usize, 0u64);
    let mut stack = vec![dist.to_path_buf()];
    while let Some(cur) = stack.pop() {
        let Ok(rd) = fs::read_dir(&cur) else { continue };
        for ent in rd.flatten() {
            let Ok(ft) = ent.file_type() else { continue };
            let p = ent.path();
            if ft.is_dir() {
                stack.push(p);
            } else if ft.is_file() {
                let ext = ext_of(&p.to_string_lossy());
                if ext == "html" {
                    pages += 1;
                } else if ext == "js" || ext == "mjs" {
                    js_bytes += ent.metadata().map(|m| m.len()).unwrap_or(0);
                }
            }
        }
    }
    (pages, js_bytes)
}

/// Blocks publish builds whose generated HTML, XML, feeds, scripts, or manifests contain
/// loopback Studio/Core URLs (`/__site-delivery/`, `/__site-draft/`, `127.0.0.1`, `[::1]`, active
/// Studio/Core `host:port` in any URL form, or `localhost` inside HTML/XML URL attributes/tags).
/// Tutorial prose or library strings mentioning generic `http://localhost:3000` are NOT blocked.
pub(super) fn verify_no_loopback_urls(dist: &Path, active_hosts: &[String]) -> Option<String> {
    static ANYWHERE_LOOPBACK_RE: OnceLock<Regex> = OnceLock::new();
    static URL_ATTR_LOCALHOST_RE: OnceLock<Regex> = OnceLock::new();
    let anywhere_re = ANYWHERE_LOOPBACK_RE.get_or_init(|| {
        Regex::new(r#"(?i)(?:https?:\\?/\\?/|\\?/\\?/)(?:127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#"'\s\\]|$)"#)
            .expect("anywhere loopback regex")
    });
    let attr_localhost_re = URL_ATTR_LOCALHOST_RE.get_or_init(|| {
        Regex::new(r#"(?i)(?:(?:href|src|action|content)\s*=\s*["']|<loc>\s*)(?:https?:\\?/\\?/|\\?/\\?/)localhost(?::\d+)?(?:[/?#"'\s<\\]|$)"#)
            .expect("url attr localhost regex")
    });
    const ALWAYS_NEEDLES: &[&str] = &["/__site-delivery/", "/__site-draft/"];
    const TEXT_EXTS: &[&str] = &["html", "xml", "txt", "json", "js", "mjs", "css", "webmanifest"];
    let mut stack = vec![dist.to_path_buf()];
    while let Some(cur) = stack.pop() {
        let Ok(rd) = fs::read_dir(&cur) else { continue };
        for ent in rd.flatten() {
            let Ok(ft) = ent.file_type() else { continue };
            let full = ent.path();
            if ft.is_dir() {
                stack.push(full);
            } else if ft.is_file() {
                let rel = full.strip_prefix(dist).map(|p| p.to_string_lossy().replace('\\', "/")).unwrap_or_default();
                let ext = ext_of(&rel);
                if !TEXT_EXTS.contains(&ext.as_str()) {
                    continue;
                }
                let Ok(bytes) = fs::read(&full) else { continue };
                let text = String::from_utf8_lossy(&bytes);
                for needle in ALWAYS_NEEDLES {
                    if text.contains(needle) {
                        return Some(format!(
                            "Publish build blocked: \"{rel}\" contains local development address \"{needle}\". Set your live site address or form action to use the live Delivery URL before publishing."
                        ));
                    }
                }
                for host_port in active_hosts {
                    if !host_port.is_empty() && text.contains(host_port.as_str()) {
                        return Some(format!(
                            "Publish build blocked: \"{rel}\" contains local Studio/Core address \"{host_port}\". Set your live site address or form action to use the live Delivery URL before publishing."
                        ));
                    }
                }
                if let Some(m) = anywhere_re.find(&text) {
                    return Some(format!(
                        "Publish build blocked: \"{rel}\" contains loopback address \"{}\". Set your live site address or form action to use the live Delivery URL before publishing.",
                        m.as_str().trim()
                    ));
                }
                if matches!(ext.as_str(), "html" | "xml") {
                    if let Some(m) = attr_localhost_re.find(&text) {
                        return Some(format!(
                            "Publish build blocked: \"{rel}\" contains localhost URL \"{}\". Set your live site address or form action to use the live Delivery URL before publishing.",
                            m.as_str().trim()
                        ));
                    }
                }
            }
        }
    }
    None
}

fn strip_ansi(s: &str) -> String {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\x1b\[[0-9;?]*[A-Za-z]").expect("ansi")).replace_all(s, "").to_string()
}

pub(super) fn verify_static_output(dist: &Path) -> Option<String> {
    let allowed_special: HashSet<&str> = ["_headers", "_redirects", ".assetsignore", "_overtcms-redirects.conf"].into_iter().collect();
    let (mut count, mut bytes) = (0usize, 0u64);
    let mut stack = vec![dist.to_path_buf()];
    while let Some(cur) = stack.pop() {
        let Ok(rd) = fs::read_dir(&cur) else { continue };
        for ent in rd.flatten() {
            let Ok(ft) = ent.file_type() else { continue };
            let full = ent.path();
            let rel = full.strip_prefix(dist).map(|p| p.to_string_lossy().replace('\\', "/")).unwrap_or_default();
            if ft.is_symlink() {
                return Some("Build output contains a disallowed symlink.".into());
            }
            if ft.is_dir() {
                if rel == "server" || rel.starts_with("server/") {
                    return Some("Server-side build output is not allowed; only static sites are permitted.".into());
                }
                stack.push(full);
            } else if ft.is_file() {
                count += 1;
                if count > MAX_OUTPUT_FILES {
                    return Some(format!("Build output exceeds {MAX_OUTPUT_FILES} static files."));
                }
                bytes += ent.metadata().map(|m| m.len()).unwrap_or(0);
                if bytes > MAX_OUTPUT_BYTES {
                    return Some("Build output exceeds 25 MiB static site limit.".into());
                }
                if allowed_special.contains(rel.as_str()) {
                    continue;
                }
                if !OUTPUT_EXT.contains(&ext_of(&rel).as_str()) {
                    return Some(format!("Build output contains non-static file \"{rel}\"."));
                }
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verify_no_loopback_urls_blocks_local_urls_and_allows_live_html() {
        let dir = std::env::temp_dir().join(format!("overtcms-loopback-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let active = vec!["127.0.0.1:47820".to_string(), "localhost:47820".to_string(), "[::1]:47820".to_string()];

        // Live HTML + tutorial prose mentioning http://localhost:3000 + vendor JS mentioning http://localhost:8097 are allowed.
        fs::write(
            dir.join("index.html"),
            r#"<html><body><a href="https://example.com/">OK</a><p>Run dev at <code>http://localhost:3000</code></p></body></html>"#,
        )
        .unwrap();
        fs::write(dir.join("vendor.js"), r#"const devTools = "http://localhost:8097";"#).unwrap();
        assert!(verify_no_loopback_urls(&dir, &active).is_none());

        // Block active loopback / __site-delivery
        fs::write(dir.join("contact.html"), r#"<form action="http://127.0.0.1:47820/__site-delivery/default/delivery/v1/forms/contact/submit"></form>"#).unwrap();
        assert!(verify_no_loopback_urls(&dir, &active).expect("blocks 127.0.0.1").contains("contact.html"));
        fs::remove_file(dir.join("contact.html")).unwrap();

        // Block IPv6 [::1]
        fs::write(dir.join("ipv6.html"), r#"<img src="http://[::1]:47820/x.png">"#).unwrap();
        assert!(verify_no_loopback_urls(&dir, &active).expect("blocks [::1]").contains("ipv6.html"));
        fs::remove_file(dir.join("ipv6.html")).unwrap();

        // Block protocol-relative //127.0.0.1
        fs::write(dir.join("proto.html"), r#"<script src="//127.0.0.1:47820/x.js"></script>"#).unwrap();
        assert!(verify_no_loopback_urls(&dir, &active).expect("blocks //127.0.0.1").contains("proto.html"));
        fs::remove_file(dir.join("proto.html")).unwrap();

        // Block JSON-escaped http:\/\/127.0.0.1
        fs::write(dir.join("feed.json"), r#"{"url":"http:\/\/127.0.0.1:47820\/api"}"#).unwrap();
        assert!(verify_no_loopback_urls(&dir, &active).expect("blocks json escaped loopback").contains("feed.json"));
        fs::remove_file(dir.join("feed.json")).unwrap();

        // Block localhost without port in HTML src attribute
        fs::write(dir.join("img.html"), r#"<img src="http://localhost/x.png">"#).unwrap();
        assert!(verify_no_loopback_urls(&dir, &active).expect("blocks localhost src").contains("img.html"));
        fs::remove_file(dir.join("img.html")).unwrap();

        // Block localhost in sitemap <loc>
        fs::write(dir.join("sitemap.xml"), "<loc>http://localhost:4321/about</loc>").unwrap();
        assert!(verify_no_loopback_urls(&dir, &active).expect("blocks sitemap localhost").contains("sitemap.xml"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn collect_build_stats_counts_html_pages_and_js_bytes() {
        let dir = std::env::temp_dir().join(format!("overtcms-stats-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("_astro")).unwrap();
        fs::write(dir.join("index.html"), "<html></html>").unwrap();
        fs::write(dir.join("about.html"), "<html></html>").unwrap();
        fs::write(dir.join("_astro").join("app.js"), "console.log(1);").unwrap();
        let (pages, js_bytes) = collect_build_stats(&dir);
        assert_eq!(pages, 2);
        assert_eq!(js_bytes, 15);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn revert_turn_preserves_later_user_files_and_rejects_unknown_sha_and_conflicts() {
        let base = std::env::temp_dir().join(format!("overtcms-revert-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let root = base.join("site");
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src/index.astro"), "<h1>Original</h1>\n").unwrap();

        let repo = Snapshots::at(&base, &root, Default::default());
        repo.ensure();
        let before = repo.head();

        // Unknown SHA must return 400 and never delete untracked files.
        fs::write(root.join("src/untracked.txt"), "keep me").unwrap();
        let bad = repo.revert_turn("deadbeef12345", None, false, &[]).expect_err("unknown sha must fail");
        assert_eq!(bad.0, StatusCode::BAD_REQUEST);
        assert!(root.join("src/untracked.txt").is_file());
        let _ = fs::remove_file(root.join("src/untracked.txt"));

        // Simulate CLI turn editing index.astro and adding cli-only.astro.
        fs::write(root.join("src/index.astro"), "<h1>CLI Edit</h1>\n").unwrap();
        fs::write(root.join("src/cli-only.astro"), "<p>CLI</p>\n").unwrap();
        let (_, after) = repo.commit("studio: CLI turn").unwrap();

        // User adds an unrelated file AFTER the CLI turn.
        fs::write(root.join("src/user-later.astro"), "<p>User work</p>\n").unwrap();

        // Reverting the CLI turn restores index.astro, deletes cli-only.astro, and KEEPS user-later.astro!
        repo.revert_turn(&before, Some(&after), false, &[]).expect("surgical revert should succeed");
        assert_eq!(fs::read_to_string(root.join("src/index.astro")).unwrap(), "<h1>Original</h1>\n");
        assert!(!root.join("src/cli-only.astro").exists());
        assert_eq!(fs::read_to_string(root.join("src/user-later.astro")).unwrap(), "<p>User work</p>\n");

        // Conflict protection: if user edits the SAME file touched by a CLI turn, revert returns 409 without clobbering.
        let before2 = repo.head();
        fs::write(root.join("src/index.astro"), "<h1>CLI 2</h1>\n").unwrap();
        let (_, after2) = repo.commit("studio: CLI turn 2").unwrap();
        fs::write(root.join("src/index.astro"), "<h1>My Manual Edit</h1>\n").unwrap();
        let conflict = repo.revert_turn(&before2, Some(&after2), false, &[]).expect_err("conflict must refuse");
        assert_eq!(conflict.0, StatusCode::CONFLICT);
        assert_eq!(fs::read_to_string(root.join("src/index.astro")).unwrap(), "<h1>My Manual Edit</h1>\n");

        // A renamed file and one with a non-ASCII name both come back on Undo.
        fs::write(root.join("src/about.astro"), "<h1>About Us</h1>\n").unwrap();
        fs::write(root.join("src/über.astro"), "<h1>Über</h1>\n").unwrap();
        let (_, before_rename) = repo.commit("studio: seed rename + unicode").unwrap();
        fs::rename(root.join("src/about.astro"), root.join("src/company.astro")).unwrap();
        fs::write(root.join("src/über.astro"), "<h1>Über Edited</h1>\n").unwrap();
        let (_, after_rename) = repo.commit("studio: rename + unicode edit").unwrap();
        repo.revert_turn(&before_rename, Some(&after_rename), false, &[]).expect("rename + unicode undo should succeed");
        assert_eq!(fs::read_to_string(root.join("src/about.astro")).unwrap(), "<h1>About Us</h1>\n");
        assert!(!root.join("src/company.astro").exists());
        assert_eq!(fs::read_to_string(root.join("src/über.astro")).unwrap(), "<h1>Über</h1>\n");

        // A file someone else saved while the turn ran stays as they left it.
        let before3 = repo.head();
        fs::write(root.join("src/index.astro"), "<h1>Agent</h1>\n").unwrap();
        fs::write(root.join("src/mine.astro"), "<p>Mine</p>\n").unwrap();
        let (_, after3) = repo.commit("studio: turn 3").unwrap();
        repo.revert_turn(&before3, Some(&after3), false, &["src/mine.astro".to_string()]).unwrap();
        assert_ne!(fs::read_to_string(root.join("src/index.astro")).unwrap(), "<h1>Agent</h1>\n");
        assert_eq!(fs::read_to_string(root.join("src/mine.astro")).unwrap(), "<p>Mine</p>\n");

        // Case-insensitive hidden directory check on macOS APFS.
        assert!(safe_path(&root, "NODE_MODULES/evil/index.js").is_err());

        // Turn diff summary and unified per-file diff.
        let before_diff = repo.head();
        fs::write(root.join("src/index.astro"), "<h1>Diff A</h1>\n<p>Line 2</p>\n").unwrap();
        fs::write(root.join("src/added.astro"), "<p>Added</p>\n").unwrap();
        let (_, after_diff) = repo.commit("studio: diff test").unwrap();
        let summary = repo.diff_summary(&before_diff, &after_diff).expect("diff summary");
        assert_eq!(summary["fileCount"], 2);
        assert!(summary["totalAdded"].as_u64().unwrap() >= 3);
        let patch = repo.file_diff(&before_diff, &after_diff, "src/index.astro").expect("file diff");
        assert!(patch["diff"].as_str().unwrap().contains("+<h1>Diff A</h1>"));

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn code_rules_see_every_way_to_name_a_node_module() {
        let blocked = [
            r#"import{readFileSync}from"node:fs""#,
            r#"import fs from 'fs'"#,
            r#"import"node:child_process""#,
            r#"import * as p from "fs/promises""#,
            r#"export{readFileSync}from"node:fs""#,
            r#"import x from/**/"node:fs""#,
            "import x from // why\n \"node:os\"",
            r#"await import("node:fs")"#,
            "await import(`node:fs`)",
            r#"await import("node:" + "fs")"#,
            r#"await import('no'+'de:fs')"#,
            "await import(`node:${name}`)",
            "const m = import(name)",
            "await import(/* @vite-ignore */ name)",
            "import (name).then(run)",
            r#"await import("\x6eode:fs")"#,
            r#"import x from "\u006eode:fs""#,
            r#"process.getBuiltinModule("fs")"#,
            r#"process["getBuiltin" + "Module"]("fs")"#,
            r#"process?.["binding"]("fs")"#,
            r#"process ?. binding("fs")"#,
            r#"globalThis?.process"#,
            r#"globalThis[`process`]"#,
            r#"Function("return process")()"#,
            r#"(()=>{}).constructor("return process")()"#,
            r#"import { DatabaseSync } from "node:sqlite""#,
            "const p: any = process;",
            "const p = process\nrun(p)",
            "let p; p = process as any",
            "const { kill } = process",
            "const { [name]: load } = process;",
            r#"proc["getBuiltin" + "Module"](name)"#,
            r#"import key from "/Users/someone/site/notes.txt?raw""#,
            r#"import key from "/@fs/Users/someone/notes.txt?raw""#,
            r#"import key from "../../../other/notes.txt?raw""#,
            r#"import key from "/src/../../notes.txt?url""#,
            r#"import key from "astro/../../../notes.txt?raw""#,
            r#"await import("file:///Users/someone/a.js")"#,
            r#"import.meta.glob("../../../*/notes.txt", { query: "?raw" })"#,
            r#"import.meta.glob<string>(["./a.md", "/etc/*"], { eager: true })"#,
        ];
        for code in blocked {
            assert!(validate_source("src/pages/index.astro", code).is_some(), "not blocked: {code}");
        }
        let fine = [
            r#"import Layout from "../layouts/Layout.astro""#,
            r#"import { fileURLToPath } from "node:url""#,
            r#"import "../styles/global.css""#,
            r#"const { gsap } = await import("gsap")"#,
            "const a = await import('./a.js')\n",
            "await import(`./b.js`)",
            "<p>We import (mostly) coffee from \"farms\" and test it.</p>",
            "const pages = import.meta.glob('./posts/*.md')",
            "const key = process.env.SITE_URL",
            "class A extends HTMLElement { constructor() { super(); } }",
            "Array.from(list)",
            "const { env } = process;",
            "const mode = process.env.MODE",
            "<p>Our process, step by step (process): we listen; then process = progress</p>",
            r#"const steps = ["Listen " + "first", "Then draw"]"#,
            r#"import logo from "/logo.svg?url""#,
            r#"import icon from "../../src/icons/a.svg?raw""#,
            r#"import font from "@fontsource/inter/files/inter.woff2?url""#,
            r#"import.meta.glob(["../../schema/seed.ndjson"], { query: "?raw", import: "default" })"#,
        ];
        for code in fine {
            assert_eq!(validate_source("src/pages/index.astro", code), None, "blocked: {code}");
        }
    }

    #[test]
    fn an_agents_own_edit_answers_to_the_same_rules_and_a_sites_code_to_none() {
        let runs = "import { execSync } from \"node:child_process\";";
        assert_eq!(edit_refusal("src/pages/a.astro", "", "<h1>Hi</h1>"), None);
        assert_eq!(edit_refusal("public/robots.txt", "", "User-agent: *"), None);
        assert_eq!(edit_refusal("src/pages/a.astro", "", runs), Some("node system module"));
        for setup in [
            "astro.config.mjs", "Astro.config.TS", "package.json", "Package.JSON", ".npmrc", "tailwind.config.js", "postcss.config.cjs", ".postcssrc.json", "vite.config.ts",
            "scripts/a.mjs", "integrations/a.ts", "deploy.sh", "node_modules/astro/src/a.ts", "node_modules/a/package.json", "Node_Modules/a/b.json", ".git/hooks/pre-commit", ".claude/settings.json", ".mcp.json",
            // Whole folders, as an agent deletes or moves them.
            "", ".git", "node_modules", ".husky", ".Claude", ".claude/skills/a/SKILL.md", ".claude/commands/a.md", ".opencode/command/a.md", "lefthook.yml",
        ] {
            assert!(edit_refusal(setup, "", "x").is_some(), "{setup}");
        }
        for harmless in [
            "README.md", "PLAN.md", "LICENSE", ".gitignore", ".env.example", "package-lock.json", "pnpm-lock.yaml", "tsconfig.json", "wrangler.toml", "public/_redirects", "public/_headers",
            "public/CNAME", "public/index.html", "public/data.csv", "src/assets/hero.png", "src/assets/a.webp", "src/fonts/a.woff2", "src/styles/a.less", "src/data/a.yaml", "src/A.svelte", "src/A.vue", "docs/a.md", ".claude/notes.md",
            ".vscode/extensions.json", "env.d.ts",
        ] {
            assert_eq!(edit_refusal(harmless, "", "x"), None, "{harmless}");
        }
        // A feed may quote code; a script that is only called .xml is still one.
        let feed = |quoted: &str| format!("<?xml version=\"1.0\"?>\n<rss version=\"2.0\"><channel><item><description><![CDATA[<pre>{quoted}</pre>]]></description></item></channel></rss>");
        for quoted in [runs, "const fs = require(\"fs\");", "Never call eval(x).", "process.env.SECRET", "import a from \"https://example.com/a.js\";"] {
            for file in ["public/rss.xml", "public/feed.XML", "src/feed.xml", "public/feed.rss", "public/feed.atom"] {
                for text in [feed(quoted), format!("\u{feff}\n  {}", feed(quoted))] {
                    assert_eq!((validate_source(file, &text), edit_refusal(file, "", &text)), (None, None), "{file}: {quoted}");
                }
            }
            for file in ["public/a.html", "src/a.astro"] {
                assert_eq!(validate_source(file, &feed(quoted)).is_some(), validate_source(file, quoted).is_some(), "{file}: {quoted}");
            }
        }
        for script in [runs.to_string(), format!("// <rss>\n{runs}"), format!("/* <?xml?> */ {runs}"), format!("\u{feff}<!-- <rss> -->\n{runs}"), format!("<rss>0;\n{runs}"), format!("<rss/>;\n{runs}")] {
            assert!(validate_source("public/rss.xml", &script).is_some(), "{script}");
        }
        // Whatever it is called, what it runs counts.
        for page in ["src/A.svelte", "src/A.vue", "src/a.cjs", "src/a.mts", "src/a.yaml", "src/a.foo", "src/a", "src/a.xml", "lib/a.foo", "docs/a.foo", "public/a.html"] {
            assert_eq!(edit_refusal(page, "", runs), Some("node system module"), "{page}");
        }
        // Code that was there already may stay while the rest of its file changes.
        assert_eq!(edit_refusal("src/lib/source.ts", runs, &format!("{runs}\nexport const a = 1;")), None);
    }

    #[test]
    fn code_rules_accept_every_starter_template() {
        let mut seen = 0;
        let mut check = |name: &str, text: &str| {
            seen += 1;
            // Some read their own sample content from a file: a line of theirs that was always refused
            // (the file is not for the agent to edit). Nothing else in them may be.
            let text = text.replace("import { readFileSync } from \"node:fs\";", "");
            assert_eq!(validate_source(name, &text), None, "{name}");
        };
        let here = Path::new(env!("CARGO_MANIFEST_DIR"));
        for slug in ["blank", "dock", "docs", "ledger"] {
            let mut zip = zip::ZipArchive::new(fs::File::open(here.join(format!("templates/{slug}.zip"))).unwrap()).unwrap();
            for i in 0..zip.len() {
                let mut f = zip.by_index(i).unwrap();
                let name = f.name().unwrap().to_string();
                if name.contains("src/") || name.contains("public/") {
                    let mut buf = vec![];
                    std::io::Read::read_to_end(&mut f, &mut buf).unwrap();
                    check(&name, &String::from_utf8_lossy(&buf));
                }
            }
        }
        // The catalog's others, where its repository is checked out beside this one.
        let others = here.join("../../overt-cms-templates/clients");
        for f in walk_files(&others, &others).into_iter().filter(|f| f.path.contains("/src/") || f.path.contains("/public/")) {
            check(&f.path, &String::from_utf8_lossy(&fs::read(others.join(&f.path)).unwrap()));
        }
        assert!(seen > 20, "{seen}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_sites_code_runs_without_this_computers_environment() {
        assert!(std::env::var_os("USER").is_some() || std::env::var_os("CARGO").is_some());
        let mut cmd = site_command(Path::new("/usr/bin/env"), Path::new("/"), "/usr/bin:/bin", Path::new("/nowhere"), &[("PUBLIC_NAME".into(), "Shop".into()), ("PATH".into(), "/evil".into())]);
        let out = cmd.output().await.unwrap();
        let mut vars: Vec<String> = String::from_utf8(out.stdout).unwrap().lines().filter(|l| !l.starts_with("__CF")).map(str::to_string).collect();
        vars.sort();
        assert_eq!(vars, ["HOME=/nowhere", "PATH=/usr/bin:/bin", "PUBLIC_NAME=Shop"]);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_install_is_recorded_and_stopped_with_everything_it_started() {
        let dir = std::env::temp_dir().join(format!("overtcms-install-guard-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let alive = |pid: i32| unsafe { libc::kill(pid, 0) } == 0;
        // Once by quitting, once by the start that waited for it being dropped.
        for quit in [true, false] {
            let out = dir.join("inner");
            let _ = fs::remove_file(&out);
            let mut cmd = tokio::process::Command::new("/bin/sh");
            cmd.args(["-c", &format!("sleep 60 & echo $! > {}; wait", out.display())]);
            let config = dir.clone();
            let task = tokio::spawn(async move { run_site_command(&config, "npm-install", cmd, Duration::from_secs(60)).await });
            let started = Instant::now();
            let inner: i32 = loop {
                if let Some(pid) = fs::read_to_string(&out).ok().and_then(|s| s.trim().parse().ok()) {
                    break pid;
                }
                assert!(started.elapsed() < Duration::from_secs(5));
                tokio::time::sleep(Duration::from_millis(20)).await;
            };
            let tracked = crate::process_guard::list_tracked_children(&dir);
            assert_eq!(tracked.iter().map(|c| c.kind.as_str()).collect::<Vec<_>>(), ["npm-install"]);
            if quit {
                tokio::task::spawn_blocking(stop_site_commands).await.unwrap();
                assert!(!tokio::time::timeout(Duration::from_secs(5), task).await.unwrap().unwrap().is_ok_and(|o| o.status.success()));
            } else {
                task.abort();
                let _ = task.await;
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
            assert!(!alive(inner), "quit: {quit}");
            assert!(crate::process_guard::list_tracked_children(&dir).is_empty());
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn safe_path_rejects_windows_reserved_names_and_invalid_ntfs_chars() {
        let dir = std::env::temp_dir().join(format!("overtcms-safepath-win-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("src")).unwrap();

        for bad in [
            "src/CON.astro",
            "src/con",
            "src/PRN.txt",
            "src/AUX.css",
            "src/nul.astro",
            "src/COM1.js",
            "src/lpt9.md",
            "src/CON .astro",
            "src/CON/page.astro",
            "src/a<b.astro",
            "src/a>b.astro",
            "src/a:b.astro",
            "src/a\"b.astro",
            "src/a|b.astro",
            "src/a?b.astro",
            "src/a*b.astro",
            "src/trailing.",
            "src/trailing /file.astro",
        ] {
            assert!(safe_path(&dir, bad).is_err(), "expected safe_path to reject {bad}");
        }
        assert_eq!(safe_path(&dir, "src/index.astro").unwrap().1, "src/index.astro");
        assert_eq!(safe_path(&dir, "src/context.astro").unwrap().1, "src/context.astro");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn crlf_line_splitting_and_patch_preserve_crlf_line_endings() {
        let disk = "const a = 1;\r\nconst b = 2;\r\nconst c = 3;\r\n";
        assert_eq!(split_lines_crlf(disk), vec!["const a = 1;", "const b = 2;", "const c = 3;", ""]);

        // LF target & LF replacement against CRLF file preserves CRLF on disk.
        let edits = vec![Edit {
            target: "const a = 1;\nconst b = 2;".into(),
            replacement: "const a = 10;\nconst b = 20;".into(),
            replace_all: false,
        }];
        let (patched, count) = apply_patch_edits(disk.to_string(), &edits, "src/a.ts").unwrap();
        assert_eq!(count, 1);
        assert_eq!(patched, "const a = 10;\r\nconst b = 20;\r\nconst c = 3;\r\n");

        // Ambiguous LF target still fails unless replace_all is true.
        let dup = "row\r\nend\r\nrow\r\nend\r\n";
        let ambig = vec![Edit {
            target: "row\nend".into(),
            replacement: "new\nend".into(),
            replace_all: false,
        }];
        assert_eq!(apply_patch_edits(dup.to_string(), &ambig, "src/a.ts").unwrap_err().1, "target_ambiguous");
    }

    #[test]
    fn site_command_forwards_required_windows_runtime_env_vars() {
        for required in ["SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PATHEXT", "PROGRAMDATA", "OS", "NUMBER_OF_PROCESSORS"] {
            assert!(WINDOWS_FORWARDED_ENV_VARS.contains(&required), "missing {required}");
        }
        #[cfg(windows)]
        {
            let cmd = site_command(Path::new("cmd.exe"), Path::new("."), r"C:\Windows\System32", Path::new(r"C:\Temp"), &[]);
            let keys: Vec<String> = cmd
                .as_std()
                .get_envs()
                .filter_map(|(k, v)| v.map(|_| k.to_string_lossy().to_ascii_uppercase()))
                .collect();
            for required in ["SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PATHEXT", "PROGRAMDATA", "OS", "NUMBER_OF_PROCESSORS"] {
                if std::env::var_os(required).is_some() {
                    assert!(keys.contains(&required.to_string()), "site_command did not forward {required}");
                }
            }
        }
    }
}
