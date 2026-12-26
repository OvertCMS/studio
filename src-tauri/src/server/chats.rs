//! SQLite-backed local chat storage (with FTS5 full-text search) and disk-backed attachments.
//!
//! Replaces the 1 MB `localStorage` ceiling on desktop so long site-building chats and attached
//! reference screenshots survive reloads, restarts, and port changes without silent eviction.
//! Chats remain strictly local on this computer (`<config_dir>/studio-chats.db` and
//! `<config_dir>/attachments/<chat_id>/`) and are never synced to Core or OvertCMS Cloud.

use super::{error, json_response};
use crate::state::Shared;
use axum::body::Body;
use axum::http::{header, HeaderValue, Method, Request, StatusCode};
use axum::response::Response;
use base64::Engine;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const MAX_ATTACHMENT_BYTES: usize = 20 * 1024 * 1024;
/// Studio trims a chat to 10 million characters before it saves it; each may take a few bytes.
const MAX_CHAT_PAYLOAD_BYTES: usize = 48 * 1024 * 1024;
/// How long a deleted chat's pictures stay on disk, for an undo of the deletion.
const ATTACHMENT_GRACE_MS: i64 = 10 * 60 * 1000;

pub struct ChatStore {
    conn: Mutex<Option<Connection>>,
    db_path: PathBuf,
    attachments_dir: PathBuf,
}

impl ChatStore {
    pub fn new(config_dir: &Path) -> Self {
        let db_path = config_dir.join("studio-chats.db");
        let attachments_dir = config_dir.join("attachments");
        let conn = open_db(&db_path).ok();
        let store = Self {
            conn: Mutex::new(conn),
            db_path,
            attachments_dir,
        };
        // The undo of a deletion does not outlive the window that offered it.
        let _ = store.sweep_attachments(i64::MAX);
        store
    }

    fn with_conn<T>(&self, f: impl FnOnce(&Connection) -> Result<T, String>) -> Result<T, String> {
        let mut guard = self.conn.lock().map_err(|_| "Chat store lock poisoned.".to_string())?;
        if guard.is_none() {
            *guard = Some(open_db(&self.db_path)?);
        }
        let conn = guard.as_ref().ok_or_else(|| "Chat database unavailable.".to_string())?;
        f(conn)
    }

