//! Support diagnostics export and lightweight background host-resource monitoring.
//!
//! Exports a redacted `.zip` archive to the user's Downloads folder (revealed in Finder) containing
//! Studio metadata, rotated local Core logs, recent dev-server logs, and process/disk telemetry
//! with all tokens, keys, and credentials stripped.

use super::{error, json_response};
use crate::process_guard;
use crate::state::Shared;
use axum::http::StatusCode;
use axum::response::Response;
use serde_json::json;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::Manager;
use tauri_plugin_opener::OpenerExt;

/// Redacts tokens, API keys, passwords, sign-in headers, and the secrets in addresses from diagnostic
/// text, whether they stand in plain text, in quotes, in JSON or in JSON inside a string.
pub fn redact_text(input: &str) -> String {
    static PATTERNS: std::sync::OnceLock<Vec<(regex::Regex, &str)>> = std::sync::OnceLock::new();
    let patterns = PATTERNS.get_or_init(|| {
        [
            (r"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|\z)", "[REDACTED]"),
            (r"(?i)\b((?:proxy-)?authorization|(?:set-)?cookie):[^\r\n]+", "$1: [REDACTED]"),
            // name=value, "name": "value", \"name\": \"value\", name='value'.
            (
                r#"(?i)([\w-]*(?:api[_-]?key|access[_-]?key|private[_-]?key|secret|token|passw(?:or)?d|passphrase|credential|authorization|cookie)[\w-]*(?:\\*["'])?\s*[:=]\s*)(?:\\+"[^"\\]*\\+"|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s&,;"'}\]]+)"#,
                "${1}[REDACTED]",
            ),
            (r"(?i)\b(bearer|basic)\s+[A-Za-z0-9._~\-+/=]{8,}", "$1 [REDACTED]"),
            (r#"(?i)\b([a-z][a-z0-9+.\-]*://)[^/\s@"'<>]+@"#, "$1[REDACTED]@"),
            (r#"(?i)([?&](?:key|code|state|sig|signature|auth|jwt|session|t)=)[^&\s"'#<>\\]+"#, "$1[REDACTED]"),
            (
                r"\b(sk[-_][A-Za-z0-9_\-]{12,}|AIza[0-9A-Za-z_\-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[a-z]-[A-Za-z0-9\-]{10,}|AKIA[0-9A-Z]{16}|ovc_[A-Za-z0-9_\-]{12,}|eyJ[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]*)",
                "[REDACTED]",
            ),
        ]
        .into_iter()
        .map(|(pat, with)| (regex::Regex::new(pat).expect("a redaction pattern"), with))
        .collect()
    });
    patterns.iter().fold(input.to_string(), |text, (re, with)| re.replace_all(&text, *with).into_owned())
}

/// The last `max` bytes of `text`, from the start of a character.
pub fn tail(text: &str, max: usize) -> &str {
    let mut from = text.len().saturating_sub(max);
    while !text.is_char_boundary(from) {
        from += 1;
    }
    &text[from..]
}

/// `GET /desktop-api/v1/resources`: current host memory pressure, disk free space, and child RSS.
pub fn resources(st: &Shared) -> Response {
    let res = process_guard::sample_host_resources(&st.config_dir, &st.sites_root_dir());
    json_response(StatusCode::OK, json!(res))
}

/// `POST /desktop-api/v1/diagnostics/export`: writes a redacted support zip to Downloads and reveals it.
pub async fn export_bundle(st: &Shared) -> Response {
    match export(st).await {
        Ok(path) => json_response(
            StatusCode::OK,
            json!({
                "ok": true,
                "path": path.to_string_lossy(),
                "fileName": path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(),
            }),
        ),
        Err(msg) => error(StatusCode::INTERNAL_SERVER_ERROR, "diagnostics_export_failed", &msg),
    }
}

/// Writes the archive and shows it in Finder.
pub async fn export(st: &Shared) -> Result<PathBuf, String> {
    let st2 = st.clone();
    let path = tokio::task::spawn_blocking(move || build_bundle(&st2)).await.map_err(|e| e.to_string())??;
    let _ = st.app.opener().reveal_item_in_dir(&path);
    Ok(path)
}

fn build_bundle(st: &Shared) -> Result<PathBuf, String> {
    let downloads = st
        .app
        .path()
        .download_dir()
        .unwrap_or_else(|_| st.config_dir.clone());
    fs::create_dir_all(&downloads).map_err(|e| format!("Could not access Downloads folder: {e}"))?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let zip_path = downloads.join(format!("overtcms-studio-diagnostics-{stamp}.zip"));
    let file = fs::File::create(&zip_path).map_err(|e| format!("Could not create archive: {e}"))?;
    let mut zip = zip::ZipWriter::new(file);
    let opts = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);

    let resources = process_guard::sample_host_resources(&st.config_dir, &st.sites_root_dir());
    let active = st.active();
    let summary = json!({
        "studioVersion": st.version,
        "os": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "rosettaTranslated": resources.rosetta_translated,
        "activeConnectionKind": active.as_ref().map(|c| format!("{:?}", c.kind)),
        "builtinLocalCore": active.as_ref().is_some_and(|c| c.builtin),
        "hasWorkspaceFolder": active.as_ref().and_then(|c| c.active_workspace_dir()).is_some(),
        "updateStatus": st.updates.snapshot().status,
        "resources": resources,
    });
    let summary_bytes = serde_json::to_string_pretty(&summary).unwrap_or_default();
    zip.start_file("summary.json", opts).map_err(|e| e.to_string())?;
    zip.write_all(summary_bytes.as_bytes()).map_err(|e| e.to_string())?;

    // Include rotated local Core logs (redacted).
    let logs_dir = st.config_dir.join("logs");
    for name in ["core.log", "core.log.1"] {
        let p = logs_dir.join(name);
        if let Ok(raw) = read_tail(&p, 512 * 1024) {
            let clean = redact_text(&raw);
            zip.start_file(format!("logs/{name}"), opts).map_err(|e| e.to_string())?;
            zip.write_all(clean.as_bytes()).map_err(|e| e.to_string())?;
        }
    }

    // Recent in-memory Core log ring buffer.
    let core_recent = st.local_core.recent_logs();
    if !core_recent.is_empty() {
        let clean = redact_text(&core_recent.join("\n"));
        zip.start_file("logs/core-recent.txt", opts).map_err(|e| e.to_string())?;
        zip.write_all(clean.as_bytes()).map_err(|e| e.to_string())?;
    }

    // Recent dev server logs.
    let dev_logs = st.dev.recent_logs();
    if !dev_logs.is_empty() {
        let clean = redact_text(&dev_logs);
        zip.start_file("logs/devserver-recent.txt", opts).map_err(|e| e.to_string())?;
        zip.write_all(clean.as_bytes()).map_err(|e| e.to_string())?;
    }

    zip.finish().map_err(|e| e.to_string())?;
    Ok(zip_path)
}

fn read_tail(path: &Path, max_bytes: usize) -> std::io::Result<String> {
    let text = String::from_utf8_lossy(&fs::read(path)?).into_owned();
    if text.len() <= max_bytes {
        return Ok(text);
    }
    // A line cut in half may hold a secret without the name that gives it away.
    Ok(tail(&text, max_bytes).split_once('\n').map(|(_, rest)| rest.to_string()).unwrap_or_default())
}

/// Spawns a lightweight background watchdog that emits SSE warnings under critical memory pressure
/// or very low disk space (stays silent when idle with no active site or agent work).
pub fn spawn_watchdog(st: Shared) {
    tauri::async_runtime::spawn(async move {
        let mut last_mem_warn: Option<std::time::Instant> = None;
        let mut last_disk_warn: Option<std::time::Instant> = None;
        loop {
            tokio::time::sleep(Duration::from_secs(20)).await;
            let active = st.has_active_work() || st.dev.is_running();
            if !active {
                continue;
            }
            let res = process_guard::sample_host_resources(&st.config_dir, &st.sites_root_dir());
            let now = std::time::Instant::now();
            if res.memory_pressure_level >= 4
                && last_mem_warn.is_none_or(|t| now.duration_since(t) > Duration::from_secs(180))
            {
                last_mem_warn = Some(now);
                let _ = st.events.send(json!({
                    "type": "resource-warning",
                    "kind": "memory",
                    "message": "Your computer is running low on memory. Closing unused preview tabs or apps can keep Studio responsive.",
                    "resources": res,
                }));
            }
            if res.disk_low
                && last_disk_warn.is_none_or(|t| now.duration_since(t) > Duration::from_secs(300))
            {
                last_disk_warn = Some(now);
                let _ = st.events.send(json!({
                    "type": "resource-warning",
                    "kind": "disk",
                    "message": format!("Disk space is running low ({:.1} GB free). Free up space before building or publishing.", res.disk_free_gb),
                    "resources": res,
                }));
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_secrets_from_logs() {
        let raw = "Authorization: Bearer supersecrettoken12345\napi_key=sk-ant-1234567890abcdef";
        let clean = redact_text(raw);
        assert!(!clean.contains("supersecrettoken12345"));
        assert!(!clean.contains("sk-ant-1234567890abcdef"));
        assert!(clean.contains("[REDACTED]"));
    }

    #[test]
    fn no_secret_survives_whatever_it_is_wrapped_in() {
        let secret = "Zq8vTr2LpX";
        for line in [
            format!("password={secret}"),
            format!("api_key: {secret}"),
            format!("token=\"{secret}\""),
            format!("client_secret='{secret} with spaces'"),
            format!(r#"{{"password":"{secret}","ok":1}}"#),
            format!(r#"{{"accessToken" : "{secret}"}}"#),
            format!(r#"{{"headers":{{"Authorization":"Basic {secret}=="}}}}"#),
            format!(r#"body="{{\"password\":\"{secret}\"}}""#),
            format!("Authorization: Basic {secret}=="),
            format!("Cookie: a=1; session={secret}"),
            format!("sent Bearer {secret}abc"),
            format!("https://ada:{secret}@git.example.com/repo.git"),
            format!("https://{secret}@example.com"),
            format!("GET /__desktop/enter?t={secret} HTTP/1.1"),
            format!("/callback?code={secret}&state={secret}"),
            format!("-----BEGIN PRIVATE KEY-----\n{secret}\n-----END PRIVATE KEY-----"),
            format!("eyJhbGciOiJ.{secret}aaaa.{secret}"),
        ] {
            let clean = redact_text(&line);
            assert!(!clean.contains(secret), "{line} -> {clean}");
            assert!(clean.contains("[REDACTED]"));
        }
        for plain in ["GET /about 200 in 12ms", "https://example.com/a?page=2", "Loaded 3 entries", "mail ada@example.com"] {
            assert_eq!(redact_text(plain), plain);
        }
    }

    #[test]
    fn a_tail_starts_on_a_whole_character() {
        let text = "a€€€";
        for max in 0..=text.len() + 2 {
            assert!(text.ends_with(tail(text, max)));
            assert!(tail(text, max).len() <= max);
        }
    }
}
