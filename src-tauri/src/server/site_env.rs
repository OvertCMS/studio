//! Per-site encrypted user build-time environment variables (`/desktop-api/v1/site-env`).
//!
//! Security & durability invariants:
//! - User-defined variables (e.g. `PUBLIC_POSTHOG_KEY`, `RESEND_API_KEY`) are stored AES-256-GCM
//!   encrypted under `<config_dir>/site-env/<hash>.enc` (keyed by connection id + site slug), using
//!   a single master key cached in memory for the session and persisted in the OS keychain.
//! - A failed Keychain read (denied, locked, secret service unavailable) NEVER overwrites or
//!   replaces the master key, and a new key is NEVER created while any `site-env/*.enc` exists.
//! - `load_for_process` returns `Result` so builds, dev servers, and Publish fail loudly instead
//!   of silently building with missing variables if decryption fails.
//! - All read-modify-write mutations hold a process-wide store lock so concurrent saves cannot drop.
//! - `scrub_known_secrets` redacts values >= 6 chars from dev/build logs before returning to AI.

#[cfg(not(test))]
use crate::secrets;
use super::{error, json_response};
use crate::state::Shared;
use axum::body::Body;
use axum::http::{header, HeaderValue, Method, Request, StatusCode};
use axum::response::Response;
use rand::RngCore;
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM};
use ring::digest::{digest, SHA256};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_ENV_VARS: usize = 50;
const MAX_ENV_VALUE_BYTES: usize = 8 * 1024;
const MAX_BODY_BYTES: usize = 512 * 1024;
#[cfg(not(test))]
const KEY_NAME: &str = "site-env-key";