    pub fn list(&self, scope: &str, site: Option<&str>, include_payload: bool) -> Result<Vec<Value>, String> {
        self.with_conn(|conn| {
            let mut out = Vec::new();
            if let Some(site_slug) = site {
                let mut stmt = conn
                    .prepare(
                        "SELECT id, site, title, updated_at, created_at, pinned, renamed, payload \
                         FROM chats WHERE scope = ?1 AND site = ?2 ORDER BY updated_at DESC",
                    )
                    .map_err(|e| e.to_string())?;
                let rows = stmt
                    .query_map(params![scope, site_slug], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, i64>(3)?,
                            r.get::<_, i64>(4)?,
                            r.get::<_, i64>(5)? != 0,
                            r.get::<_, i64>(6)? != 0,
                            r.get::<_, String>(7)?,
                        ))
                    })
                    .map_err(|e| e.to_string())?;
                for row in rows.flatten() {
                    out.push(row_to_json(row, include_payload));
                }
            } else {
                let mut stmt = conn
                    .prepare(
                        "SELECT id, site, title, updated_at, created_at, pinned, renamed, payload \
                         FROM chats WHERE scope = ?1 ORDER BY updated_at DESC",
                    )
                    .map_err(|e| e.to_string())?;
                let rows = stmt
                    .query_map(params![scope], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, i64>(3)?,
                            r.get::<_, i64>(4)?,
                            r.get::<_, i64>(5)? != 0,
                            r.get::<_, i64>(6)? != 0,
                            r.get::<_, String>(7)?,
                        ))
                    })
                    .map_err(|e| e.to_string())?;
                for row in rows.flatten() {
                    out.push(row_to_json(row, include_payload));
                }
            }
            Ok(out)
        })
    }

    pub fn get(&self, id: &str) -> Result<Option<Value>, String> {
        self.with_conn(|conn| {
            let payload: Option<String> = conn
                .query_row("SELECT payload FROM chats WHERE id = ?1", params![id], |r| r.get(0))
                .optional()
                .map_err(|e| e.to_string())?;
            Ok(payload.and_then(|raw| serde_json::from_str::<Value>(&raw).ok()))
        })
    }

    /// Saves a chat. An older copy never replaces a newer one, and a deleted chat stays deleted unless
    /// the person takes the deletion back (`restore`). False when nothing was written.
    pub fn upsert(&self, scope: &str, id: &str, chat: &Value, restore: bool) -> Result<bool, String> {
        self.with_conn(|conn| {
            let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
            if restore {
                tx.execute("DELETE FROM deleted_chats WHERE id = ?1", params![id]).map_err(|e| e.to_string())?;
            }
            let written = write_chat(&tx, scope, id, chat)?;
            tx.commit().map_err(|e| e.to_string())?;
            Ok(written)
        })
    }

    pub fn patch(&self, id: &str, title: Option<&str>, pinned: Option<bool>, renamed: Option<bool>) -> Result<bool, String> {
        self.with_conn(|conn| {
            let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
            let row: Option<(String, String)> = tx
                .query_row("SELECT scope, payload FROM chats WHERE id = ?1", params![id], |r| Ok((r.get(0)?, r.get(1)?)))
                .optional()
                .map_err(|e| e.to_string())?;
            let Some((scope, payload)) = row else { return Ok(false) };
            let mut chat: Value = serde_json::from_str(&payload).map_err(|e| e.to_string())?;
            if let Some(obj) = chat.as_object_mut() {
                if let Some(t) = title {
                    obj.insert("title".into(), json!(t));
                }
                for (key, flag) in [("pinned", pinned), ("renamed", renamed)] {
                    match flag {
                        Some(true) => {
                            obj.insert(key.into(), json!(true));
                        }
                        Some(false) => {
                            obj.remove(key);
                        }
                        None => {}
                    }
                }
            }
            write_chat(&tx, &scope, id, &chat)?;
            tx.commit().map_err(|e| e.to_string())?;
            Ok(true)
        })
    }

    pub fn delete(&self, id: &str) -> Result<(), String> {
        let now = now_ms();
        self.with_conn(|conn| {
            let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
            tx.execute("DELETE FROM chats WHERE id = ?1", params![id]).map_err(|e| e.to_string())?;
            tx.execute("DELETE FROM chats_fts WHERE chat_id = ?1", params![id]).map_err(|e| e.to_string())?;
            tx.execute("INSERT OR REPLACE INTO deleted_chats (id, deleted_at) VALUES (?1, ?2)", params![id, now])
                .map_err(|e| e.to_string())?;
            tx.commit().map_err(|e| e.to_string())
        })?;
        self.sweep_attachments(now - ATTACHMENT_GRACE_MS)
    }

    /// Deletes every chat of one site (when the site is permanently deleted). Returns their ids.
    pub fn delete_site(&self, scope: &str, site: &str) -> Result<Vec<String>, String> {
        let ids: Vec<String> = self.with_conn(|conn| {
            let mut stmt = conn.prepare("SELECT id FROM chats WHERE scope = ?1 AND site = ?2").map_err(|e| e.to_string())?;
            let ids = stmt.query_map(params![scope, site], |r| r.get(0)).map_err(|e| e.to_string())?.flatten().collect();
            Ok(ids)
        })?;
        for id in &ids {
            self.delete(id)?;
        }
        Ok(ids)
    }

    /// Ids of the chats deleted here, which a copy left in the window's own storage must not bring back.
    pub fn deleted_ids(&self) -> Result<Vec<String>, String> {
        self.with_conn(|conn| {
            let mut stmt = conn.prepare("SELECT id FROM deleted_chats").map_err(|e| e.to_string())?;
            let ids = stmt.query_map([], |r| r.get(0)).map_err(|e| e.to_string())?.flatten().collect();
            Ok(ids)
        })
    }

    /// Removes the pictures of chats deleted before `cutoff`, except those a branch of the chat still shows.
    fn sweep_attachments(&self, cutoff: i64) -> Result<(), String> {
        let ids: Vec<String> = self.with_conn(|conn| {
            let mut stmt = conn.prepare("SELECT id FROM deleted_chats WHERE deleted_at <= ?1").map_err(|e| e.to_string())?;
            let ids = stmt.query_map(params![cutoff], |r| r.get(0)).map_err(|e| e.to_string())?.flatten().collect();
            Ok(ids)
        })?;
        for id in ids.iter().filter_map(|id| sanitize_id(id)) {
            let dir = self.attachments_dir.join(&id);
            if !dir.is_dir() {
                continue;
            }
            let url = format!("/desktop-api/v1/attachments/{id}/");
            let shown = self.with_conn(|conn| {
                conn.query_row("SELECT EXISTS(SELECT 1 FROM chats WHERE instr(payload, ?1) > 0)", params![url], |r| r.get::<_, bool>(0))
                    .map_err(|e| e.to_string())
            })?;
            if !shown {
                let _ = crate::process_guard::remove_dir_all_retry(&dir);
            }
        }
        Ok(())
    }

    pub fn search(&self, scope: &str, site: Option<&str>, query: &str, limit: usize) -> Result<Vec<Value>, String> {
        let fts_query = build_fts_query(query);
        if fts_query.is_empty() {
            return Ok(Vec::new());
        }
        let lim = limit.clamp(1, 50) as i64;
        self.with_conn(|conn| {
            let mut out = Vec::new();
            if let Some(site_slug) = site {
                let mut stmt = conn
                    .prepare(
                        "SELECT c.id, c.site, c.title, c.updated_at, c.pinned, \
                                snippet(chats_fts, 4, '', '', '…', 16) AS excerpt \
                         FROM chats_fts \
                         JOIN chats c ON c.id = chats_fts.chat_id \
                         WHERE chats_fts MATCH ?1 AND c.scope = ?2 AND c.site = ?3 \
                         ORDER BY bm25(chats_fts, 0, 0, 0, 10.0, 1.0), c.updated_at DESC \
                         LIMIT ?4",
                    )
                    .map_err(|e| e.to_string())?;
                let rows = stmt
                    .query_map(params![fts_query, scope, site_slug, lim], |r| {
                        Ok(json!({
                            "id": r.get::<_, String>(0)?,
                            "site": r.get::<_, String>(1)?,
                            "title": r.get::<_, String>(2)?,
                            "updatedAt": r.get::<_, i64>(3)?,
                            "pinned": r.get::<_, i64>(4)? != 0,
                            "snippet": r.get::<_, String>(5).unwrap_or_default(),
                        }))
                    })
                    .map_err(|e| e.to_string())?;
                for r in rows.flatten() {
                    out.push(r);
                }
            } else {
                let mut stmt = conn
                    .prepare(
                        "SELECT c.id, c.site, c.title, c.updated_at, c.pinned, \
                                snippet(chats_fts, 4, '', '', '…', 16) AS excerpt \
                         FROM chats_fts \
                         JOIN chats c ON c.id = chats_fts.chat_id \
                         WHERE chats_fts MATCH ?1 AND c.scope = ?2 \
                         ORDER BY bm25(chats_fts, 0, 0, 0, 10.0, 1.0), c.updated_at DESC \
                         LIMIT ?3",
                    )
                    .map_err(|e| e.to_string())?;
                let rows = stmt
                    .query_map(params![fts_query, scope, lim], |r| {
                        Ok(json!({
                            "id": r.get::<_, String>(0)?,
                            "site": r.get::<_, String>(1)?,
                            "title": r.get::<_, String>(2)?,
                            "updatedAt": r.get::<_, i64>(3)?,
                            "pinned": r.get::<_, i64>(4)? != 0,
                            "snippet": r.get::<_, String>(5).unwrap_or_default(),
                        }))
                    })
                    .map_err(|e| e.to_string())?;
                for r in rows.flatten() {
                    out.push(r);
                }
            }
            Ok(out)
        })
    }

    pub fn save_attachment(&self, chat_id: &str, mime_type: &str, bytes: &[u8]) -> Result<(String, String), String> {
        if bytes.len() > MAX_ATTACHMENT_BYTES {
            return Err("Attachment exceeds 20 MB limit.".into());
        }
        let safe_chat = sanitize_id(chat_id).ok_or_else(|| "Invalid chat id.".to_string())?;
        let ext = ext_for_mime(mime_type);
        let id = {
            use rand::RngCore;
            let mut b = [0u8; 8];
            rand::thread_rng().fill_bytes(&mut b);
            format!("att_{}.{ext}", hex::encode(b))
        };
        let dir = self.attachments_dir.join(&safe_chat);
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let path = dir.join(&id);
        let tmp = dir.join(format!("{id}.tmp"));
        fs::write(&tmp, bytes).map_err(|e| e.to_string())?;
        if let Err(e) = crate::process_guard::rename_retry(&tmp, &path) {
            let _ = crate::process_guard::remove_file_retry(&tmp);
            return Err(e.to_string());
        }
        let url = format!("/desktop-api/v1/attachments/{safe_chat}/{id}");
        Ok((id, url))
    }

    pub fn read_attachment(&self, chat_id: &str, att_id: &str) -> Result<(Vec<u8>, String), String> {
        let safe_chat = sanitize_id(chat_id).ok_or_else(|| "Invalid chat id.".to_string())?;
        let safe_att = sanitize_att_filename(att_id).ok_or_else(|| "Invalid attachment id.".to_string())?;
        let path = self.attachments_dir.join(safe_chat).join(&safe_att);
        let bytes = fs::read(&path).map_err(|_| "Attachment not found.".to_string())?;
        let mime = mime_guess::from_path(&path)
            .first_or_octet_stream()
            .essence_str()
            .to_string();
        Ok((bytes, mime))
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn write_chat(conn: &Connection, scope: &str, id: &str, chat: &Value) -> Result<bool, String> {
    let deleted: bool = conn
        .query_row("SELECT EXISTS(SELECT 1 FROM deleted_chats WHERE id = ?1)", params![id], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    if deleted {
        return Ok(false);
    }
    let site = chat.get("site").and_then(Value::as_str).unwrap_or("default").trim();
    let title = chat.get("title").and_then(Value::as_str).unwrap_or("Chat").trim();
    let updated_at = chat.get("updatedAt").and_then(Value::as_i64).unwrap_or(0);
    let created_at = chat.get("createdAt").and_then(Value::as_i64).unwrap_or(updated_at);
    let flag = |key: &str| chat.get(key).and_then(Value::as_bool).unwrap_or(false) as i64;
    let payload = serde_json::to_string(chat).map_err(|e| e.to_string())?;
    if payload.len() > MAX_CHAT_PAYLOAD_BYTES {
        return Err("Chat payload exceeds maximum size.".into());
    }
    let written = conn
        .execute(
            "INSERT INTO chats (id, scope, site, title, updated_at, created_at, pinned, renamed, payload) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9) \
             ON CONFLICT(id) DO UPDATE SET \
               scope = excluded.scope, \
               site = excluded.site, \
               title = excluded.title, \
               updated_at = excluded.updated_at, \
               pinned = excluded.pinned, \
               renamed = excluded.renamed, \
               payload = excluded.payload \
             WHERE excluded.updated_at >= chats.updated_at",
            params![id, scope, site, title, updated_at, created_at, flag("pinned"), flag("renamed"), payload],
        )
        .map_err(|e| e.to_string())?;
    if written == 0 {
        return Ok(false);
    }
    conn.execute("DELETE FROM chats_fts WHERE chat_id = ?1", params![id]).map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO chats_fts (chat_id, scope, site, title, body) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![id, scope, site, title, extract_searchable_body(chat)],
    )
    .map_err(|e| e.to_string())?;
    Ok(true)
}

fn open_db(path: &Path) -> Result<Connection, String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let conn = Connection::open(path).map_err(|e| e.to_string())?;
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA busy_timeout = 5000;
         CREATE TABLE IF NOT EXISTS chats (
             id TEXT PRIMARY KEY,
             scope TEXT NOT NULL,
             site TEXT NOT NULL,
             title TEXT NOT NULL,
             updated_at INTEGER NOT NULL,
             created_at INTEGER NOT NULL,
             pinned INTEGER NOT NULL DEFAULT 0,
             renamed INTEGER NOT NULL DEFAULT 0,
             payload TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_chats_scope_site_updated ON chats(scope, site, updated_at DESC);
         CREATE TABLE IF NOT EXISTS deleted_chats (id TEXT PRIMARY KEY, deleted_at INTEGER NOT NULL);
         CREATE VIRTUAL TABLE IF NOT EXISTS chats_fts USING fts5(
             chat_id UNINDEXED,
             scope UNINDEXED,
             site UNINDEXED,
             title,
             body
         );",
    )
    .map_err(|e| e.to_string())?;
    Ok(conn)
}

