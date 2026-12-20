//! `/workspace-api/v1/…`: the site's code, in a folder on this computer.
//!
//! The same contract, limits and confinement as the managed workspace and the web build's
//! `scripts/workspace-middleware.ts`, so Studio's agent works the same everywhere:
//! - writes only to static-site files under `src/` and `public/` (config files stay as they are),
//!   with an extension allow-list, file and workspace size limits, and a scan that blocks Node
//!   system modules, shell execution and server-side rendering;
//! - every write is a Git snapshot (in a history the app keeps, never the folder's own Git), so Undo
//!   can return the code to any earlier turn;
//! - builds run Astro with the app's own Node in a scrubbed environment (no secrets from this
//!   computer), one at a time, and must produce a static site only.
//! What changes on the desktop is speed: nothing goes over the network to build or preview.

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
use std::process::Command;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

const IGNORED_DIRS: &[&str] = &[".git", "node_modules", ".astro", "dist", ".preview-dist", ".next"];
pub(super) const MAX_FILE_BYTES: usize = 256 * 1024;
const MAX_WORKSPACE_FILES: usize = 300;
const MAX_WORKSPACE_BYTES: u64 = 10 * 1024 * 1024;
const MAX_OUTPUT_FILES: usize = 500;
const MAX_OUTPUT_BYTES: u64 = 25 * 1024 * 1024;
const BUILD_TIMEOUT: Duration = Duration::from_secs(90);
const MAX_SEARCH_HITS: usize = 80;
const MAX_READ_LINES: usize = 600;

const SRC_EXT: &[&str] = &["astro", "css", "scss", "ts", "tsx", "js", "jsx", "mjs", "json", "md", "mdx", "svg", "txt", "html"];
const PUBLIC_EXT: &[&str] = &[
    "svg", "png", "jpg", "jpeg", "webp", "avif", "gif", "ico", "woff2", "woff", "ttf", "otf", "mp4", "webm", "mp3", "ogg", "wav", "pdf", "txt",
    "xml", "json", "webmanifest", "css", "js",
];
pub const OUTPUT_EXT: &[&str] = &[
    "html", "css", "js", "mjs", "json", "xml", "txt", "md", "svg", "png", "jpg", "jpeg", "webp", "avif", "gif", "ico", "woff2", "woff", "ttf",
    "otf", "mp4", "webm", "mp3", "ogg", "wav", "pdf", "webmanifest", "map",
];
const SCANNED_EXT: &[&str] = &["astro", "ts", "tsx", "js", "jsx", "mjs", "mdx", "html"];

