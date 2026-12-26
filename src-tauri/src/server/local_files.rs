//! Read-only access to local files on this computer (code, Markdown, text, JSON, CSV, PDF),
//! guarded by an always-on secret path deny-list.

use axum::http::StatusCode;
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
#[cfg(target_os = "macos")]
use std::process::Stdio;
#[cfg(target_os = "macos")]
use std::time::Duration;

const MAX_DISK_BYTES: u64 = 20 * 1024 * 1024;
const MAX_TEXT_DISK_BYTES: u64 = 2 * 1024 * 1024;
const MAX_OUTPUT_BYTES: usize = 120 * 1024;
const MAX_READ_LINES: usize = 800;

pub type LocalFileErr = (StatusCode, &'static str, String);

fn err(status: StatusCode, code: &'static str, msg: impl Into<String>) -> LocalFileErr {
    (status, code, msg.into())
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

/// Expands `~` and validates that the path is absolute and free of NUL bytes.
pub fn expand_user_path(raw: &str) -> Result<PathBuf, LocalFileErr> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err(err(StatusCode::BAD_REQUEST, "invalid_path", "Enter a valid file or folder path."));
    }
    let expanded = if trimmed == "~" {
        home_dir().ok_or_else(|| err(StatusCode::BAD_REQUEST, "invalid_path", "Could not resolve home directory."))?
    } else if let Some(rest) = trimmed.strip_prefix("~/").or_else(|| trimmed.strip_prefix("~\\")) {
        home_dir()
            .ok_or_else(|| err(StatusCode::BAD_REQUEST, "invalid_path", "Could not resolve home directory."))?
            .join(rest)
    } else {
        PathBuf::from(trimmed)
    };
    if !expanded.is_absolute() {
        return Err(err(StatusCode::BAD_REQUEST, "invalid_path", "Local file path must be absolute (e.g. ~/Documents/brief.pdf)."));
    }
    Ok(expanded)
}

fn norm_dir_prefix(dir: &Path) -> String {
    crate::process_guard::strip_windows_verbatim_prefix(dir.to_path_buf())
        .to_string_lossy()
        .replace('\\', "/")
        .to_ascii_lowercase()
        .trim_end_matches('/')
        .to_string()
}

fn matches_prefix(lower_full: &str, prefix: &str, rel: &str) -> bool {
    if prefix.is_empty() {
        return false;
    }
    let blocked = format!("{prefix}{rel}");
    lower_full == blocked || lower_full.starts_with(&format!("{blocked}/"))
}