static MASTER_KEY_LOCK: Mutex<()> = Mutex::new(());
static CACHED_MASTER_KEY: Mutex<Option<[u8; 32]>> = Mutex::new(None);
static STORE_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Debug, Serialize, Deserialize)]
struct StoredEnvEntry {
    value: String,
    updated_at: String,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EnvSummary {
    pub key: String,
    pub is_public: bool,
    pub masked: String,
    pub updated_at: String,
}

pub fn is_reserved_env_key(raw: &str) -> bool {
    let key = raw.trim().to_ascii_uppercase();
    if key.is_empty() {
        return true;
    }
    if key.starts_with("OVERTCMS_") || key.starts_with("LD_") || key.starts_with("DYLD_") {
        return true;
    }
    matches!(
        key.as_str(),
        "SITE_URL"
            | "NODE_ENV"
            | "NODE_PATH"
            | "NODE_OPTIONS"
            | "HOME"
            | "PATH"
            | "PORT"
            | "HOST"
            | "ASTRO_TELEMETRY_DISABLED"
            | "ASTRO_DISABLE_UPDATE_CHECK"
            | "STUDIO_CACHE_DIR"
            | "STUDIO_ORIGINS"
            | "STUDIO_DEV_PORT"
            | "NO_COLOR"
            | "FORCE_COLOR"
            | "BROWSER"
            | "BASH_ENV"
            | "ENV"
            | "SHELLOPTS"
            | "PS4"
            | "PROMPT_COMMAND"
            | "IFS"
            | "CDPATH"
            | "GLOBIGNORE"
            | "SYSTEMROOT"
            | "WINDIR"
            | "COMSPEC"
            | "PATHEXT"
            | "SYSTEMDRIVE"
            | "PROGRAMDATA"
            | "USERPROFILE"
            | "APPDATA"
            | "LOCALAPPDATA"
            | "TEMP"
            | "TMP"
    )
}

pub fn validate_env_key(raw: &str) -> Result<String, String> {
    let key = raw.trim();
    let valid_len = !key.is_empty() && key.len() <= 64;
    let first_ok = key.as_bytes().first().is_some_and(|b| b.is_ascii_uppercase());
    let rest_ok = key.bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_');
    if !valid_len || !first_ok || !rest_ok {
        return Err("Environment variable names must use uppercase letters, digits, and underscores (e.g. PUBLIC_POSTHOG_KEY).".into());
    }
    if is_reserved_env_key(key) {
        return Err(format!("{key} is managed automatically by OvertCMS and cannot be overridden."));
    }
    Ok(key.to_string())
}

pub fn validate_env_value(val: &str) -> Result<(), String> {
    if val.len() > MAX_ENV_VALUE_BYTES {
        return Err("Environment variable value exceeds the 8 KiB limit.".into());
    }
    if val.contains('\0') {
        return Err("Environment variable value must not contain NUL bytes.".into());
    }
    Ok(())
}

pub fn mask_env_value(val: &str) -> String {
    let chars: Vec<char> = val.chars().collect();
    if chars.is_empty() {
        return String::new();
    }
    if chars.len() <= 6 {
        return "••••••••".to_string();
    }
    let tail: String = chars[chars.len() - 4..].iter().collect();
    format!("••••{tail}")
}

/// Scrubs known site env variable values (>= 6 chars) from dev server and build logs so accidental
/// `console.log` or stack traces don't leak build-only secrets back into the AI's context.
/// Scrubs longest-first and covers raw, JSON-escaped, and percent-encoded forms.
pub fn scrub_known_secrets(text: &str, vars: &[(String, String)]) -> String {
    if text.is_empty() || vars.is_empty() {
        return text.to_string();
    }
    let mut pairs: Vec<(&str, &str)> = vars
        .iter()
        .map(|(k, v)| (k.as_str(), v.trim()))
        .filter(|(_, v)| v.len() >= 6)
        .collect();
    pairs.sort_by(|a, b| b.1.len().cmp(&a.1.len()));

    let mut out = text.to_string();
    for (k, v) in pairs {
        let mask = format!("[{k}]");
        if out.contains(v) {
            out = out.replace(v, &mask);
        }
        if let Ok(json_quoted) = serde_json::to_string(v) {
            let json_inner = json_quoted.trim_matches('"');
            if json_inner.len() >= 6 && json_inner != v && out.contains(json_inner) {
                out = out.replace(json_inner, &mask);
            }
        }
        let encoded = percent_encoding::utf8_percent_encode(v, percent_encoding::NON_ALPHANUMERIC).to_string();
        if encoded.len() >= 6 && encoded != v && out.contains(&encoded) {
            out = out.replace(&encoded, &mask);
        }
    }
    out
}

/// Formats the current UTC time as an ISO-8601 string (`YYYY-MM-DDTHH:MM:SSZ`) without external crates.
fn now_iso_utc() -> String {
    let secs = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0);
    let days = secs.div_euclid(86_400);
    let sod = secs.rem_euclid(86_400);
    let hour = sod / 3600;
    let min = (sod % 3600) / 60;
    let sec = sod % 60;
    // Howard Hinnant's civil_from_days algorithm (exact proleptic Gregorian calendar).
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{min:02}:{sec:02}Z")
}

fn scope_id(conn_id: &str, site_slug: &str) -> String {
    let s = if site_slug.trim().is_empty() { "default" } else { site_slug.trim() };
    format!("site-env:{}:{}", conn_id.trim(), s)
}

fn env_dir(config_dir: &Path) -> PathBuf {
    config_dir.join("site-env")
}

fn env_file_path(config_dir: &Path, conn_id: &str, site_slug: &str) -> PathBuf {
    let sum = digest(&SHA256, scope_id(conn_id, site_slug).as_bytes());
    env_dir(config_dir).join(format!("{}.enc", hex::encode(sum.as_ref())))
}

/// What stands for a value in the link to Cloud, to see that it was edited since the last publish:
/// HMAC-SHA256 under a key derived from the keychain's. Without that key, guessing even a short value
/// against the link file is no use.
fn value_digest(master: &[u8; 32], scope: &str, key: &str, value: &str) -> String {
    use ring::hmac;
    let derived = hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256, master), b"overtcms-studio env value digest v1");
    let msg = serde_json::to_vec(&(scope, key, value)).unwrap_or_default();
    hex::encode(hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256, derived.as_ref()), &msg).as_ref())
}