fn row_to_json(row: (String, String, String, i64, i64, bool, bool, String), include_payload: bool) -> Value {
    let (id, site, title, updated_at, created_at, pinned, renamed, payload) = row;
    if include_payload {
        if let Ok(v) = serde_json::from_str::<Value>(&payload) {
            return v;
        }
    }
    let mut obj = serde_json::Map::new();
    obj.insert("id".into(), json!(id));
    obj.insert("site".into(), json!(site));
    obj.insert("title".into(), json!(title));
    obj.insert("updatedAt".into(), json!(updated_at));
    obj.insert("createdAt".into(), json!(created_at));
    if pinned {
        obj.insert("pinned".into(), json!(true));
    }
    if renamed {
        obj.insert("renamed".into(), json!(true));
    }
    Value::Object(obj)
}

fn extract_searchable_body(chat: &Value) -> String {
    let mut parts: Vec<String> = Vec::new();
    if let Some(items) = chat.get("items").and_then(Value::as_array) {
        for it in items {
            let kind = it.get("kind").and_then(Value::as_str).unwrap_or("");
            if matches!(kind, "user" | "assistant" | "notice") {
                if let Some(t) = it.get("text").and_then(Value::as_str) {
                    let trimmed = t.trim();
                    if !trimmed.is_empty() {
                        parts.push(trimmed.to_string());
                    }
                }
            }
        }
    }
    let joined = parts.join("\n");
    if joined.len() > 250_000 {
        joined.chars().take(250_000).collect()
    } else {
        joined
    }
}