fn is_denied_secret_path_with_roots(
    path: &Path,
    home: Option<&Path>,
    local_app_data: Option<&Path>,
    app_data: Option<&Path>,
) -> bool {
    let clean_path = crate::process_guard::strip_windows_verbatim_prefix(path.to_path_buf());
    let lower_full = clean_path.to_string_lossy().replace('\\', "/").to_ascii_lowercase();
    let trimmed_full = lower_full.trim_end_matches('/');
    let components: Vec<&str> = trimmed_full.split('/').filter(|s| !s.is_empty()).collect();

    // Sensitive home-relative directories and files
    if let Some(home) = home {
        let home_prefix = norm_dir_prefix(home);
        for rel in [
            "/.ssh",
            "/.aws",
            "/.gnupg",
            "/.kube",
            "/.docker",
            "/.config/gh",
            "/.config/overtcms",
            "/.config/gcloud",
            "/.config/op",
            "/.azure",
            "/.terraform.d",
            "/.vault-token",
            "/.claude/.credentials.json",
            "/.claude.json",
            "/.zsh_sessions",
            "/.bash_sessions",
            "/.codex/auth.json",
            "/.local/share/opencode/auth.json",
            "/.gemini/oauth_creds.json",
            "/library/keychains",
            "/appdata/local/opencode",
            "/appdata/roaming/opencode",
            "/appdata/local/claude",
            "/appdata/roaming/claude",
            "/appdata/local/overtcms",
            "/appdata/roaming/overtcms",
            "/appdata/roaming/gh",
            "/appdata/roaming/gcloud",
        ] {
            if matches_prefix(trimmed_full, &home_prefix, rel) {
                return true;
            }
        }
    }

    // Windows AppData directories for CLI tools and Studio itself
    if let Some(local) = local_app_data {
        let prefix = norm_dir_prefix(local);
        for rel in ["/opencode", "/claude", "/overtcms", "/gh", "/gcloud", "/op"] {
            if matches_prefix(trimmed_full, &prefix, rel) {
                return true;
            }
        }
    }
    if let Some(roaming) = app_data {
        let prefix = norm_dir_prefix(roaming);
        for rel in ["/opencode", "/claude", "/overtcms", "/gh", "/gcloud", "/op", "/azure", "/terraform.d"] {
            if matches_prefix(trimmed_full, &prefix, rel) {
                return true;
            }
        }
    }

    // Check any component for sensitive directories anywhere on disk
    for comp in &components {
        if matches!(*comp, ".ssh" | ".aws" | ".gnupg" | ".kube" | ".azure" | "keychains") {
            return true;
        }
    }

    // Check filename patterns
    if let Some(name) = components.last() {
        if *name == ".env" || *name == ".envrc" || (name.starts_with(".env.") && !matches!(*name, ".env.example" | ".env.sample" | ".env.template")) {
            return true;
        }
        if matches!(
            *name,
            ".netrc" | ".git-credentials" | ".vault-token" | ".pgpass" | ".my.cnf" | ".npmrc" | ".pypirc" | ".terraformrc" | "credentials.tfrc.json"
                | "credentials.json" | ".credentials.json" | "application_default_credentials.json" | "service-account.json" | "id_rsa" | "id_ed25519" | "id_ecdsa" | "id_dsa"
        ) {
            return true;
        }
        // What was typed into a shell or a database prompt, passwords included.
        if name.ends_with("_history") || *name == ".zhistory" {
            return true;
        }
        if name.starts_with("id_rsa.") || name.starts_with("id_ed25519.") || (name.contains("credentials") && name.ends_with(".txt")) {
            return true;
        }
        if name.ends_with(".pem") || name.ends_with(".p12") || name.ends_with(".pfx") || name.ends_with(".key") || name.ends_with(".keystore") {
            return true;
        }
    }

    false
}

/// Hardcoded deny-list for credential, keychain, and secret paths that Studio never reads,
/// regardless of permission mode.
pub fn is_denied_secret_path(path: &Path) -> bool {
    let home = home_dir();
    let local_app_data = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
    let app_data = std::env::var_os("APPDATA").map(PathBuf::from);
    is_denied_secret_path_with_roots(path, home.as_deref(), local_app_data.as_deref(), app_data.as_deref())
}

/// Checks both the raw path and its canonical target against the secret deny-list.
pub fn resolve_safe_local_path(raw: &str) -> Result<PathBuf, LocalFileErr> {
    let expanded = expand_user_path(raw)?;
    if is_denied_secret_path(&expanded) {
        return Err(err(StatusCode::FORBIDDEN, "secret_path_blocked", "Access to credential and secret files is blocked for your safety."));
    }
    let canonical = crate::process_guard::canonicalize_clean(&expanded)
        .map_err(|_| err(StatusCode::NOT_FOUND, "not_found", format!("Path \"{}\" was not found.", expanded.display())))?;
    if is_denied_secret_path(&canonical) {
        return Err(err(StatusCode::FORBIDDEN, "secret_path_blocked", "Access to credential and secret files is blocked for your safety."));
    }
    Ok(canonical)
}

/// True when `target` resolves inside `dir` (after canonicalization).
pub fn is_inside_dir(target: &Path, dir: &Path) -> bool {
    let Ok(ct) = crate::process_guard::canonicalize_clean(target) else { return false };
    let Ok(cd) = crate::process_guard::canonicalize_clean(dir) else { return false };
    crate::process_guard::path_starts_with(&ct, &cd)
}

