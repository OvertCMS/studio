//! Syncing a site on this computer with OvertCMS Cloud: the local half.
//!
//! Studio (`src/lib/sync/`) runs a sync as a three-way comparison: the files here, Cloud's files,
//! and what both had at the last sync (the "base", kept in the link). This module answers for this
//! computer, with the same path rules, limits and Undo history as the rest of the site's folder
//! (`workspace.rs`):
//!
//! - `GET  /workspace-api/v1/sync/manifest`   every file of the site, with its SHA-256
//! - `GET  /workspace-api/v1/sync/raw?path=`  one file's bytes, to send to Cloud
//! - `POST /workspace-api/v1/sync/remote`     Cloud's copy of the site (its export, a .zip): unpacked
//!                                            to a temporary folder, answered with its files' SHA-256
//! - `POST /workspace-api/v1/sync/pull`       take files from that copy (and remove others), as one
//!                                            Undo step
//! - `GET|PUT|DELETE /desktop-api/v1/cloud-link`  which Cloud project and site this folder syncs
//!                                            with, and the base; kept in the app's settings folder
//!
//! Nothing here talks to Cloud: Studio does, through `/cloud-api` and the person's Cloud session.

use super::snapshots::{respell, spelled, write_atomic, Owner, Snapshots};
use super::workspace::{check_quota, fail, is_local_doc_path, safe_path, validate_source, validate_writable, verify_static_output, walk_files, Fail, MAX_FILE_BYTES, PUBLISH_DIST};
use super::{error, json_response};
use crate::settings::Connection;
use crate::state::Shared;
use axum::body::Body;
use axum::http::{header, HeaderValue, Method, Request, StatusCode};
use axum::response::Response;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

/// Cloud's copy of a site arrives as its export; a site's code is far smaller than this.
pub(super) const MAX_REMOTE_ZIP: usize = 64 * 1024 * 1024;
/// Maximum compiled static site zip size accepted by OvertCMS Cloud (`/workspace/publish-static`).
const MAX_DIST_ZIP: usize = 25 * 1024 * 1024;
/// The link holds the base (a path and a SHA-256 per file): a few hundred files at most.
const MAX_LINK_BYTES: usize = 4 * 1024 * 1024;

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(ring::digest::digest(&ring::digest::SHA256, bytes))
}

/// Text Cloud takes as a source file: UTF-8 without NUL bytes.
fn is_text(bytes: &[u8]) -> bool {
    !bytes.contains(&0) && std::str::from_utf8(bytes).is_ok()
}

fn describe(root: &Path, files: Vec<super::workspace::FileEntry>) -> Vec<Value> {
    files
        .into_iter()
        .filter_map(|f| {
            let bytes = fs::read(root.join(&f.path)).ok()?;
            Some(json!({ "path": f.path, "bytes": bytes.len(), "sha256": sha256_hex(&bytes), "binary": !is_text(&bytes) }))
        })
        .collect()
}

/// The temporary folder for Cloud's copy (one at a time: a new one replaces the last).
fn remote_dir(st: &Shared) -> PathBuf {
    std::env::temp_dir().join(format!("overtcms-studio-sync-{}", st.port()))
}

fn snapshot_path(st: &Shared, id: &str) -> Result<PathBuf, Fail> {
    if id.len() != 16 || !id.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(fail(StatusCode::BAD_REQUEST, "invalid_snapshot", "Compare with Cloud again first."));
    }
    let dir = remote_dir(st).join(id);
    if dir.is_dir() {
        Ok(dir)
    } else {
        Err(fail(StatusCode::GONE, "snapshot_expired", "Cloud's copy is no longer here. Compare with Cloud again."))
    }
}

fn is_case_insensitive(dir: &Path) -> bool {
    use rand::RngCore;
    let mut b = [0u8; 8];
    rand::thread_rng().fill_bytes(&mut b);
    let token = hex::encode(b);
    let probe = dir.join(format!(".overtcms-case-{token}"));
    let upper = dir.join(format!(".OVERTCMS-CASE-{token}"));
    if fs::write(&probe, b"").is_err() {
        return false;
    }
    let insensitive = upper.exists();
    let _ = crate::process_guard::remove_file_retry(&probe);
    insensitive
}

fn has_unsafe_ntfs_segment(rel: &Path) -> bool {
    rel.components().any(|c| {
        let seg = c.as_os_str().to_string_lossy();
        crate::process_guard::is_windows_reserved_name(&seg)
            || seg.split('.').next().is_some_and(|stem| crate::process_guard::is_windows_reserved_name(stem.trim_end_matches(' ')))
            || crate::process_guard::has_invalid_ntfs_chars(&seg)
            || seg.ends_with('.')
            || seg.ends_with(' ')
    })
}