fn forbidden_rules() -> &'static [(&'static str, Regex)] {
    static RULES: OnceLock<Vec<(&'static str, Regex)>> = OnceLock::new();
    RULES.get_or_init(|| {
        [
            ("node system module", r#"(?i)(?:from\s+["']|import\s*\(\s*["']|require\s*\(\s*["'])\s*(?:node:)?(?:child_process|fs|fs/promises|net|dgram|tls|dns|http|https|http2|os|vm|worker_threads|cluster|inspector|module|v8|process|perf_hooks|async_hooks|readline|repl|tty|zlib|crypto)["']"#),
            ("dynamic require", r"\brequire\s*\("),
            ("shell execution", r"\b(?:execSync|execFileSync|spawnSync|execFile|child_process)\b"),
            ("process internals", r"\bprocess\s*\.\s*(?:binding|dlopen|mainModule|kill|exit|chdir|abort|umask|setuid|setgid|_linkedBinding)\b"),
            ("global process escape", r#"\b(?:globalThis|global|window)\s*\[\s*["']process["']\s*\]|\bglobalThis\s*\.\s*process\b"#),
            ("non-node runtime", r"\b(?:Deno|Bun)\s*\."),
            ("dynamic code eval", r"\b(?:eval\s*\(|new\s+Function\s*\()"),
            ("astro ssr prerender disable", r"(?i)\bexport\s+const\s+prerender\s*=\s*false\b"),
        ]
        .into_iter()
        .map(|(n, r)| (n, Regex::new(r).expect("rule")))
        .collect()
    })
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
    let root = fs::canonicalize(&dir).map_err(|_| fail(StatusCode::NOT_FOUND, "workspace_unavailable", format!("The site folder {dir} is not there any more.")))?;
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
        if IGNORED_DIRS.contains(&s.as_str()) || s.starts_with('.') {
            return Err(fail(StatusCode::FORBIDDEN, "invalid_path", format!("Path \"{clean}\" is managed or hidden and cannot be accessed.")));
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

pub(super) fn validate_writable(clean: &str) -> Option<String> {
    let ext = ext_of(clean);
    if clean.starts_with("src/") {
        return (!SRC_EXT.contains(&ext.as_str())).then(|| format!("Extension \".{ext}\" is not permitted in src/ for static sites."));
    }
    if clean.starts_with("public/") {
        return (!PUBLIC_EXT.contains(&ext.as_str())).then(|| format!("Extension \".{ext}\" is not permitted in public/ for static sites."));
    }
    Some(format!("File \"{clean}\" is locked; Studio can only modify static site files inside src/ and public/."))
}

pub(super) fn validate_source(clean: &str, content: &str) -> Option<String> {
    if !SCANNED_EXT.contains(&ext_of(clean).as_str()) {
        return None;
    }
    forbidden_rules()
        .iter()
        .find(|(_, re)| re.is_match(content))
        .map(|(name, _)| format!("Blocked {name} in {clean}: Studio workspaces are confined to static websites only."))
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

// ---------------------------------------------------------------------------------------- Git

/// Studio's own history of the site's code: a Git repository the app keeps for each folder (in
/// its settings folder), with the site's folder as its work tree. Every change is a snapshot there,
/// so Undo can go back to any turn, and a folder that is the person's own Git repository is never
/// committed to: its branches, index and history stay theirs.
pub(super) struct Snapshots {
    git_dir: PathBuf,
    root: PathBuf,
}

impl Snapshots {
    pub(super) fn of(st: &Shared, root: &Path) -> Self {
        // FNV-1a of the folder's path: one history per folder.
        let id = root.to_string_lossy().bytes().fold(0xcbf29ce484222325u64, |h, b| (h ^ b as u64).wrapping_mul(0x100000001b3));
        Self { git_dir: st.config_dir.join("snapshots").join(format!("{id:016x}.git")), root: root.to_path_buf() }
    }

    fn git(&self, args: &[&str]) -> String {
        let home = std::env::temp_dir();
        Command::new("git")
            .arg(format!("--git-dir={}", self.git_dir.display()))
            .arg(format!("--work-tree={}", self.root.display()))
            .args(args)
            .current_dir(&self.root)
            .env_clear()
            .env("PATH", "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin")
            .env("HOME", &home)
            .env("GIT_AUTHOR_NAME", "OvertCMS Studio")
            .env("GIT_AUTHOR_EMAIL", "studio@overtcms.com")
            .env("GIT_COMMITTER_NAME", "OvertCMS Studio")
            .env("GIT_COMMITTER_EMAIL", "studio@overtcms.com")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .unwrap_or_default()
    }

    pub(super) fn ensure(&self) {
        if self.git_dir.join("HEAD").is_file() {
            return;
        }
        let _ = fs::create_dir_all(&self.git_dir);
        self.git(&["init", "-q"]);
        // What is not the site's source stays out of its history, whatever the folder's own .gitignore says.
        let _ = fs::create_dir_all(self.git_dir.join("info"));
        let _ = fs::write(self.git_dir.join("info").join("exclude"), "/.git\nnode_modules\n.astro\ndist\n.preview-dist*\n.next\n.DS_Store\n");
        self.git(&["add", "-A"]);
        self.git(&["commit", "-q", "-m", "studio: initial workspace", "--allow-empty"]);
    }

    pub(super) fn head(&self) -> String {
        self.git(&["rev-parse", "HEAD"])
    }

    pub(super) fn commit(&self, message: &str) -> (String, String) {
        self.ensure();
        let prev = self.head();
        self.git(&["add", "-A"]);
        self.git(&["commit", "-q", "-m", message]);
        (prev, self.head())
    }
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
    mode: Option<String>,
    url: Option<String>,
    core_url: Option<String>,
    delivery_url: Option<String>,
    site_slug: Option<String>,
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
    let repo = Snapshots::of(st, &root);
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
            let lines: Vec<&str> = text.split('\n').collect();
            let total = lines.len();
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
            write_checked(&root, &full, &clean, &content)?;
            let (prev, head) = repo.commit(&format!("studio: write {clean}"));
            Ok(json_response(StatusCode::OK, json!({ "path": clean, "bytes": content.len(), "commit": head, "prevCommit": prev })))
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
            let mut src = fs::read_to_string(&full).map_err(|e| fail(StatusCode::INTERNAL_SERVER_ERROR, "workspace_error", e.to_string()))?;
            let mut replacements = 0usize;
            for e in &edits {
                if e.target.is_empty() {
                    return Err(fail(StatusCode::BAD_REQUEST, "invalid_target", "target is required"));
                }
                let count = src.matches(e.target.as_str()).count();
                if count == 0 {
                    return Err(fail(StatusCode::BAD_REQUEST, "target_not_found", format!("Target text not found in {clean}.")));
                }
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
            }
            write_checked(&root, &full, &clean, &src)?;
            let (prev, head) = repo.commit(&format!("studio: edit {clean}"));
            Ok(json_response(StatusCode::OK, json!({ "path": clean, "bytes": src.len(), "replacements": replacements, "commit": head, "prevCommit": prev })))
        }

        (Method::DELETE, "/file") => {
            let (full, clean) = safe_path(&root, q.get("path").map(String::as_str).unwrap_or(""))?;
            if let Some(e) = validate_writable(&clean) {
                return Err(fail(StatusCode::FORBIDDEN, "immutable_or_forbidden", e));
            }
            if !full.is_file() {
                return Err(fail(StatusCode::NOT_FOUND, "file_not_found", format!("File \"{clean}\" does not exist.")));
            }
            fs::remove_file(&full).map_err(|e| fail(StatusCode::INTERNAL_SERVER_ERROR, "workspace_error", e.to_string()))?;
            let (prev, head) = repo.commit(&format!("studio: delete {clean}"));
            Ok(json_response(StatusCode::OK, json!({ "path": clean, "commit": head, "prevCommit": prev })))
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
                let lines: Vec<&str> = text.split('\n').collect();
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

        (Method::POST, "/revert") => {
            let b = read_body(req, 4096).await?;
            let sha = b.commit.unwrap_or_default();
            let sha = sha.trim();
            if !(7..=40).contains(&sha.len()) || !sha.chars().all(|c| c.is_ascii_hexdigit()) {
                return Err(fail(StatusCode::BAD_REQUEST, "invalid_commit", "valid commit SHA required"));
            }
            // src/ and public/ exactly as they were: files made since then go too (a plain checkout keeps them).
            for dir in ["src", "public"] {
                repo.git(&["restore", "--source", sha, "--staged", "--worktree", "--", dir]);
                if root.join(dir).exists() {
                    repo.git(&["clean", "-fdq", "--", dir]);
                }
            }
            repo.commit(&format!("studio: revert to {}", &sha[..7]));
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
            match install_packages(&root).await {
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
            };
            Ok(json_response(StatusCode::OK, build(st, &root, &conn, mode, overrides).await))
        }

        _ => Err(fail(StatusCode::NOT_FOUND, "not_found", "Unknown workspace route")),
    }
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

/// Finds `npm` next to the bundled Node or on the person's login PATH.
pub(super) fn npm_binary() -> Option<PathBuf> {
    if let Some(node) = node_binary() {
        if let Some(dir) = node.parent() {
            for name in ["npm", "npm.cmd"] {
                let p = dir.join(name);
                if p.is_file() {
                    return Some(p);
                }
            }
        }
    }
    super::agents::find_bin(&["npm"])
}

const INSTALL_TIMEOUT: Duration = Duration::from_secs(180);
const INSTALL_MARKER: &str = ".studio-npm-installing";

/// True when `node_modules` is missing Astro or was left half-installed by an interrupted run.
pub(super) fn needs_install(root: &Path) -> bool {
    let nm = root.join("node_modules");
    !nm.join("astro").join("dist").join("index.js").is_file() || nm.join(INSTALL_MARKER).exists()
}

/// Installs npm packages for a site folder when `node_modules` is missing or interrupted.
pub(super) async fn install_packages(root: &Path) -> Result<String, String> {
    if !root.join("package.json").is_file() {
        return Err("This folder has no package.json.".into());
    }
    let Some(npm) = npm_binary() else {
        return Err("Could not find npm on this computer. Install Node.js or run `npm install` in this folder.".into());
    };
    let nm = root.join("node_modules");
    let marker = nm.join(INSTALL_MARKER);
    // If an earlier install was interrupted mid-extract, wipe the partial node_modules first so npm
    // cannot skip half-unpacked packages (e.g. missing dist/esm/index.js).
    if marker.exists() {
        let _ = fs::remove_dir_all(&nm);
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
    if let Some(npm_dir) = npm.parent().map(|p| p.to_string_lossy().to_string()) {
        if !path_parts.contains(&npm_dir) {
            path_parts.push(npm_dir);
        }
    }
    path_parts.push(super::agents::search_path().to_string());
    let mut cmd = tokio::process::Command::new(&npm);
    cmd.args(["install", "--no-audit", "--no-fund", "--prefer-offline"])
        .current_dir(root)
        .env_clear()
        .env("PATH", path_parts.join(":"))
        .env("HOME", &tmp_home)
        .env("npm_config_cache", &npm_cache)
        .env("NO_COLOR", "1")
        .env("CI", "1")
        .kill_on_drop(true);
    #[cfg(unix)]
    cmd.process_group(0);
    let output = match tokio::time::timeout(INSTALL_TIMEOUT, cmd.output()).await {
        Ok(Ok(o)) => o,
        Ok(Err(e)) => return Err(format!("Could not start npm install: {e}")),
        Err(_) => return Err(format!("npm install took longer than {} seconds.", INSTALL_TIMEOUT.as_secs())),
    };
    let combined = strip_ansi(&format!("{}\n{}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr)));
    let tail: String = {
        let chars: Vec<char> = combined.trim().chars().collect();
        chars[chars.len().saturating_sub(4000)..].iter().collect()
    };
    if !output.status.success() {
        return Err(if tail.is_empty() { "npm install failed.".into() } else { format!("npm install failed:\n{tail}") });
    }
    let _ = fs::remove_file(&marker);
    Ok(tail)
}

#[derive(Default)]
struct BuildOverrides {
    core_url: Option<String>,
    delivery_url: Option<String>,
    site_slug: Option<String>,
}

async fn build(st: &Shared, root: &Path, conn: &Connection, mode: &str, overrides: BuildOverrides) -> Value {
    let _one_at_a_time = st.build_lock.lock().await;
    let started = Instant::now();
    let preview_url = st.preview_url();
    let done = |ok: bool, output: String, err: Option<String>| {
        let mut v = json!({ "ok": ok, "mode": mode, "previewUrl": preview_url, "durationMs": started.elapsed().as_millis() as u64, "output": output });
        if let Some(e) = err {
            v["error"] = json!(e);
        }
        v
    };

    let Some(node) = node_binary() else {
        return done(false, String::new(), Some("Studio could not find its Node runtime.".into()));
    };
    let astro = match (!needs_install(root)).then(|| astro_entry(root)).flatten() {
        Some(a) => a,
        None => {
            if let Err(msg) = install_packages(root).await {
                return done(false, msg.clone(), Some(msg));
            }
            match astro_entry(root) {
                Some(a) => a,
                None => {
                    let msg = "Astro is not installed in this folder after npm install.".to_string();
                    return done(false, msg.clone(), Some(msg));
                }
            }
        }
    };

    let out_dir = root.join(".preview-dist-next");
    let _ = fs::remove_dir_all(&out_dir);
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

    let site_slug = overrides
        .site_slug
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| conn.active_site_slug());
    let delivery_url = overrides
        .delivery_url
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            if conn.kind == ConnectionKind::Core && !core_url.is_empty() {
                Some(format!("{}/__site-delivery/{}/delivery/v1", st.origin(), site_slug))
            } else {
                None
            }
        });

    // Scrubbed: nothing from this computer's environment reaches the site's build.
    let mut cmd = tokio::process::Command::new(&node);
    cmd.arg(&astro)
        .args(["build", "--outDir"])
        .arg(&out_dir)
        .current_dir(root)
        .env_clear()
        .env("PATH", format!("{node_dir}:/usr/bin:/bin"))
        .env("HOME", &tmp_home)
        .env("NODE_ENV", "production")
        .env("ASTRO_TELEMETRY_DISABLED", "1")
        .env("OVERTCMS_URL", &core_url)
        .env("OVERTCMS_SITE", &site_slug)
        .kill_on_drop(true);
    if let Some(delivery) = delivery_url {
        cmd.env("OVERTCMS_DELIVERY_URL", delivery);
    }
    let output = match tokio::time::timeout(BUILD_TIMEOUT, cmd.output()).await {
        Ok(Ok(o)) => o,
        Ok(Err(e)) => return done(false, String::new(), Some(format!("Could not start the build: {e}"))),
        Err(_) => {
            let _ = fs::remove_dir_all(&out_dir);
            return done(false, String::new(), Some(format!("The build took longer than {} seconds.", BUILD_TIMEOUT.as_secs())));
        }
    };
    let combined = format!("{}\n{}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr));
    let combined = strip_ansi(combined.trim());
    let tail: String = {
        let chars: Vec<char> = combined.chars().collect();
        chars[chars.len().saturating_sub(8000)..].iter().collect()
    };
    if !output.status.success() || !out_dir.join("index.html").is_file() {
        let _ = fs::remove_dir_all(&out_dir);
        return done(false, tail, Some("Build failed".into()));
    }
    if let Some(e) = verify_static_output(&out_dir) {
        let _ = fs::remove_dir_all(&out_dir);
        return done(false, e.clone(), Some(e));
    }
    let final_dir = root.join(".preview-dist");
    let old = root.join(format!(".preview-dist-old-{}", started.elapsed().as_nanos()));
    if final_dir.exists() && fs::rename(&final_dir, &old).is_err() {
        let _ = fs::remove_dir_all(&final_dir);
    }
    if let Err(e) = fs::rename(&out_dir, &final_dir) {
        return done(false, tail, Some(format!("Could not swap in the new build: {e}")));
    }
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(5)).await;
        let _ = fs::remove_dir_all(old);
    });
    done(true, tail, None)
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