/// The real path behind `raw`, when it may be read without asking: inside the site folder or one of the
/// paths the person allowed, links and `..` followed on both sides. The error names that real path.
pub fn resolve_allowed_local_path(raw: &str, workspace: Option<&Path>, approved: &[String], full_access: bool) -> Result<PathBuf, (LocalFileErr, Option<PathBuf>)> {
    let canonical = resolve_safe_local_path(raw).map_err(|e| (e, None))?;
    let allowed = full_access
        || workspace.is_some_and(|dir| is_inside_dir(&canonical, dir))
        || approved.iter().filter_map(|p| expand_user_path(p).ok()).any(|p| is_inside_dir(&canonical, &p));
    if allowed {
        return Ok(canonical);
    }
    Err((
        err(StatusCode::FORBIDDEN, "approval_required", "This is outside the site folder. The person has to allow it first."),
        Some(canonical),
    ))
}

/// Reads a local text, code, Markdown, JSON, CSV, or PDF file with line numbers and safe size caps.
pub async fn read_local_file(raw_path: &str, start_line: Option<usize>, end_line: Option<usize>) -> Result<Value, LocalFileErr> {
    let canonical = resolve_safe_local_path(raw_path)?;
    let meta = fs::metadata(&canonical).map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, "io_error", e.to_string()))?;
    if !meta.is_file() {
        return Err(err(StatusCode::BAD_REQUEST, "not_a_file", "Path is a folder, not a file. Use list_local_dir instead."));
    }
    let ext = canonical
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    let (full_text, kind) = if ext == "pdf" {
        if meta.len() > MAX_DISK_BYTES {
            return Err(err(StatusCode::PAYLOAD_TOO_LARGE, "file_too_large", "PDF exceeds the 20 MiB read limit."));
        }
        let text = extract_pdf_text(&canonical).await?;
        (text, "pdf")
    } else {
        if meta.len() > MAX_TEXT_DISK_BYTES {
            return Err(err(StatusCode::PAYLOAD_TOO_LARGE, "file_too_large", "Text file exceeds the 2 MiB read limit."));
        }
        let bytes = fs::read(&canonical).map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, "io_error", e.to_string()))?;
        if bytes.iter().take(8192).any(|&b| b == 0) {
            return Err(err(
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "binary_file",
                "This file appears to be binary. Attach images directly or pass a text, code, or PDF file.",
            ));
        }
        (String::from_utf8_lossy(&bytes).into_owned(), "text")
    };

    let lines: Vec<&str> = full_text.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect();
    let total_lines = lines.len();
    let start = start_line.filter(|&v| v >= 1).unwrap_or(1).min(total_lines.max(1));
    let req_end = end_line.filter(|&v| v >= 1).unwrap_or(total_lines);
    let end = total_lines.min(start.max(req_end.min(start + MAX_READ_LINES - 1)));

    let mut out = String::new();
    let mut actual_end = start.saturating_sub(1);
    let mut truncated = end < total_lines;
    for (idx, line) in lines.iter().enumerate().skip(start - 1).take(end.saturating_sub(start - 1)) {
        let formatted = format!("{}: {}\n", idx + 1, line);
        if out.len() + formatted.len() > MAX_OUTPUT_BYTES {
            truncated = true;
            break;
        }
        out.push_str(&formatted);
        actual_end = idx + 1;
    }

    Ok(json!({
        "path": canonical.to_string_lossy(),
        "kind": kind,
        "bytes": meta.len(),
        "startLine": start,
        "endLine": actual_end.max(start),
        "totalLines": total_lines,
        "truncated": truncated,
        "content": out.trim_end_matches('\n'),
    }))
}