/// Unpacks a site's export. Entries that would leave the folder, links, hidden and build folders
/// are skipped; a single top folder (`my-site/…`) is taken off.
pub(super) fn unpack(zip_bytes: &[u8], dest: &Path) -> Result<(), String> {
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(zip_bytes)).map_err(|e| format!("Cloud's copy is not a readable .zip: {e}"))?;
    let mut names: Vec<(usize, PathBuf)> = vec![];
    for i in 0..archive.len() {
        let f = archive.by_index(i).map_err(|e| e.to_string())?;
        let is_link = f.unix_mode().is_some_and(|m| m & 0o170000 == 0o120000);
        if f.is_dir() || is_link {
            continue;
        }
        let Ok(raw_name) = f.name() else { continue };
        if raw_name.contains('\0') || raw_name.starts_with('/') || raw_name.starts_with('\\') {
            continue;
        }
        let norm = raw_name.replace('\\', "/");
        let parts: Vec<&str> = norm.split('/').filter(|s| !s.is_empty() && *s != ".").collect();
        if parts.is_empty() || parts.iter().any(|s| *s == "..") {
            continue;
        }
        if parts[0].as_bytes().get(1) == Some(&b':') && parts[0].as_bytes()[0].is_ascii_alphabetic() {
            continue;
        }
        let mut p = PathBuf::new();
        for part in parts {
            p.push(part);
        }
        names.push((i, p));
    }
    // One folder around everything: strip it.
    let top = names.first().and_then(|(_, p)| p.components().next()).map(|c| c.as_os_str().to_owned());
    let strip = top.filter(|t| names.len() > 0 && names.iter().all(|(_, p)| p.components().count() > 1 && p.components().next().map(|c| c.as_os_str()) == Some(t.as_os_str())));
    let mut entries: Vec<(usize, PathBuf)> = vec![];
    let mut seen: HashMap<String, String> = HashMap::new();
    let mut collision: Option<(String, String)> = None;
    for (i, p) in names {
        let rel: PathBuf = match &strip {
            Some(t) => p.strip_prefix(t).map(Path::to_path_buf).unwrap_or(p),
            None => p,
        };
        let skip = rel.components().any(|c| {
            let s = c.as_os_str().to_string_lossy();
            s.starts_with('.') || ["node_modules", "dist"].contains(&s.as_ref())
        });
        if skip || rel.as_os_str().is_empty() {
            continue;
        }
        let rel_str = crate::process_guard::to_slash_rel(&rel);
        if has_unsafe_ntfs_segment(&rel) {
            return Err(format!("Cloud's copy contains a file name this computer cannot store ({rel_str})."));
        }
        let low = rel_str.to_lowercase();
        if let Some(prev) = seen.insert(low, rel_str.clone()) {
            if prev != rel_str && collision.is_none() {
                collision = Some((prev, rel_str));
            }
        }
        entries.push((i, rel));
    }
    if let Some((a, b)) = collision {
        let created_dest = !dest.exists();
        if fs::create_dir_all(dest).is_ok() {
            let insensitive = is_case_insensitive(dest);
            if insensitive {
                if created_dest {
                    let _ = crate::process_guard::remove_dir_all_retry(dest);
                }
                return Err(format!("Cloud's copy has two files whose names differ only in letter case ({a} and {b}), which this computer's file system cannot keep separate."));
            }
        }
    }
    let mut total = 0usize;
    for (i, rel) in entries {
        let mut f = archive.by_index(i).map_err(|e| e.to_string())?;
        let mut buf = Vec::with_capacity(f.size().min(MAX_FILE_BYTES as u64 * 4) as usize);
        f.by_ref().take(MAX_REMOTE_ZIP as u64).read_to_end(&mut buf).map_err(|e| e.to_string())?;
        total += buf.len();
        if total > MAX_REMOTE_ZIP {
            return Err("Cloud's copy of the site is too large to compare here.".into());
        }
        let out = dest.join(&rel);
        if let Some(d) = out.parent() {
            fs::create_dir_all(d).map_err(|e| e.to_string())?;
        }
        fs::write(&out, &buf).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct PullBody {
    snapshot: String,
    #[serde(default)]
    paths: Vec<String>,
    #[serde(default)]
    remove: Vec<String>,
    #[serde(default)]
    message: Option<String>,
    /// What each file here was (its SHA-256) when the two sides were compared; null for none.
    /// A file that is something else by now was edited since, and is left as it is.
    #[serde(default)]
    expected: std::collections::HashMap<String, Option<String>>,
}

const EDITED_SINCE: &str = "It was edited here after the comparison, so your version was kept. Publish again to compare.";

fn edited_since(root: &Path, full: &Path, clean: &str, path: &str, expected: &std::collections::HashMap<String, Option<String>>) -> bool {
    expected.get(path).is_some_and(|want| match want {
        Some(hash) => fs::read(full).ok().map(|b| sha256_hex(&b)) != Some(hash.clone()),
        None => spelled(root, clean).is_some() || fs::symlink_metadata(full).is_ok(),
    })
}

const NOT_REPLACED: &str = "Its renamed version could not be taken from Cloud, so this one was kept.";

/// Replaces a file whole or not at all, so a write that fails leaves the one that was there.
fn replace(full: &Path, data: &[u8]) -> std::io::Result<()> {
    #[cfg(unix)]
    let mode = {
        use std::os::unix::fs::PermissionsExt;
        fs::metadata(full).map(|m| m.permissions().mode() & 0o777).unwrap_or(0o644)
    };
    #[cfg(not(unix))]
    let mode = 0o644;
    write_atomic(full, data, mode)
}

/// Takes the files asked for from Cloud's copy, and removes the others asked for. What could not be
/// done is skipped, with the reason.
fn pull(root: &Path, snap: &Path, body: &PullBody) -> (Vec<String>, Vec<String>, Vec<Value>) {
    let (mut written, mut removed, mut skipped) = (vec![], vec![], vec![]);
    // Where the disk does not tell cases apart, `header.astro` to take and `Header.astro` to remove
    // are one file: a rename. Told before anything is written, by the new name: the old one.
    let renamed: HashMap<&str, &str> = body
        .paths
        .iter()
        .filter_map(|p| {
            let (_, clean) = safe_path(root, p).ok()?;
            let old = spelled(root, &clean).filter(|old| *old != clean)?;
            let gone = body.remove.iter().find(|r| safe_path(root, r).is_ok_and(|(_, r)| r == old))?;
            Some((p.as_str(), gone.as_str()))
        })
        .collect();
    for p in &body.paths {
        let step = (|| -> Result<String, String> {
            let (full, clean) = safe_path(root, p).map_err(|e| e.2)?;
            if let Some(e) = validate_writable(&clean) {
                return Err(e);
            }
            let old = renamed.get(p.as_str()).copied();
            let check_clean = old.and_then(|o| safe_path(root, o).ok().map(|(_, c)| c)).unwrap_or_else(|| clean.clone());
            if edited_since(root, &full, &check_clean, old.unwrap_or(p), &body.expected) {
                return Err(EDITED_SINCE.into());
            }
            let data = fs::read(snap.join(&clean)).map_err(|_| "Cloud's copy has no such file.".to_string())?;
            if data.len() > MAX_FILE_BYTES * 4 {
                return Err("The file is too large.".into());
            }
            if is_text(&data) {
                if let Some(e) = validate_source(&clean, &String::from_utf8_lossy(&data)) {
                    return Err(e);
                }
            }
            if let Some(e) = check_quota(root, &clean, data.len() as u64) {
                return Err(e);
            }
            if let Some(d) = full.parent() {
                fs::create_dir_all(d).map_err(|e| e.to_string())?;
            }
            replace(&full, &data).map_err(|e| e.to_string())?;
            if old.is_some() {
                respell(root, &clean).map_err(|e| e.to_string())?;
            }
            Ok(clean)
        })();
        let old = renamed.get(p.as_str());
        match step {
            Ok(c) => {
                written.push(c);
                removed.extend(old.map(|o| o.to_string()));
            }
            Err(reason) => {
                skipped.push(json!({ "path": p, "reason": reason }));
                skipped.extend(old.map(|o| json!({ "path": o, "reason": NOT_REPLACED })));
            }
        }
    }
    for p in body.remove.iter().filter(|p| !renamed.values().any(|old| old == p)) {
        let step = (|| -> Result<String, String> {
            let (full, clean) = safe_path(root, p).map_err(|e| e.2)?;
            if let Some(e) = validate_writable(&clean) {
                return Err(e);
            }
            if edited_since(root, &full, &clean, p, &body.expected) {
                return Err(EDITED_SINCE.into());
            }
            if full.is_file() {
                crate::process_guard::remove_file_retry(&full).map_err(|e| e.to_string())?;
            }
            Ok(clean)
        })();
        match step {
            Ok(c) => removed.push(c),
            Err(reason) => skipped.push(json!({ "path": p, "reason": reason })),
        }
    }
    (written, removed, skipped)
}

pub async fn workspace(st: &Shared, root: &Path, repo: &Snapshots, method: &Method, rest: &str, req: Request<Body>) -> Result<Response, Fail> {
    match (method.clone(), rest) {
        (Method::GET, "manifest") => {
            let syncable: Vec<_> = walk_files(root, root).into_iter().filter(|f| !is_local_doc_path(&f.path)).collect();
            Ok(json_response(StatusCode::OK, json!({ "files": describe(root, syncable) })))
        }

        (Method::GET, "raw") => {
            let q: std::collections::HashMap<String, String> = req.uri().query().map(|q| url::form_urlencoded::parse(q.as_bytes()).into_owned().collect()).unwrap_or_default();
            let (full, clean) = safe_path(root, q.get("path").map(String::as_str).unwrap_or(""))?;
            if !full.is_file() {
                return Err(fail(StatusCode::NOT_FOUND, "file_not_found", format!("File \"{clean}\" does not exist.")));
            }
            let bytes = fs::read(&full).map_err(|e| fail(StatusCode::INTERNAL_SERVER_ERROR, "workspace_error", e.to_string()))?;
            let mut res = Response::new(Body::from(bytes));
            res.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/octet-stream"));
            res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            Ok(res)
        }

        (Method::POST, "remote") => {
            let bytes = axum::body::to_bytes(req.into_body(), MAX_REMOTE_ZIP).await.map_err(|_| fail(StatusCode::PAYLOAD_TOO_LARGE, "too_large", "Cloud's copy of the site is too large."))?;
            let base = remote_dir(st);
            fs::create_dir_all(&base).map_err(|e| fail(StatusCode::INTERNAL_SERVER_ERROR, "workspace_error", e.to_string()))?;
            // Prune older snapshots while keeping the most recent ones intact so concurrent sync checks
            // (e.g. Cloud pill + sync modal) never delete each other's unpacked snapshot.
            if let Ok(rd) = fs::read_dir(&base) {
                let mut snaps: Vec<(std::time::SystemTime, PathBuf)> = rd
                    .flatten()
                    .map(|e| e.path())
                    .filter(|p| p.is_dir())
                    .map(|p| (p.metadata().and_then(|m| m.modified()).unwrap_or(std::time::UNIX_EPOCH), p))
                    .collect();
                snaps.sort_by(|a, b| b.0.cmp(&a.0));
                let cutoff = std::time::SystemTime::now().checked_sub(std::time::Duration::from_secs(600)).unwrap_or(std::time::UNIX_EPOCH);
                for (idx, (_mtime, p)) in snaps.into_iter().enumerate() {
                    if idx >= 4 || _mtime < cutoff {
                        let _ = crate::process_guard::remove_dir_all_retry(&p);
                    }
                }
            }
            let id = {
                use rand::RngCore;
                let mut b = [0u8; 8];
                rand::thread_rng().fill_bytes(&mut b);
                hex::encode(b)
            };
            let dir = base.join(&id);
            fs::create_dir_all(&dir).map_err(|e| fail(StatusCode::INTERNAL_SERVER_ERROR, "workspace_error", e.to_string()))?;
            let (zip, d) = (bytes.to_vec(), dir.clone());
            tokio::task::spawn_blocking(move || unpack(&zip, &d))
                .await
                .map_err(|e| fail(StatusCode::INTERNAL_SERVER_ERROR, "workspace_error", e.to_string()))?
                .map_err(|e| fail(StatusCode::UNPROCESSABLE_ENTITY, "remote_unreadable", e))?;
            let files = describe(&dir, walk_files(&dir, &dir));
            Ok(json_response(StatusCode::OK, json!({ "snapshot": id, "files": files })))
        }

        (Method::POST, "pull") => {
            let bytes = axum::body::to_bytes(req.into_body(), 1024 * 1024).await.map_err(|_| fail(StatusCode::PAYLOAD_TOO_LARGE, "body_too_large", "Request body too large"))?;
            let body: PullBody = serde_json::from_slice(&bytes).map_err(|e| fail(StatusCode::BAD_REQUEST, "invalid_json", e.to_string()))?;
            let snap = snapshot_path(st, &body.snapshot)?;
            let message = body.message.clone().filter(|m| !m.trim().is_empty()).unwrap_or_else(|| "studio: sync from OvertCMS Cloud".into());
            let paths: Vec<String> = body.paths.iter().chain(&body.remove).filter_map(|p| safe_path(root, p).ok()).map(|(_, clean)| clean).collect();
            // What is here now is an Undo step of its own, so nothing unsaved is lost to Cloud's copy.
            // When that cannot be saved, nothing is pulled.
            let ((written, removed, skipped), prev, head) = repo.change(&paths, Owner::User, "studio: before sync from OvertCMS Cloud", &message, || Ok(pull(root, &snap, &body)))?;
            let (prev, head) = if written.is_empty() && removed.is_empty() { (String::new(), String::new()) } else { (prev, head) };
            Ok(json_response(StatusCode::OK, json!({ "written": written, "removed": removed, "skipped": skipped, "commit": head, "prevCommit": prev })))
        }

        (Method::POST, "pack-dist") => {
            // Not while a build is swapping the folder.
            let _one_at_a_time = st.build_lock.lock().await;
            let dist = root.join(PUBLISH_DIST);
            if !dist.join("index.html").is_file() {
                return Err(fail(StatusCode::CONFLICT, "no_build", "Build the site first before publishing to Cloud."));
            }
            if let Some(msg) = verify_static_output(&dist) {
                return Err(fail(StatusCode::UNPROCESSABLE_ENTITY, "invalid_static_output", msg));
            }
            let d = dist.clone();
            let zip_bytes = tokio::task::spawn_blocking(move || pack_dist_zip(&d))
                .await
                .map_err(|e| fail(StatusCode::INTERNAL_SERVER_ERROR, "pack_failed", e.to_string()))?
                .map_err(|e| fail(StatusCode::UNPROCESSABLE_ENTITY, "pack_failed", e))?;
            if zip_bytes.len() > MAX_DIST_ZIP {
                return Err(fail(StatusCode::PAYLOAD_TOO_LARGE, "bundle_too_large", "The built site exceeds the 25 MiB upload limit."));
            }
            let mut res = Response::new(Body::from(zip_bytes));
            res.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/zip"));
            res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            Ok(res)
        }

        (Method::POST, "backup-content") => {
            let bytes = axum::body::to_bytes(req.into_body(), 32 * 1024 * 1024)
                .await
                .map_err(|_| fail(StatusCode::PAYLOAD_TOO_LARGE, "too_large", "Backup archive is too large."))?;
            let conn_id = st
                .active()
                .map(|c| c.id.chars().filter(|ch| ch.is_ascii_alphanumeric() || *ch == '-' || *ch == '_').collect::<String>())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "local".into());
            let slug = st.active().map(|c| c.active_site_slug()).unwrap_or_else(|| "default".into());
            let safe_slug: String = slug.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_').collect();
            let prefix = if safe_slug.is_empty() { "default".to_string() } else { safe_slug };
            // Isolate backups per connection + site folder so `default` never prunes `default-shop`.
            let dir = st.config_dir.join("backups").join(&conn_id).join(&prefix);
            fs::create_dir_all(&dir).map_err(|e| fail(StatusCode::INTERNAL_SERVER_ERROR, "backup_failed", e.to_string()))?;
            let ts = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
            let file = dir.join(format!("{ts}.ndjson"));
            fs::write(&file, &bytes).map_err(|e| fail(StatusCode::INTERNAL_SERVER_ERROR, "backup_failed", e.to_string()))?;
            // Keep only the latest 10 backups for this exact site.
            let mut existing: Vec<PathBuf> = fs::read_dir(&dir)
                .ok()
                .into_iter()
                .flatten()
                .flatten()
                .map(|e| e.path())
                .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("ndjson"))
                .collect();
            existing.sort();
            while existing.len() > 10 {
                if let Some(oldest) = existing.first().cloned() {
                    let _ = crate::process_guard::remove_file_retry(&oldest);
                    existing.remove(0);
                }
            }
            Ok(json_response(StatusCode::OK, json!({ "ok": true, "path": file.to_string_lossy() })))
        }

        _ => Err(fail(StatusCode::NOT_FOUND, "not_found", "Unknown sync route")),
    }
}