/// Every word typed, as the start of a word. Each goes in quoted, so the index splits it exactly as it
/// split the text ("don't", "example.com") and nothing in it reads as query syntax.
fn build_fts_query(raw: &str) -> String {
    raw.split_whitespace()
        .filter(|word| word.chars().any(char::is_alphanumeric))
        .take(10)
        .map(|word| format!("\"{}\"*", word.replace('\0', "").replace('"', "\"\"")))
        .collect::<Vec<_>>()
        .join(" AND ")
}

fn sanitize_id(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 120 {
        return None;
    }
    if trimmed.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-')) {
        Some(trimmed.to_string())
    } else {
        None
    }
}

fn sanitize_att_filename(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 120 || trimmed.contains("..") || trimmed.contains('/') || trimmed.contains('\\') {
        return None;
    }
    if trimmed.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.')) {
        Some(trimmed.to_string())
    } else {
        None
    }
}

fn ext_for_mime(mime: &str) -> &'static str {
    match mime.trim().to_ascii_lowercase().as_str() {
        "image/png" => "png",
        "image/jpeg" | "image/jpg" => "jpg",
        "image/webp" => "webp",
        "image/gif" => "gif",
        "image/svg+xml" => "svg",
        "application/pdf" => "pdf",
        "text/markdown" => "md",
        "application/json" => "json",
        _ => "bin",
    }
}