/// Deletes a site's saved environment variables (when the site is permanently deleted).
pub fn forget(config_dir: &Path, conn_id: &str, site_slug: &str) -> Result<(), String> {
    match crate::process_guard::remove_file_retry(&env_file_path(config_dir, conn_id, site_slug)) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
        _ => Ok(()),
    }
}

fn has_any_encrypted_store(config_dir: &Path) -> bool {
    let Ok(rd) = fs::read_dir(env_dir(config_dir)) else {
        return false;
    };
    rd.flatten().any(|e| e.path().extension().and_then(|s| s.to_str()) == Some("enc"))
}

fn decode_hex_key(raw: &str) -> Option<[u8; 32]> {
    let bytes = hex::decode(raw.trim()).ok()?;
    if bytes.len() != 32 {
        return None;
    }
    let mut out = [0u8; 32];
    out.copy_from_slice(&bytes);
    Some(out)
}

fn write_private_file(path: &Path, content: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
        }
    }
    let tmp = path.with_extension("tmp");
    #[cfg(unix)]
    let mut f = {
        use std::os::unix::fs::OpenOptionsExt;
        fs::OpenOptions::new().create(true).write(true).truncate(true).mode(0o600).open(&tmp).map_err(|e| e.to_string())?
    };
    #[cfg(not(unix))]
    let mut f = fs::OpenOptions::new().create(true).write(true).truncate(true).open(&tmp).map_err(|e| e.to_string())?;
    f.write_all(content).map_err(|e| e.to_string())?;
    f.sync_all().map_err(|e| e.to_string())?;
    drop(f);
    crate::process_guard::rename_retry(&tmp, path).map_err(|e| e.to_string())
}

/// Loads the master key using an abstract keychain getter/setter (so tests can inject a fake keychain
/// without ever touching the host OS keychain).
///
/// Rules:
/// - `allow_create == false`: NEVER generates a new key.
/// - Keychain read errors (`Err(...)`) NEVER fall through to creating a new key.
/// - Even when `allow_create == true`, refuses to create a new key if any `*.enc` file already exists.
fn resolve_master_key<G, S>(
    config_dir: &Path,
    allow_create: bool,
    use_session_cache: bool,
    kc_get: G,
    kc_set: S,
) -> Result<[u8; 32], String>
where
    G: Fn() -> Result<Option<String>, String>,
    S: Fn(&str) -> Result<(), String>,
{
    let _guard = MASTER_KEY_LOCK.lock().map_err(|_| "master key lock poisoned".to_string())?;
    if use_session_cache {
        if let Ok(c) = CACHED_MASTER_KEY.lock() {
            if let Some(k) = *c {
                return Ok(k);
            }
        }
    }

    let fallback_path = env_dir(config_dir).join(".master.key");
    let kc_res = kc_get();
    match kc_res {
        Ok(Some(raw)) => {
            let k = decode_hex_key(&raw).ok_or_else(|| "Stored environment encryption key is corrupted.".to_string())?;
            // Clean up any leftover fallback key now that Keychain holds it.
            let _ = crate::process_guard::remove_file_retry(&fallback_path);
            if use_session_cache {
                if let Ok(mut c) = CACHED_MASTER_KEY.lock() {
                    *c = Some(k);
                }
            }
            return Ok(k);
        }
        Ok(None) => {
            // True NoEntry in keychain: check fallback file next.
            if let Ok(raw) = fs::read_to_string(&fallback_path) {
                if let Some(k) = decode_hex_key(&raw) {
                    if kc_set(raw.trim()).is_ok() {
                        let _ = crate::process_guard::remove_file_retry(&fallback_path);
                    }
                    if use_session_cache {
                        if let Ok(mut c) = CACHED_MASTER_KEY.lock() {
                            *c = Some(k);
                        }
                    }
                    return Ok(k);
                }
            }
        }
        Err(kc_err) => {
            // Keychain was denied, locked, or unavailable. If a fallback file already holds the key,
            // allow reading it; otherwise NEVER create a new key and destroy existing encrypted data!
            if let Ok(raw) = fs::read_to_string(&fallback_path) {
                if let Some(k) = decode_hex_key(&raw) {
                    if use_session_cache {
                        if let Ok(mut c) = CACHED_MASTER_KEY.lock() {
                            *c = Some(k);
                        }
                    }
                    return Ok(k);
                }
            }
            return Err(format!("Could not access the system keychain ({kc_err}). Unlock or allow Keychain access and try again."));
        }
    }

    if !allow_create {
        return Err("Environment variable encryption key is missing from the system keychain.".into());
    }
    if has_any_encrypted_store(config_dir) {
        return Err("Existing encrypted environment variables found, but their Keychain encryption key is missing. Refusing to overwrite.".into());
    }

    let mut key = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut key);
    let encoded = hex::encode(key);
    if kc_set(&encoded).is_err() {
        write_private_file(&fallback_path, encoded.as_bytes())?;
    }
    if use_session_cache {
        if let Ok(mut c) = CACHED_MASTER_KEY.lock() {
            *c = Some(key);
        }
    }
    Ok(key)
}