/// Packs the publish build into a flat static site `.zip` for Cloud's `/workspace/publish-static`.
fn pack_dist_zip(dist: &Path) -> Result<Vec<u8>, String> {
    let mut files: Vec<(String, PathBuf)> = vec![];
    let mut stack = vec![dist.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let rd = fs::read_dir(&dir).map_err(|e| e.to_string())?;
        for ent in rd.flatten() {
            let name = ent.file_name().to_string_lossy().to_string();
            let Ok(ft) = ent.file_type() else { continue };
            if ft.is_symlink() {
                continue;
            }
            let full = ent.path();
            let rel = full.strip_prefix(dist).map(|p| p.to_string_lossy().replace('\\', "/")).unwrap_or_default();
            if name.starts_with('.') && name != ".well-known" && !rel.starts_with(".well-known/") {
                continue;
            }
            if ft.is_dir() {
                stack.push(full);
            } else if ft.is_file() {
                files.push((rel, full));
            }
        }
    }
    files.sort_by(|a, b| a.0.cmp(&b.0));
    let mut buf = std::io::Cursor::new(Vec::new());
    {
        let mut zw = zip::ZipWriter::new(&mut buf);
        let opts = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
        for (rel, full) in files {
            let data = fs::read(&full).map_err(|e| e.to_string())?;
            zw.start_file(&rel, opts).map_err(|e| e.to_string())?;
            zw.write_all(&data).map_err(|e| e.to_string())?;
        }
        zw.finish().map_err(|e| e.to_string())?;
    }
    Ok(buf.into_inner())
}