fn query_param(query: Option<&str>, key: &str) -> Option<String> {
    query.and_then(|q| {
        url::form_urlencoded::parse(q.as_bytes())
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.to_string())
            .filter(|s| !s.is_empty())
    })
}

pub async fn handle_chats(st: &Shared, method: Method, segs: &[&str], req: Request<Body>) -> Response {
    let query = req.uri().query().map(str::to_string);
    match (method, segs) {
        (Method::GET, []) => {
            let scope = query_param(query.as_deref(), "scope").unwrap_or_else(|| "local".into());
            let site = query_param(query.as_deref(), "site");
            let full = query_param(query.as_deref(), "full").as_deref() == Some("1");
            match st.chats.list(&scope, site.as_deref(), full) {
                Ok(list) => json_response(StatusCode::OK, json!({ "chats": list, "deleted": st.chats.deleted_ids().unwrap_or_default() })),
                Err(e) => error(StatusCode::INTERNAL_SERVER_ERROR, "chats_list_failed", &e),
            }
        }
        (Method::GET, ["search"]) => {
            let scope = query_param(query.as_deref(), "scope").unwrap_or_else(|| "local".into());
            let site = query_param(query.as_deref(), "site");
            let q = query_param(query.as_deref(), "q").unwrap_or_default();
            let limit = query_param(query.as_deref(), "limit")
                .and_then(|v| v.parse::<usize>().ok())
                .unwrap_or(20);
            match st.chats.search(&scope, site.as_deref(), &q, limit) {
                Ok(results) => json_response(StatusCode::OK, json!({ "results": results })),
                Err(e) => error(StatusCode::INTERNAL_SERVER_ERROR, "chats_search_failed", &e),
            }
        }
        (Method::GET, [id]) => match st.chats.get(id) {
            Ok(Some(chat)) => json_response(StatusCode::OK, json!({ "chat": chat })),
            Ok(None) => error(StatusCode::NOT_FOUND, "chat_not_found", "Chat not found."),
            Err(e) => error(StatusCode::INTERNAL_SERVER_ERROR, "chat_get_failed", &e),
        },
        (Method::PUT, [id]) => {
            let bytes = match axum::body::to_bytes(req.into_body(), MAX_CHAT_PAYLOAD_BYTES).await {
                Ok(b) => b,
                Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "chat_too_large", "Chat payload is too large."),
            };
            let body: Value = match serde_json::from_slice(&bytes) {
                Ok(v) => v,
                Err(e) => return error(StatusCode::BAD_REQUEST, "invalid_json", &e.to_string()),
            };
            let scope = body
                .get("scope")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("local");
            let chat = body.get("chat").unwrap_or(&body);
            let restore = body.get("restore").and_then(Value::as_bool).unwrap_or(false);
            match st.chats.upsert(scope, id, chat, restore) {
                Ok(saved) => json_response(StatusCode::OK, json!({ "ok": true, "saved": saved })),
                Err(e) => error(StatusCode::INTERNAL_SERVER_ERROR, "chat_save_failed", &e),
            }
        }
        (Method::PATCH, [id]) => {
            let bytes = match axum::body::to_bytes(req.into_body(), 64 * 1024).await {
                Ok(b) => b,
                Err(_) => return error(StatusCode::BAD_REQUEST, "invalid_body", "Invalid request body."),
            };
            let body: Value = match serde_json::from_slice(&bytes) {
                Ok(v) => v,
                Err(e) => return error(StatusCode::BAD_REQUEST, "invalid_json", &e.to_string()),
            };
            let title = body.get("title").and_then(Value::as_str);
            let pinned = body.get("pinned").and_then(Value::as_bool);
            let renamed = body.get("renamed").and_then(Value::as_bool);
            match st.chats.patch(id, title, pinned, renamed) {
                Ok(true) => json_response(StatusCode::OK, json!({ "ok": true })),
                Ok(false) => error(StatusCode::NOT_FOUND, "chat_not_found", "Chat not found."),
                Err(e) => error(StatusCode::INTERNAL_SERVER_ERROR, "chat_patch_failed", &e),
            }
        }
        (Method::DELETE, [id]) => match st.chats.delete(id) {
            Ok(()) => json_response(StatusCode::OK, json!({ "ok": true })),
            Err(e) => error(StatusCode::INTERNAL_SERVER_ERROR, "chat_delete_failed", &e),
        },
        _ => error(StatusCode::NOT_FOUND, "not_found", "Unknown chat storage route."),
    }
}