fn load_master_key(config_dir: &Path, allow_create: bool) -> Result<[u8; 32], String> {
    #[cfg(not(test))]
    {
        resolve_master_key(config_dir, allow_create, true, || secrets::get(KEY_NAME), |v| secrets::set(KEY_NAME, v))
    }
    #[cfg(test)]
    {
        resolve_master_key(config_dir, allow_create, false, || Ok(None), |_| Err("test keychain disabled".into()))
    }
}

fn read_store_unlocked(config_dir: &Path, conn_id: &str, site_slug: &str) -> Result<BTreeMap<String, StoredEnvEntry>, String> {
    let path = env_file_path(config_dir, conn_id, site_slug);
    let raw = match fs::read(&path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(BTreeMap::new()),
        Err(e) => return Err(e.to_string()),
    };
    if raw.len() < 12 + 16 {
        return Err("Encrypted environment variable file is truncated or corrupted.".into());
    }
    // Reading NEVER creates a new key!
    let master = load_master_key(config_dir, false)?;
    let unbound = UnboundKey::new(&AES_256_GCM, &master).map_err(|_| "invalid encryption key".to_string())?;
    let key = LessSafeKey::new(unbound);
    let mut nonce_bytes = [0u8; 12];
    nonce_bytes.copy_from_slice(&raw[..12]);
    let nonce = Nonce::assume_unique_for_key(nonce_bytes);
    let mut buf = raw[12..].to_vec();
    let aad = Aad::from(scope_id(conn_id, site_slug).into_bytes());
    let plain = key.open_in_place(nonce, aad, &mut buf).map_err(|_| "Could not decrypt this site's environment variables.".to_string())?;
    serde_json::from_slice::<BTreeMap<String, StoredEnvEntry>>(plain).map_err(|e| e.to_string())
}

fn write_store_unlocked(config_dir: &Path, conn_id: &str, site_slug: &str, map: &BTreeMap<String, StoredEnvEntry>) -> Result<(), String> {
    let path = env_file_path(config_dir, conn_id, site_slug);
    if map.is_empty() {
        let _ = crate::process_guard::remove_file_retry(&path);
        return Ok(());
    }
    let master = load_master_key(config_dir, true)?;
    let unbound = UnboundKey::new(&AES_256_GCM, &master).map_err(|_| "invalid encryption key".to_string())?;
    let key = LessSafeKey::new(unbound);
    let mut nonce_bytes = [0u8; 12];
    rand::thread_rng().fill_bytes(&mut nonce_bytes);
    let nonce = Nonce::assume_unique_for_key(nonce_bytes);
    let mut buf = serde_json::to_vec(map).map_err(|e| e.to_string())?;
    let aad = Aad::from(scope_id(conn_id, site_slug).into_bytes());
    key.seal_in_place_append_tag(nonce, aad, &mut buf).map_err(|_| "Failed to encrypt site environment variables.".to_string())?;

    let mut out = Vec::with_capacity(12 + buf.len());
    out.extend_from_slice(&nonce_bytes);
    out.extend_from_slice(&buf);
    write_private_file(&path, &out)
}