/// Lists non-secret entries in a local directory (skipping `.git` and `node_modules`).
pub fn list_local_dir(raw_path: &str, limit: Option<usize>) -> Result<Value, LocalFileErr> {
    let canonical = resolve_safe_local_path(raw_path)?;
    if !canonical.is_dir() {
        return Err(err(StatusCode::BAD_REQUEST, "not_a_dir", "Path is not a folder."));
    }
    let cap = limit.unwrap_or(100).clamp(1, 200);
    let rd = fs::read_dir(&canonical).map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, "io_error", e.to_string()))?;
    let mut entries: Vec<Value> = Vec::new();
    let mut truncated = false;
    let mut raw_items: Vec<_> = rd.flatten().collect();
    raw_items.sort_by_key(|e| e.file_name().to_string_lossy().to_ascii_lowercase());

    for ent in raw_items {
        let name = ent.file_name().to_string_lossy().to_string();
        if matches!(name.as_str(), ".git" | "node_modules" | ".DS_Store") {
            continue;
        }
        let full = ent.path();
        if is_denied_secret_path(&full) {
            continue;
        }
        let Ok(meta) = ent.metadata() else { continue };
        let kind = if meta.is_dir() { "dir" } else if meta.is_file() { "file" } else { continue };
        if entries.len() >= cap {
            truncated = true;
            break;
        }
        entries.push(json!({
            "name": name,
            "path": full.to_string_lossy(),
            "kind": kind,
            "bytes": if kind == "file" { meta.len() } else { 0 },
        }));
    }

    Ok(json!({
        "path": canonical.to_string_lossy(),
        "entries": entries,
        "truncated": truncated,
    }))
}

async fn extract_pdf_text(path: &Path) -> Result<String, LocalFileErr> {
    #[cfg(target_os = "macos")]
    {
        let script = r#"
ObjC.import('Foundation');
ObjC.import('PDFKit');
const p = $.NSProcessInfo.processInfo.environment.objectForKey('STUDIO_PDF_PATH');
const url = $.NSURL.fileURLWithPath(p);
const doc = $.PDFDocument.alloc.initWithURL(url);
if (!doc || doc.isNil()) {
    throw new Error('Could not open PDF document.');
}
const count = doc.pageCount;
const parts = [];
for (let i = 0; i < count; i++) {
    const page = doc.pageAtIndex(i);
    const s = page ? page.string : null;
    const text = s ? ObjC.unwrap(s) : '';
    if (text && text.trim().length > 0) {
        parts.push('--- Page ' + (i + 1) + ' ---\n' + text.trim());
    }
}
parts.join('\n\n');
"#;
        let mut cmd = tokio::process::Command::new("/usr/bin/osascript");
        cmd.args(["-l", "JavaScript", "-e", script])
            .env("STUDIO_PDF_PATH", path)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        if let Ok(Ok(out)) = tokio::time::timeout(Duration::from_secs(12), cmd.output()).await {
            if out.status.success() {
                let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if !text.is_empty() {
                    return Ok(text);
                }
                return Ok("(PDF opened cleanly, but contains no selectable text — it may be a scanned image.)".into());
            }
        }
    }

    // Pure-Rust fallback for simple uncompressed text PDFs
    let bytes = fs::read(path).map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, "io_error", e.to_string()))?;
    let fallback = extract_uncompressed_pdf_literals(&bytes);
    if !fallback.trim().is_empty() {
        return Ok(fallback);
    }
    Err(err(
        StatusCode::UNPROCESSABLE_ENTITY,
        "pdf_extract_failed",
        "Could not extract text from this PDF.",
    ))
}