// The link -------------------------------------------------------------------------------------

fn link_file(st: &Shared, connection_id: &str, site_slug: &str) -> PathBuf {
    link_path(&st.config_dir, connection_id, site_slug)
}

/// Forgets where one site is published (when the site is permanently deleted).
pub fn forget_site_link(config_dir: &Path, connection_id: &str, site_slug: &str) -> Result<(), String> {
    match crate::process_guard::remove_file_retry(&link_path(config_dir, connection_id, site_slug)) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
        _ => Ok(()),
    }
}

fn link_path(config_dir: &Path, connection_id: &str, site_slug: &str) -> PathBuf {
    let safe_conn: String = connection_id.chars().filter(|c| c.is_ascii_alphanumeric()).collect();
    let safe_site: String = site_slug.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_').collect();
    let site = if safe_site.is_empty() { "default".to_string() } else { safe_site };
    config_dir.join("links").join(format!("{safe_conn}__{site}.json"))
}

/// The saved link of one site; the default site's may still be in the file from before a connection had several sites.
fn read_link(config_dir: &Path, connection_id: &str, site_slug: &str) -> Option<Value> {
    fs::read_to_string(link_path(config_dir, connection_id, site_slug))
        .ok()
        .or_else(|| if site_slug == "default" { fs::read_to_string(legacy_link_path(config_dir, connection_id)).ok() } else { None })
        .and_then(|raw| serde_json::from_str(&raw).ok())
}