/// Returns decrypted, validated user-defined env vars for injecting into `astro dev` / `astro build`.
/// Returns `Err` if existing encrypted env vars cannot be decrypted (never silently returns empty).
pub fn load_for_process(config_dir: &Path, conn_id: &str, site_slug: &str) -> Result<Vec<(String, String)>, String> {
    let _lock = STORE_LOCK.lock().map_err(|_| "env store lock poisoned".to_string())?;
    let map = read_store_unlocked(config_dir, conn_id, site_slug)?;
    Ok(map
        .into_iter()
        .filter_map(|(k, entry)| {
            let key = validate_env_key(&k).ok()?;
            validate_env_value(&entry.value).ok()?;
            Some((key, entry.value))
        })
        .collect())
}

/// Returns masked summaries only — safe for UI lists and AI `list_env_vars` (which only sees keys).
pub fn list_summaries(config_dir: &Path, conn_id: &str, site_slug: &str) -> Result<Vec<EnvSummary>, String> {
    let _lock = STORE_LOCK.lock().map_err(|_| "env store lock poisoned".to_string())?;
    let map = read_store_unlocked(config_dir, conn_id, site_slug)?;
    Ok(map
        .into_iter()
        .filter(|(k, _)| !is_reserved_env_key(k))
        .map(|(key, entry)| EnvSummary {
            is_public: key.starts_with("PUBLIC_"),
            masked: mask_env_value(&entry.value),
            updated_at: entry.updated_at,
            key,
        })
        .collect())
}

fn no_store(mut res: Response) -> Response {
    res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    res
}

fn query_site(req: &Request<Body>) -> Option<String> {
    req.uri().query().and_then(|q| {
        url::form_urlencoded::parse(q.as_bytes())
            .find(|(k, _)| k == "site")
            .map(|(_, v)| v.trim().to_string())
            .filter(|s| !s.is_empty())
    })
}

#[derive(Deserialize)]
struct EnvPairInput {
    key: String,
    value: String,
}

#[derive(Deserialize)]
struct PutEnvBody {
    site: Option<String>,
    key: Option<String>,
    value: Option<String>,
    #[serde(default)]
    vars: Vec<EnvPairInput>,
}

/// Spawns dev server restart in its own task and only times out waiting for it (never cancels the
/// restart mid-flight, which would leave state stuck on `"starting"`).
async fn restart_dev_if_active(st: &Shared, conn: &crate::settings::Connection, site_slug: &str) {
    if conn.active_site_slug() == site_slug && matches!(st.dev.status().state, "starting" | "ready" | "error") {
        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        let (st2, conn2) = (st.clone(), conn.clone());
        tokio::spawn(async move {
            st2.dev.restart(&st2, &conn2).await;
            let _ = tx.send(());
        });
        let _ = tokio::time::timeout(std::time::Duration::from_secs(20), rx).await;
    }
}