fn extract_uncompressed_pdf_literals(bytes: &[u8]) -> String {
    let raw = String::from_utf8_lossy(bytes);
    let mut parts: Vec<String> = Vec::new();
    let chars: Vec<char> = raw.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '(' {
            let mut depth = 1usize;
            let mut buf = String::new();
            i += 1;
            while i < chars.len() && depth > 0 {
                let c = chars[i];
                if c == '\\' && i + 1 < chars.len() {
                    buf.push(chars[i + 1]);
                    i += 2;
                    continue;
                }
                if c == '(' {
                    depth += 1;
                    buf.push(c);
                } else if c == ')' {
                    depth -= 1;
                    if depth > 0 {
                        buf.push(c);
                    }
                } else {
                    buf.push(c);
                }
                i += 1;
            }
            let cleaned = buf.trim();
            if cleaned.len() >= 2 && cleaned.chars().all(|c| !c.is_control() || c == '\n' || c == '\t') {
                parts.push(cleaned.to_string());
            }
        } else {
            i += 1;
        }
    }
    parts.join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_sensitive_secret_paths_and_allows_env_example() {
        assert!(is_denied_secret_path(Path::new("/Users/test/.ssh/id_rsa")));
        assert!(is_denied_secret_path(Path::new("/Users/test/.aws/credentials")));
        assert!(is_denied_secret_path(Path::new("/tmp/project/.env")));
        assert!(is_denied_secret_path(Path::new("/tmp/project/.env.local")));
        assert!(is_denied_secret_path(Path::new("/tmp/project/server.key")));
        assert!(is_denied_secret_path(Path::new("/tmp/project/cert.pem")));
        assert!(is_denied_secret_path(Path::new("/tmp/project/Server-Credentials.txt")));
        assert!(is_denied_secret_path(Path::new("/tmp/project/credentials.json")));

        assert!(!is_denied_secret_path(Path::new("/tmp/project/.env.example")));
        assert!(!is_denied_secret_path(Path::new("/tmp/project/README.md")));
        assert!(!is_denied_secret_path(Path::new("/tmp/project/brand-guidelines.pdf")));
    }

    #[test]
    fn blocks_the_credentials_of_other_tools_and_shell_histories() {
        for p in [
            ".git-credentials", ".envrc", ".vault-token", ".pgpass", ".terraform.d/credentials.tfrc.json", ".azure/msal_token_cache.json",
            ".claude/.credentials.json", ".config/gcloud/application_default_credentials.json", ".zsh_history", ".bash_history", ".psql_history",
            ".local/share/fish/fish_history",
        ] {
            assert!(is_denied_secret_path(&Path::new("/Users/test").join(p)), "{p}");
        }
        let home = home_dir().unwrap();
        for p in [".claude.json", ".codex/auth.json", ".config/gcloud/credentials.db", ".zsh_sessions/a.history"] {
            assert!(is_denied_secret_path(&home.join(p)), "{p}");
        }
        assert!(!is_denied_secret_path(Path::new("/Users/test/site/history.md")));
    }

    #[test]
    fn a_path_outside_the_site_needs_the_persons_yes_whatever_it_is_spelled_like() {
        let base = std::env::temp_dir().join(format!("overtcms-local-access-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        for dir in ["site/src", "site-private", "docs"] {
            fs::create_dir_all(base.join(dir)).unwrap();
        }
        for file in ["site/src/a.md", "site-private/plan.md", "docs/brief.md", "docs/other.md"] {
            fs::write(base.join(file), "text").unwrap();
        }
        let site = base.join("site");
        let at = |p: &str| base.join(p).to_string_lossy().to_string();
        let code = |raw: &str, approved: &[String]| resolve_allowed_local_path(raw, Some(&site), approved, false).map_err(|(e, _)| e.1);
        assert!(code(&at("site/src/a.md"), &[]).is_ok());
        assert!(code(&at("site//src/./a.md"), &[]).is_ok());
        for outside in ["site/../docs/brief.md", "site/src/../../docs/brief.md", "site-private/plan.md", "docs/brief.md"] {
            assert_eq!(code(&at(outside), &[]), Err("approval_required"), "{outside}");
        }
        // The card shows where the path really leads.
        let (_, real) = resolve_allowed_local_path(&at("site/../docs/brief.md"), Some(&site), &[], false).unwrap_err();
        assert_eq!(real, Some(crate::process_guard::canonicalize_clean(base.join("docs/brief.md")).unwrap()));
        // One file allowed is that file, not its folder; a folder allowed is all it holds.
        assert!(code(&at("docs/brief.md"), &[at("docs/brief.md")]).is_ok());
        assert_eq!(code(&at("docs/other.md"), &[at("docs/brief.md")]), Err("approval_required"));
        assert_eq!(code(&at("docs"), &[at("docs/brief.md")]), Err("approval_required"));
        assert!(code(&at("docs/other.md"), &[at("docs")]).is_ok());
        assert_eq!(code(&at("docs/../site-private/plan.md"), &[at("docs")]), Err("approval_required"));
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(base.join("docs"), site.join("linked")).unwrap();
            assert_eq!(code(&at("site/linked/brief.md"), &[]), Err("approval_required"));
        }
        // A secret stays closed even with full access.
        fs::write(site.join(".env"), "A=1").unwrap();
        assert_eq!(resolve_allowed_local_path(&at("site/.env"), Some(&site), &[], true).unwrap_err().0 .1, "secret_path_blocked");
        let _ = fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn reads_text_file_with_line_ranges_and_blocks_symlink_to_secret() {
        let base = std::env::temp_dir().join(format!("overtcms-local-files-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();
        let brief = base.join("brief.md");
        fs::write(&brief, "Line 1\nLine 2\nLine 3\nLine 4").unwrap();
        let secret = base.join(".env");
        fs::write(&secret, "SECRET_KEY=topsecret").unwrap();

        let read_ok = read_local_file(&brief.to_string_lossy(), Some(2), Some(3)).await.expect("read brief");
        assert_eq!(read_ok["startLine"], 2);
        assert_eq!(read_ok["endLine"], 3);
        assert_eq!(read_ok["totalLines"], 4);
        assert_eq!(read_ok["content"], "2: Line 2\n3: Line 3");

        let denied = read_local_file(&secret.to_string_lossy(), None, None).await.expect_err("must block .env");
        assert_eq!(denied.0, StatusCode::FORBIDDEN);

        #[cfg(unix)]
        {
            let link = base.join("innocent.txt");
            std::os::unix::fs::symlink(&secret, &link).unwrap();
            let sym_denied = read_local_file(&link.to_string_lossy(), None, None).await.expect_err("must block symlink to .env");
            assert_eq!(sym_denied.0, StatusCode::FORBIDDEN);
        }

        let listed = list_local_dir(&base.to_string_lossy(), None).expect("list dir");
        let names: Vec<&str> = listed["entries"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|e| e.get("name").and_then(Value::as_str))
            .collect();
        assert!(names.contains(&"brief.md"));
        assert!(!names.contains(&".env"));

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn blocks_windows_appdata_and_verbatim_secret_paths() {
        let win_home = Path::new(r"C:\Users\Dev");
        let local_app = Path::new(r"C:\Users\Dev\AppData\Local");
        let roaming_app = Path::new(r"C:\Users\Dev\AppData\Roaming");

        for secret in [
            r"\\?\C:\Users\Dev\.ssh\id_rsa",
            r"\\?\C:\Users\Dev\AppData\Local\opencode\auth.json",
            r"C:\Users\Dev\AppData\Local\opencode\auth.json",
            r"C:\Users\Dev\AppData\Roaming\opencode\config.json",
            r"C:\Users\Dev\AppData\Roaming\claude\credentials.json",
            r"C:\Users\Dev\AppData\Local\overtcms\core\credentials.json",
            r"\\?\C:\Sites\Demo\.env",
            r"\\?\UNC\server\share\.env.production",
        ] {
            assert!(
                is_denied_secret_path_with_roots(Path::new(secret), Some(win_home), Some(local_app), Some(roaming_app)),
                "expected secret path blocked: {secret}"
            );
        }
        assert!(!is_denied_secret_path_with_roots(
            Path::new(r"\\?\C:\Users\Dev\Documents\brief.md"),
            Some(win_home),
            Some(local_app),
            Some(roaming_app),
        ));
    }

    #[tokio::test]
    async fn read_local_file_strips_crlf_line_endings() {
        let base = std::env::temp_dir().join(format!("overtcms-local-crlf-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();
        let file = base.join("notes.txt");
        fs::write(&file, "Alpha\r\nBeta\r\nGamma\r\n").unwrap();

        let res = read_local_file(&file.to_string_lossy(), Some(1), Some(3)).await.expect("read crlf");
        assert_eq!(res["content"], "1: Alpha\n2: Beta\n3: Gamma");

        let _ = fs::remove_dir_all(&base);
    }
}