/// The sites here that are online, each with its live address: published from this computer, or
/// linked to a site that was live already. A site made on Cloud for a first publish is not online
/// until that publish is through.
fn published_sites(config_dir: &Path, conn: &Connection) -> Value {
    let active = conn.active_site_slug();
    let text = |v: &Value| v.as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    let mut out = serde_json::Map::new();
    for slug in conn.site_folders.keys().map(String::as_str).chain([active.as_str(), "default"]) {
        let Some(link) = read_link(config_dir, &conn.id, slug) else { continue };
        let url = text(&link["liveUrl"]);
        if text(&link["lastPublishAt"]).is_some() || (url.is_some() && link["origin"] != "new") {
            out.insert(slug.to_string(), json!(url));
        }
    }
    Value::Object(out)
}

/// `GET /published-sites`: for the site lists, whichever site is open and whether or not it has a folder.
pub fn published(st: &Shared) -> Response {
    let sites = st.active().map(|c| published_sites(&st.config_dir, &c)).unwrap_or_else(|| json!({}));
    json_response(StatusCode::OK, json!({ "published": sites }))
}

fn legacy_link_path(config_dir: &Path, connection_id: &str) -> PathBuf {
    let safe: String = connection_id.chars().filter(|c| c.is_ascii_alphanumeric()).collect();
    config_dir.join("links").join(format!("{safe}.json"))
}