pub async fn handle(st: &Shared, method: &Method, rest: &[&str], req: Request<Body>) -> Response {
    let Some(conn) = st.active() else {
        return error(StatusCode::CONFLICT, "no_connection", "No active site connection.");
    };
    let q_site = query_site(&req);
    let site_slug = q_site.unwrap_or_else(|| conn.active_site_slug());

    match (method.clone(), rest) {
        (Method::GET, []) => match list_summaries(&st.config_dir, &conn.id, &site_slug) {
            Ok(vars) => no_store(json_response(StatusCode::OK, json!({ "vars": vars }))),
            Err(e) => error(StatusCode::INTERNAL_SERVER_ERROR, "env_read_failed", &e),
        },
        (Method::GET, ["sync-payload"]) => match load_for_process(&st.config_dir, &conn.id, &site_slug) {
            Ok(list) => {
                let master = if list.is_empty() { Ok([0u8; 32]) } else { load_master_key(&st.config_dir, false) };
                let master = match master {
                    Ok(k) => k,
                    Err(e) => return error(StatusCode::INTERNAL_SERVER_ERROR, "env_read_failed", &e),
                };
                let pairs: Vec<Value> = list
                    .into_iter()
                    .map(|(k, v)| json!({ "digest": value_digest(&master, &scope_id(&conn.id, &site_slug), &k, &v), "key": k, "value": v }))
                    .collect();
                no_store(json_response(StatusCode::OK, json!({ "vars": pairs })))
            }
            Err(e) => error(StatusCode::INTERNAL_SERVER_ERROR, "env_read_failed", &e),
        },
        (Method::GET, [raw_key, "reveal"]) => {
            let key = match validate_env_key(raw_key) {
                Ok(k) => k,
                Err(e) => return error(StatusCode::BAD_REQUEST, "invalid_env_key", &e),
            };
            let res = {
                let Ok(_lock) = STORE_LOCK.lock() else {
                    return error(StatusCode::INTERNAL_SERVER_ERROR, "lock_failed", "Environment store lock poisoned.");
                };
                read_store_unlocked(&st.config_dir, &conn.id, &site_slug)
            };
            match res {
                Ok(map) => match map.get(&key) {
                    Some(entry) => no_store(json_response(StatusCode::OK, json!({ "key": key, "value": entry.value }))),
                    None => error(StatusCode::NOT_FOUND, "env_not_found", "Environment variable not found."),
                },
                Err(e) => error(StatusCode::INTERNAL_SERVER_ERROR, "env_read_failed", &e),
            }
        }
        (Method::PUT, []) => {
            let bytes = match axum::body::to_bytes(req.into_body(), MAX_BODY_BYTES).await {
                Ok(b) => b,
                Err(_) => return error(StatusCode::BAD_REQUEST, "invalid_body", "Request too large."),
            };
            let body: PutEnvBody = match serde_json::from_slice(&bytes) {
                Ok(b) => b,
                Err(_) => return error(StatusCode::BAD_REQUEST, "invalid_json", "Expected JSON with key/value or vars."),
            };
            let target_site = body.site.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string).unwrap_or(site_slug);
            let mut items = body.vars;
            if items.is_empty() {
                if let Some(k) = body.key {
                    items.push(EnvPairInput { key: k, value: body.value.unwrap_or_default() });
                }
            }
            if items.is_empty() {
                return error(StatusCode::BAD_REQUEST, "empty_vars", "Provide at least one environment variable.");
            }
            let validated: Vec<(String, String)> = {
                let mut v = Vec::with_capacity(items.len());
                for item in items {
                    let key = match validate_env_key(&item.key) {
                        Ok(k) => k,
                        Err(e) => return error(StatusCode::BAD_REQUEST, "invalid_env_key", &e),
                    };
                    if let Err(e) = validate_env_value(&item.value) {
                        return error(StatusCode::BAD_REQUEST, "invalid_env_value", &e);
                    }
                    v.push((key, item.value));
                }
                v
            };

            let write_res: Result<Vec<EnvSummary>, (StatusCode, &'static str, String)> = (|| {
                let _lock = STORE_LOCK.lock().map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "lock_failed", "Lock poisoned.".into()))?;
                let mut map = read_store_unlocked(&st.config_dir, &conn.id, &target_site)
                    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, "env_read_failed", e))?;
                let now = now_iso_utc();
                for (key, value) in validated {
                    map.insert(key, StoredEnvEntry { value, updated_at: now.clone() });
                }
                if map.len() > MAX_ENV_VARS {
                    return Err((StatusCode::BAD_REQUEST, "too_many_env_vars", "A site can have at most 50 environment variables.".into()));
                }
                write_store_unlocked(&st.config_dir, &conn.id, &target_site, &map)
                    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, "env_write_failed", e))?;
                Ok(map
                    .into_iter()
                    .filter(|(k, _)| !is_reserved_env_key(k))
                    .map(|(key, entry)| EnvSummary {
                        is_public: key.starts_with("PUBLIC_"),
                        masked: mask_env_value(&entry.value),
                        updated_at: entry.updated_at,
                        key,
                    })
                    .collect())
            })();

            match write_res {
                Ok(vars) => {
                    restart_dev_if_active(st, &conn, &target_site).await;
                    no_store(json_response(StatusCode::OK, json!({ "vars": vars })))
                }
                Err((status, code, msg)) => error(status, code, &msg),
            }
        }
        (Method::DELETE, [raw_key]) => {
            let key = match validate_env_key(raw_key) {
                Ok(k) => k,
                Err(e) => return error(StatusCode::BAD_REQUEST, "invalid_env_key", &e),
            };
            let del_res: Result<(), String> = (|| {
                let _lock = STORE_LOCK.lock().map_err(|_| "Lock poisoned.".to_string())?;
                let mut map = read_store_unlocked(&st.config_dir, &conn.id, &site_slug)?;
                map.remove(&key);
                write_store_unlocked(&st.config_dir, &conn.id, &site_slug, &map)
            })();
            if let Err(e) = del_res {
                return error(StatusCode::INTERNAL_SERVER_ERROR, "env_write_failed", &e);
            }
            restart_dev_if_active(st, &conn, &site_slug).await;
            no_store(json_response(StatusCode::OK, json!({ "ok": true })))
        }
        _ => error(StatusCode::NOT_FOUND, "not_found", "Unknown site-env route."),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    #[test]
    fn validates_keys_and_blocks_reserved_platform_vars() {
        assert_eq!(validate_env_key("PUBLIC_POSTHOG_KEY").unwrap(), "PUBLIC_POSTHOG_KEY");
        assert_eq!(validate_env_key("RESEND_API_KEY").unwrap(), "RESEND_API_KEY");
        assert!(validate_env_key("OVERTCMS_URL").is_err());
        assert!(validate_env_key("OVERTCMS_SITE").is_err());
        assert!(validate_env_key("SITE_URL").is_err());
        assert!(validate_env_key("NODE_OPTIONS").is_err());
        assert!(validate_env_key("LD_PRELOAD").is_err());
        assert!(validate_env_key("DYLD_INSERT_LIBRARIES").is_err());
        assert!(validate_env_key("lowercase_key").is_err());
        assert!(validate_env_key("1BAD").is_err());
        assert!(validate_env_value("ok_value").is_ok());
        assert!(validate_env_value("bad\0val").is_err());

        for win_var in [
            "SYSTEMROOT",
            "WINDIR",
            "COMSPEC",
            "PATHEXT",
            "SYSTEMDRIVE",
            "PROGRAMDATA",
            "USERPROFILE",
            "APPDATA",
            "LOCALAPPDATA",
            "TEMP",
            "TMP",
        ] {
            assert!(is_reserved_env_key(win_var), "{win_var}");
            assert!(is_reserved_env_key(&win_var.to_ascii_lowercase()), "lowercase {win_var}");
            assert!(validate_env_key(win_var).is_err(), "validate {win_var}");
        }
    }

    #[test]
    fn masks_and_scrubs_secret_values() {
        assert_eq!(mask_env_value(""), "");
        assert_eq!(mask_env_value("short"), "••••••••");
        assert_eq!(mask_env_value("phc_1234567890abcd"), "••••abcd");
        let vars = vec![
            ("GITHUB_TOKEN".into(), "ghp_supersecret123".into()),
            ("TINY".into(), "12345".into()),
        ];
        assert_eq!(
            scrub_known_secrets("Error using ghp_supersecret123 and 12345", &vars),
            "Error using [GITHUB_TOKEN] and 12345"
        );
        assert!(now_iso_utc().ends_with('Z') && now_iso_utc().contains('T'));
    }

    #[test]
    fn failed_keychain_read_never_overwrites_existing_key_or_destroys_store() {
        let tmp = std::env::temp_dir().join(format!("overtcms-site-env-kc-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let fake_kc = RefCell::new(None::<String>);
        let set_calls = RefCell::new(0usize);

        // Initial key creation succeeds into fake keychain.
        let k1 = resolve_master_key(
            &tmp,
            true,
            false,
            || Ok(fake_kc.borrow().clone()),
            |v| {
                *set_calls.borrow_mut() += 1;
                *fake_kc.borrow_mut() = Some(v.to_string());
                Ok(())
            },
        )
        .expect("create key");
        assert_eq!(*set_calls.borrow(), 1);

        // Simulated denied/locked keychain read MUST fail and NEVER call kc_set!
        let denied = resolve_master_key(
            &tmp,
            true,
            false,
            || Err("user denied keychain access".into()),
            |_| {
                *set_calls.borrow_mut() += 1;
                Ok(())
            },
        );
        assert!(denied.is_err());
        assert_eq!(*set_calls.borrow(), 1, "must never overwrite keychain on denied read");

        // Once keychain is unlocked again, the original key is intact.
        let k2 = resolve_master_key(&tmp, false, false, || Ok(fake_kc.borrow().clone()), |_| Ok(())).expect("read original key");
        assert_eq!(k1, k2);

        // Even if keychain reports NoEntry while an encrypted file exists, refusing creation protects data.
        fs::create_dir_all(env_dir(&tmp)).unwrap();
        fs::write(env_dir(&tmp).join("existing.enc"), b"012345678901234567890123456789").unwrap();
        let refused = resolve_master_key(&tmp, true, false, || Ok(None), |_| Ok(()));
        assert!(refused.is_err());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn encrypts_and_isolates_env_vars_per_site() {
        let tmp = std::env::temp_dir().join(format!("overtcms-site-env-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let mut map = BTreeMap::new();
        map.insert("PUBLIC_POSTHOG_KEY".into(), StoredEnvEntry { value: "phc_test_9999".into(), updated_at: now_iso_utc() });
        map.insert("RESEND_API_KEY".into(), StoredEnvEntry { value: "re_secret_1234".into(), updated_at: now_iso_utc() });
        write_store_unlocked(&tmp, "conn1", "site-a", &map).expect("write store");

        let disk = fs::read(env_file_path(&tmp, "conn1", "site-a")).expect("read encrypted file");
        assert!(!String::from_utf8_lossy(&disk).contains("re_secret_1234"));

        assert!(load_for_process(&tmp, "conn1", "site-b").unwrap().is_empty());

        let loaded = load_for_process(&tmp, "conn1", "site-a").unwrap();
        assert_eq!(loaded.len(), 2);
        let summaries = list_summaries(&tmp, "conn1", "site-a").expect("summaries");
        assert_eq!(summaries.len(), 2);
        assert!(summaries.iter().any(|s| s.key == "PUBLIC_POSTHOG_KEY" && s.is_public && s.masked == "••••9999"));
        assert!(summaries.iter().any(|s| s.key == "RESEND_API_KEY" && !s.is_public && s.masked == "••••1234"));

        // The digest of a value is steady, differs per value, key, site and keychain key, and is not a bare hash.
        let d = value_digest(&[1; 32], "conn1:site-a", "FLAG", "on");
        assert_eq!(d, value_digest(&[1; 32], "conn1:site-a", "FLAG", "on"));
        for other in [value_digest(&[1; 32], "conn1:site-a", "FLAG", "off"), value_digest(&[1; 32], "conn1:site-a", "FLAG2", "on"), value_digest(&[1; 32], "conn1:site-b", "FLAG", "on"), value_digest(&[2; 32], "conn1:site-a", "FLAG", "on")] {
            assert_ne!(d, other);
        }
        assert_ne!(d, hex::encode(digest(&SHA256, b"on").as_ref()));

        // Deleting the site for good removes only its own file, and doing it twice is fine.
        write_store_unlocked(&tmp, "conn1", "site-b", &map).expect("write store");
        forget(&tmp, "conn1", "site-a").unwrap();
        forget(&tmp, "conn1", "site-a").unwrap();
        assert!(!env_file_path(&tmp, "conn1", "site-a").exists());
        assert_eq!(load_for_process(&tmp, "conn1", "site-b").unwrap().len(), 2);

        let _ = fs::remove_dir_all(&tmp);
    }
}