pub async fn handle_attachments(st: &Shared, method: Method, segs: &[&str], req: Request<Body>) -> Response {
    match (method, segs) {
        (Method::POST, [chat_id]) => {
            let bytes = match axum::body::to_bytes(req.into_body(), MAX_ATTACHMENT_BYTES + 2 * 1024 * 1024).await {
                Ok(b) => b,
                Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "attachment_too_large", "Attachment is too large."),
            };
            let body: Value = match serde_json::from_slice(&bytes) {
                Ok(v) => v,
                Err(e) => return error(StatusCode::BAD_REQUEST, "invalid_json", &e.to_string()),
            };
            let mime = body.get("mediaType").and_then(Value::as_str).unwrap_or("application/octet-stream");
            let data_b64 = body.get("data").and_then(Value::as_str).unwrap_or("");
            let decoded = match base64::engine::general_purpose::STANDARD.decode(data_b64.trim()) {
                Ok(b) => b,
                Err(_) => return error(StatusCode::BAD_REQUEST, "invalid_base64", "Attachment data must be valid base64."),
            };
            match st.chats.save_attachment(chat_id, mime, &decoded) {
                Ok((id, url)) => json_response(
                    StatusCode::OK,
                    json!({ "id": id, "url": url, "mediaType": mime, "bytes": decoded.len() }),
                ),
                Err(e) => error(StatusCode::BAD_REQUEST, "attachment_save_failed", &e),
            }
        }
        (Method::GET, [chat_id, att_id]) => match st.chats.read_attachment(chat_id, att_id) {
            Ok((bytes, mime)) => {
                let mut res = Response::new(Body::from(bytes));
                *res.status_mut() = StatusCode::OK;
                if let Ok(ct) = HeaderValue::from_str(&mime) {
                    res.headers_mut().insert(header::CONTENT_TYPE, ct);
                }
                res.headers_mut().insert(
                    header::CACHE_CONTROL,
                    HeaderValue::from_static("private, max-age=86400"),
                );
                res
            }
            Err(e) => error(StatusCode::NOT_FOUND, "attachment_not_found", &e),
        },
        _ => error(StatusCode::NOT_FOUND, "not_found", "Unknown attachment route."),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stores_searches_updates_and_cleans_up_chats_and_attachments() {
        let dir = std::env::temp_dir().join(format!("studio-chats-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let store = ChatStore::new(&dir);

        let chat = json!({
            "id": "chat_alpha",
            "site": "marketing",
            "title": "Hero redesign",
            "createdAt": 1000,
            "updatedAt": 2000,
            "messages": [],
            "items": [
                { "id": "m1", "kind": "user", "text": "Update the pricing table headline and testimonials." },
                { "id": "m2", "kind": "assistant", "text": "Updated the pricing section with three clear plans." }
            ],
            "tabs": [],
            "activeTab": null
        });
        store.upsert("local", "chat_alpha", &chat, false).unwrap();

        let listed = store.list("local", Some("marketing"), false).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0]["title"], "Hero redesign");

        let hits = store.search("local", Some("marketing"), "testimonials", 10).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0]["id"], "chat_alpha");

        assert!(store.patch("chat_alpha", Some("Pricing refresh"), Some(true), Some(true)).unwrap());
        let loaded = store.get("chat_alpha").unwrap().unwrap();
        assert_eq!(loaded["title"], "Pricing refresh");
        assert_eq!(loaded["pinned"], true);

        let (att_id, url) = store.save_attachment("chat_alpha", "image/png", b"fakepngdata").unwrap();
        assert!(url.contains("/desktop-api/v1/attachments/chat_alpha/"));
        let (bytes, mime) = store.read_attachment("chat_alpha", &att_id).unwrap();
        assert_eq!(bytes, b"fakepngdata");
        assert_eq!(mime, "image/png");

        store.delete("chat_alpha").unwrap();
        assert!(store.get("chat_alpha").unwrap().is_none());
        // The pictures stay for an undo, and go when Studio next starts.
        assert!(store.read_attachment("chat_alpha", &att_id).is_ok());
        drop(store);
        let store = ChatStore::new(&dir);
        assert!(store.read_attachment("chat_alpha", &att_id).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    fn temp_store(name: &str) -> (PathBuf, ChatStore) {
        let dir = std::env::temp_dir().join(format!("studio-chats-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let store = ChatStore::new(&dir);
        (dir, store)
    }

    fn chat(title: &str, updated_at: i64, text: &str) -> Value {
        json!({ "site": "s", "title": title, "createdAt": 1, "updatedAt": updated_at, "items": [{ "id": "u", "kind": "user", "text": text }] })
    }

    #[test]
    fn an_older_save_never_replaces_a_newer_one_or_a_deletion() {
        let (dir, store) = temp_store("order");
        assert!(store.upsert("local", "a", &chat("New", 20, "newest words"), false).unwrap());
        assert!(!store.upsert("local", "a", &chat("Old", 10, "stale words"), false).unwrap());
        assert_eq!(store.get("a").unwrap().unwrap()["title"], "New");
        assert!(store.search("local", None, "stale", 5).unwrap().is_empty());
        assert_eq!(store.search("local", None, "newest", 5).unwrap().len(), 1);

        store.delete("a").unwrap();
        assert!(!store.upsert("local", "a", &chat("Late", 30, "late"), false).unwrap());
        assert!(store.get("a").unwrap().is_none());
        assert_eq!(store.deleted_ids().unwrap(), ["a"]);
        assert!(store.upsert("local", "a", &chat("Back", 20, "back"), true).unwrap());
        assert!(store.deleted_ids().unwrap().is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn deleting_a_site_deletes_only_its_own_chats() {
        let (dir, store) = temp_store("site");
        let of = |site: &str| json!({ "site": site, "title": "t", "createdAt": 1, "updatedAt": 5, "items": [{ "id": "u", "kind": "user", "text": "hello" }] });
        store.upsert("local", "a1", &of("shop"), false).unwrap();
        store.upsert("local", "a2", &of("blog"), false).unwrap();
        store.upsert("cloud:p1", "a3", &of("shop"), false).unwrap();
        assert_eq!(store.delete_site("local", "shop").unwrap(), ["a1"]);
        assert!(store.get("a1").unwrap().is_none());
        assert!(store.get("a2").unwrap().is_some() && store.get("a3").unwrap().is_some());
        // A late save of a deleted site's chat does not bring it back.
        assert!(!store.upsert("local", "a1", &of("shop"), false).unwrap());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn search_takes_any_words_and_puts_titles_first() {
        let (dir, store) = temp_store("search");
        store.upsert("local", "body", &chat("Notes", 30, "pricing pricing pricing, I don't mind example.com/about"), false).unwrap();
        store.upsert("local", "title", &chat("Pricing", 10, "a long talk about something else entirely, with many other words in it"), false).unwrap();
        let ids = |q: &str| -> Vec<String> {
            store.search("local", None, q, 5).unwrap().iter().map(|h| h["id"].as_str().unwrap().to_string()).collect()
        };
        assert_eq!(ids("pricing"), ["title", "body"]);
        for q in ["don't", "example.com", "exam", "\"don't", "example.com/about -", "pricing OR", "NEAR(", "*", "a:b\"\""] {
            let _ = ids(q);
        }
        assert_eq!(ids("don't"), ["body"]);
        assert_eq!(ids("example.com"), ["body"]);
        assert_eq!(ids("\"don't\" -"), ["body"]);
        assert!(ids("***").is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn pictures_a_branch_still_shows_outlive_the_first_chat() {
        let (dir, store) = temp_store("branch");
        let (att, url) = store.save_attachment("orig", "image/png", b"x").unwrap();
        store.upsert("local", "copy", &json!({ "site": "s", "updatedAt": 1, "items": [{ "kind": "user", "text": "", "images": [{ "url": url }] }] }), false).unwrap();
        store.delete("orig").unwrap();
        drop(store);
        let store = ChatStore::new(&dir);
        assert!(store.read_attachment("orig", &att).is_ok());
        store.delete("copy").unwrap();
        drop(store);
        assert!(ChatStore::new(&dir).read_attachment("orig", &att).is_err());
        let _ = fs::remove_dir_all(&dir);
    }
}