pub(super) fn save_link_for(st: &Shared, connection_id: &str, site_slug: &str, v: &Value) -> Result<(), String> {
    let file = link_file(st, connection_id, site_slug);
    let tmp = file.with_extension("json.tmp");
    fs::create_dir_all(file.parent().unwrap_or(Path::new("."))).map_err(|e| e.to_string())?;
    fs::write(&tmp, serde_json::to_vec_pretty(v).unwrap_or_default()).map_err(|e| e.to_string())?;
    crate::process_guard::rename_retry(&tmp, &file).map_err(|e| e.to_string())
}

/// Forgets a connection's link (when the connection itself is forgotten).
pub fn forget_link(st: &Shared, connection_id: &str) {
    let _ = crate::process_guard::remove_file_retry(&legacy_link_path(&st.config_dir, connection_id));
    let safe_conn: String = connection_id.chars().filter(|c| c.is_ascii_alphanumeric()).collect();
    let prefix = format!("{safe_conn}__");
    if let Ok(rd) = fs::read_dir(st.config_dir.join("links")) {
        for ent in rd.flatten() {
            if ent.file_name().to_string_lossy().starts_with(&prefix) {
                let _ = crate::process_guard::remove_file_retry(&ent.path());
            }
        }
    }
}

pub async fn link(st: &Shared, method: &Method, req: Request<Body>) -> Response {
    let Some(conn) = st.active() else { return error(StatusCode::NOT_FOUND, "no_connection", "Studio is not connected to a site yet.") };
    if conn.active_workspace_dir().is_none() {
        return error(StatusCode::NOT_FOUND, "no_folder", "Only a site whose code is on this computer can be published.");
    }
    let site_slug = conn.active_site_slug();
    // A sync still running for the site that was open must not write its link onto this one.
    if let Some(expected) = req.headers().get("x-overtcms-site").and_then(|v| v.to_str().ok()).map(str::trim).filter(|s| !s.is_empty()) {
        if expected != site_slug {
            return error(StatusCode::CONFLICT, "site_mismatch", &format!("Active site is \"{site_slug}\", not \"{expected}\"."));
        }
    }
    let file = link_file(st, &conn.id, &site_slug);
    let answer = |link: Value| json_response(StatusCode::OK, json!({ "link": link, "published": published_sites(&st.config_dir, &conn) }));
    match *method {
        Method::GET => answer(read_link(&st.config_dir, &conn.id, &site_slug).unwrap_or(Value::Null)),
        Method::PUT => {
            let Ok(bytes) = axum::body::to_bytes(req.into_body(), MAX_LINK_BYTES).await else {
                return error(StatusCode::PAYLOAD_TOO_LARGE, "too_large", "The link is too large.");
            };
            let Ok(v) = serde_json::from_slice::<Value>(&bytes) else { return error(StatusCode::BAD_REQUEST, "invalid_json", "The link is not JSON.") };
            let ok = v.get("projectId").and_then(Value::as_str).is_some_and(|s| !s.is_empty()) && v.get("siteSlug").and_then(Value::as_str).is_some_and(|s| !s.is_empty());
            if !ok {
                return error(StatusCode::BAD_REQUEST, "invalid_link", "A link names a project and site.");
            }
            match save_link_for(st, &conn.id, &site_slug, &v) {
                Ok(()) => {
                    super::desktop::import_finished(&site_slug);
                    answer(v)
                }
                Err(e) => error(StatusCode::INTERNAL_SERVER_ERROR, "save_failed", &e),
            }
        }
        Method::DELETE => {
            let _ = crate::process_guard::remove_file_retry(&file);
            if site_slug == "default" {
                let _ = crate::process_guard::remove_file_retry(&legacy_link_path(&st.config_dir, &conn.id));
            }
            answer(Value::Null)
        }
        _ => error(StatusCode::METHOD_NOT_ALLOWED, "method", "Method not allowed"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_site_that_is_online_is_listed_whichever_is_open() {
        let dir = std::env::temp_dir().join(format!("studio-links-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("links")).unwrap();
        let mut conn = Connection::cloud();
        conn.id = "c1".into();
        conn.active_site = Some("draft".into());
        for slug in ["draft", "shop", "linked", "started", "never"] {
            conn.site_folders.insert(slug.into(), format!("/sites/{slug}"));
        }
        let save = |slug: &str, link: Value| fs::write(link_path(&dir, "c1", slug), link.to_string()).unwrap();
        save("shop", json!({ "origin": "new", "liveUrl": "https://shop.example", "lastPublishAt": "2026-01-01T00:00:00Z" }));
        save("linked", json!({ "origin": "existing", "liveUrl": "https://linked.example" }));
        // Its first publish did not go through: the address may be another site's of that project.
        save("started", json!({ "origin": "new", "liveUrl": "https://other.example" }));
        assert_eq!(published_sites(&dir, &conn), json!({ "shop": "https://shop.example", "linked": "https://linked.example" }));

        fs::write(legacy_link_path(&dir, "c1"), json!({ "lastPublishAt": "2026-01-01T00:00:00Z" }).to_string()).unwrap();
        forget_site_link(&dir, "c1", "shop").unwrap();
        assert_eq!(published_sites(&dir, &conn), json!({ "default": null, "linked": "https://linked.example" }));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_pull_is_one_undo_step_and_never_starts_without_a_snapshot() {
        use super::super::snapshots::tests::{break_store, site};
        let (base, root, repo) = site("pull");
        let cloud = base.join("cloud");
        fs::create_dir_all(cloud.join("src")).unwrap();
        fs::write(cloud.join("src/index.astro"), "cloud\n").unwrap();
        // Not in any snapshot yet.
        fs::write(root.join("src/mine.astro"), "mine\n").unwrap();
        let body = PullBody { paths: vec!["src/index.astro".into()], remove: vec!["src/mine.astro".into()], ..Default::default() };
        let paths = [body.paths.clone(), body.remove.clone()].concat();
        let run = || repo.change(&paths, Owner::User, "before", "pull", || Ok(pull(&root, &cloud, &body)));
        let ((written, removed, skipped), prev, head) = run().unwrap();
        assert_eq!((written.len(), removed.len(), skipped.len()), (1, 1, 0));
        assert!(!root.join("src/mine.astro").exists());
        repo.revert_turn(&prev, Some(&head), false, &[]).unwrap();
        assert_eq!(fs::read_to_string(root.join("src/mine.astro")).unwrap(), "mine\n");

        break_store(&repo);
        assert_eq!(run().unwrap_err().1, "snapshot_failed");
        assert_eq!(fs::read_to_string(root.join("src/index.astro")).unwrap(), "one\ntwo\nthree\n");
        assert!(root.join("src/mine.astro").exists());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn a_pull_that_only_changes_case_is_a_rename() {
        use super::super::snapshots::tests::site;
        let names = |dir: &Path| {
            let mut v: Vec<String> = fs::read_dir(dir).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
            v.sort();
            v
        };
        for (old, new) in [("Parts", "parts"), ("parts", "Parts")] {
            for cloud_text in ["same\n", "newer\n"] {
                let (base, root, repo) = site("pull-case");
                let cloud = base.join("cloud/src").join(new);
                fs::create_dir_all(&cloud).unwrap();
                fs::create_dir_all(root.join("src").join(old)).unwrap();
                for f in ["a.astro", "b.astro", "mine.astro"] {
                    fs::write(root.join("src").join(old).join(f), "same\n").unwrap();
                }
                // Told apart by the disk, they are two files and there is nothing to test.
                if !root.join("src").join(new).exists() {
                    return;
                }
                let of = |dir: &str| ["a.astro", "b.astro"].map(|f| format!("src/{dir}/{f}")).to_vec();
                for f in ["a.astro", "b.astro"] {
                    fs::write(cloud.join(f), cloud_text).unwrap();
                }
                let hash = Some(sha256_hex(b"same\n"));
                let expected = of(new).into_iter().map(|p| (p, None)).chain(of(old).into_iter().map(|p| (p, hash.clone()))).collect();
                let body = PullBody { paths: of(new), remove: of(old), expected, ..Default::default() };
                let paths = [of(new), of(old)].concat();
                let run = || repo.change(&paths, Owner::User, "before", "pull", || Ok(pull(&root, &base.join("cloud"), &body))).unwrap();

                // Edited here since: kept, under the name it has.
                fs::write(root.join("src").join(old).join("a.astro"), "edited\n").unwrap();
                let ((_, _, skipped), prev, head) = run();
                assert_eq!(skipped.iter().map(|s| s["path"].as_str().unwrap().to_string()).collect::<Vec<_>>(), [of(new)[0].clone(), of(old)[0].clone()]);
                assert_eq!(fs::read_to_string(root.join("src").join(old).join("a.astro")).unwrap(), "edited\n");
                repo.revert_turn(&prev, Some(&head), false, &[]).unwrap();
                assert_eq!(names(&root.join("src")), if old == "Parts" { ["Parts", "index.astro"] } else { ["index.astro", "parts"] });
                fs::write(root.join("src").join(old).join("a.astro"), "same\n").unwrap();

                // Cloud's copy cannot be read: nothing is removed for it.
                fs::rename(cloud.join("a.astro"), base.join("away")).unwrap();
                let one = PullBody { paths: vec![of(new)[0].clone()], remove: vec![of(old)[0].clone()], expected: body.expected.clone(), ..Default::default() };
                let (written, removed, skipped) = pull(&root, &base.join("cloud"), &one);
                assert_eq!((written.len(), removed.len(), skipped.len()), (0, 0, 2));
                assert_eq!(fs::read_to_string(root.join("src").join(old).join("a.astro")).unwrap(), "same\n");
                fs::rename(base.join("away"), cloud.join("a.astro")).unwrap();

                let ((written, removed, skipped), prev, head) = run();
                assert_eq!((written, removed, skipped.len()), (of(new), of(old), 0));
                assert!(names(&root.join("src")).contains(&new.to_string()));
                assert_eq!(names(&root.join("src").join(new)), ["a.astro", "b.astro", "mine.astro"]);
                assert_eq!(fs::read_to_string(root.join("src").join(new).join("b.astro")).unwrap(), cloud_text);
                repo.revert_turn(&prev, Some(&head), false, &[]).unwrap();
                assert!(names(&root.join("src")).contains(&old.to_string()));
                assert_eq!(fs::read_to_string(root.join("src").join(old).join("b.astro")).unwrap(), "same\n");
                let _ = fs::remove_dir_all(&base);
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_pull_that_cannot_write_leaves_the_file_that_was_there() {
        use super::super::snapshots::tests::site;
        use std::os::unix::fs::PermissionsExt;
        let (base, root, _) = site("pull-readonly");
        fs::create_dir_all(base.join("cloud/src")).unwrap();
        for f in ["index.astro", "Index.astro"] {
            fs::write(base.join("cloud/src").join(f), "cloud\n").unwrap();
        }
        fs::set_permissions(root.join("src"), fs::Permissions::from_mode(0o555)).unwrap();
        let plain = pull(&root, &base.join("cloud"), &PullBody { paths: vec!["src/index.astro".into()], ..Default::default() });
        let renamed = pull(&root, &base.join("cloud"), &PullBody { paths: vec!["src/Index.astro".into()], remove: vec!["src/index.astro".into()], ..Default::default() });
        fs::set_permissions(root.join("src"), fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!((plain.0.len(), plain.2.len(), renamed.0.len(), renamed.1.len(), renamed.2.len()), (0, 1, 0, 0, 2));
        assert_eq!(fs::read_to_string(root.join("src/index.astro")).unwrap(), "one\ntwo\nthree\n");
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn unpack_rejects_case_colliding_zip_entries_on_case_insensitive_disks() {
        let base = std::env::temp_dir().join(format!("studio-unpack-case-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();
        let dest = base.join("unpacked");
        let mut buf = std::io::Cursor::new(Vec::new());
        {
            let mut zw = zip::ZipWriter::new(&mut buf);
            let opts = zip::write::SimpleFileOptions::default();
            zw.start_file("site/src/Header.astro", opts).unwrap();
            zw.write_all(b"upper").unwrap();
            zw.start_file("site/src/header.astro", opts).unwrap();
            zw.write_all(b"lower").unwrap();
            zw.finish().unwrap();
        }
        let zip_bytes = buf.into_inner();
        let res = unpack(&zip_bytes, &dest);
        if is_case_insensitive(&base) {
            let err = res.unwrap_err();
            assert!(err.contains("letter case"), "{err}");
            assert!(!dest.exists());
        } else {
            res.unwrap();
            assert!(dest.join("src/Header.astro").is_file() && dest.join("src/header.astro").is_file());
        }
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn edited_since_detects_case_shifted_file_when_none_expected() {
        use super::super::snapshots::tests::site;
        let (base, root, _) = site("edited-none");
        fs::create_dir_all(base.join("cloud/src")).unwrap();
        fs::write(base.join("cloud/src/header.astro"), "cloud\n").unwrap();
        fs::write(root.join("src/Header.astro"), "local\n").unwrap();
        if root.join("src/header.astro").exists() {
            let expected = HashMap::from([("src/header.astro".to_string(), None)]);
            let (written, removed, skipped) = pull(
                &root,
                &base.join("cloud"),
                &PullBody { paths: vec!["src/header.astro".into()], expected, ..Default::default() },
            );
            assert!(written.is_empty() && removed.is_empty());
            assert_eq!(skipped.len(), 1);
            assert_eq!(fs::read_to_string(root.join("src/Header.astro")).unwrap(), "local\n");
        }
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn unpack_rejects_windows_reserved_names_and_invalid_ntfs_chars() {
        let base = std::env::temp_dir().join(format!("studio-unpack-reserved-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();

        let make_zip = |entry: &str| {
            let mut buf = std::io::Cursor::new(Vec::new());
            {
                let mut zw = zip::ZipWriter::new(&mut buf);
                let opts = zip::write::SimpleFileOptions::default();
                zw.start_file(entry, opts).unwrap();
                zw.write_all(b"hi").unwrap();
                zw.finish().unwrap();
            }
            buf.into_inner()
        };

        for bad in [
            "site/src/CON.astro",
            r"site\src\nul.txt",
            "site/src/COM1.js",
            "site/src/a<b.astro",
            "site/src/a:b.astro",
            "site/src/trailing.",
            "site/src/trailing ",
        ] {
            let dest = base.join("out");
            let res = unpack(&make_zip(bad), &dest);
            assert!(res.is_err(), "expected unpack to reject {bad}");
            assert!(!dest.exists());
        }

        // Backslash-separated valid archive entries normalize and extract cleanly.
        let dest_ok = base.join("ok");
        unpack(&make_zip(r"site\src\Card.astro"), &dest_ok).unwrap();
        assert_eq!(fs::read_to_string(dest_ok.join("src/Card.astro")).unwrap(), "hi");

        let _ = fs::remove_dir_all(&base);
    }
}
