//! Starter templates for Studio Desktop.
//!
//! Reads the official `OvertCMS/templates` `registry.json` live (with an embedded build-time
//! snapshot as offline fallback) and unpacks the latest template directly from
//! `OvertCMS/templates` `main` (falling back to bundled zips when offline).

use serde_json::{json, Value};
use std::fs;
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

const REGISTRY_URLS: &[&str] = &[
    "https://overtcms.github.io/templates/registry.json",
    "https://raw.githubusercontent.com/OvertCMS/templates/main/registry.json",
];
const REPO_ARCHIVE_URL: &str = "https://codeload.github.com/OvertCMS/templates/zip/refs/heads/main";
const CACHE_TTL: Duration = Duration::from_secs(5 * 60);
const MAX_REGISTRY_BYTES: usize = 2 * 1024 * 1024;
const MAX_ARCHIVE_BYTES: usize = 32 * 1024 * 1024;
const MAX_EXTRACTED_BYTES: usize = 32 * 1024 * 1024;

const FALLBACK_REGISTRY_JSON: &[u8] = include_bytes!("../../templates/registry.json");
const BLANK_ZIP: &[u8] = include_bytes!("../../templates/blank.zip");
const DOCK_ZIP: &[u8] = include_bytes!("../../templates/dock.zip");
const DOCS_ZIP: &[u8] = include_bytes!("../../templates/docs.zip");
const LEDGER_ZIP: &[u8] = include_bytes!("../../templates/ledger.zip");

#[derive(Clone)]
struct CachedTemplates {
    items: Vec<CatalogEntry>,
    fetched_at: Instant,
}

#[derive(Clone)]
struct CachedArchive {
    bytes: Vec<u8>,
    fetched_at: Instant,
}

#[derive(Clone, Debug)]
struct CatalogEntry {
    slug: String,
    path: String,
    dto: Value,
}

static REGISTRY_CACHE: OnceLock<Mutex<Option<CachedTemplates>>> = OnceLock::new();
static ARCHIVE_CACHE: OnceLock<Mutex<Option<CachedArchive>>> = OnceLock::new();

fn registry_cache() -> &'static Mutex<Option<CachedTemplates>> {
    REGISTRY_CACHE.get_or_init(|| Mutex::new(None))
}

fn archive_cache() -> &'static Mutex<Option<CachedArchive>> {
    ARCHIVE_CACHE.get_or_init(|| Mutex::new(None))
}

fn parse_registry(bytes: &[u8]) -> Option<Vec<CatalogEntry>> {
    let doc: Value = serde_json::from_slice(bytes).ok()?;
    let templates = doc.get("templates")?.as_array()?;
    let mut out = Vec::new();
    for entry in templates {
        let kind = entry.get("kind").and_then(Value::as_str).unwrap_or("").trim();
        let framework = entry.get("framework").and_then(Value::as_str).unwrap_or("").trim();
        let runtime = entry.get("runtime").and_then(Value::as_str).unwrap_or("").trim();
        if !kind.eq_ignore_ascii_case("client") || !framework.eq_ignore_ascii_case("astro") || !runtime.eq_ignore_ascii_case("static") {
            continue;
        }
        let slug = entry.get("slug").and_then(Value::as_str).unwrap_or("").trim().to_string();
        if slug.is_empty() || !slug.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
            continue;
        }
        let name = entry.get("name").and_then(Value::as_str).unwrap_or(&slug).trim().to_string();
        let summary = entry.get("summary").and_then(Value::as_str).unwrap_or("").trim().to_string();
        let category = entry.get("category").and_then(Value::as_str).unwrap_or("").trim().to_string();
        let path = entry
            .get("path")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.trim_matches('/').to_string())
            .unwrap_or_else(|| format!("clients/{slug}"));
        let author_name = entry
            .get("author")
            .and_then(|a| a.get("name"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("OvertCMS")
            .to_string();
        let author_url = entry
            .get("author")
            .and_then(|a| a.get("url"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| s.starts_with("https://") || s.starts_with("http://"))
            .map(str::to_string);
        let demo_url = entry
            .get("links")
            .and_then(|l| l.get("demo"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| s.starts_with("https://") || s.starts_with("http://"))
            .map(str::to_string);
        let tags: Vec<String> = entry
            .get("tags")
            .and_then(Value::as_array)
            .map(|arr| arr.iter().filter_map(Value::as_str).map(str::to_string).collect())
            .unwrap_or_default();
        let inspired_by: Vec<Value> = entry
            .get("inspiredBy")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|c| {
                        let cname = c.get("name").and_then(Value::as_str)?.trim();
                        let curl = c.get("url").and_then(Value::as_str)?.trim();
                        if cname.is_empty() || !(curl.starts_with("https://") || curl.starts_with("http://")) {
                            return None;
                        }
                        Some(json!({ "name": cname, "url": curl }))
                    })
                    .collect()
            })
            .unwrap_or_default();

        let mut obj = json!({
            "slug": slug,
            "name": name,
            "summary": summary,
            "category": category,
            "tags": tags,
            "framework": "Astro",
            "authorName": author_name,
        });
        if let Some(m) = obj.as_object_mut() {
            if let Some(u) = author_url {
                m.insert("authorUrl".into(), Value::String(u));
            }
            if let Some(u) = demo_url {
                m.insert("demoUrl".into(), Value::String(u));
            }
            if !inspired_by.is_empty() {
                m.insert("inspiredBy".into(), Value::Array(inspired_by));
            }
        }
        out.push(CatalogEntry { slug, path, dto: obj });
    }
    Some(out)
}

fn fallback_entries() -> Vec<CatalogEntry> {
    parse_registry(FALLBACK_REGISTRY_JSON).unwrap_or_default()
}

async fn load_catalog(http: &reqwest::Client) -> Vec<CatalogEntry> {
    if let Ok(guard) = registry_cache().lock() {
        if let Some(cached) = guard.as_ref() {
            if cached.fetched_at.elapsed() < CACHE_TTL {
                return cached.items.clone();
            }
        }
    }

    for url in REGISTRY_URLS {
        let resp = http
            .get(*url)
            .header("Accept", "application/json")
            .header("User-Agent", "OvertCMS-Studio")
            .timeout(Duration::from_secs(4))
            .send()
            .await;
        let Ok(r) = resp else { continue };
        if !r.status().is_success() {
            continue;
        }
        let Ok(bytes) = r.bytes().await else { continue };
        if bytes.len() > MAX_REGISTRY_BYTES {
            continue;
        }
        if let Some(items) = parse_registry(&bytes) {
            if !items.is_empty() {
                if let Ok(mut guard) = registry_cache().lock() {
                    *guard = Some(CachedTemplates {
                        items: items.clone(),
                        fetched_at: Instant::now(),
                    });
                }
                return items;
            }
        }
    }

    if let Ok(guard) = registry_cache().lock() {
        if let Some(cached) = guard.as_ref() {
            return cached.items.clone();
        }
    }
    fallback_entries()
}

/// Returns Studio-compatible templates from the live `OvertCMS/templates` registry,
/// falling back to the embedded build-time snapshot when offline.
pub async fn list_live(http: &reqwest::Client) -> Value {
    let items: Vec<Value> = load_catalog(http).await.into_iter().map(|e| e.dto).collect();
    Value::Array(items)
}

pub fn zip_for(slug: &str) -> Option<&'static [u8]> {
    match slug.trim().to_ascii_lowercase().as_str() {
        "" | "blank" => Some(BLANK_ZIP),
        "dock" => Some(DOCK_ZIP),
        "docs" => Some(DOCS_ZIP),
        "ledger" => Some(LEDGER_ZIP),
        _ => None,
    }
}

/// For a site's folder that becomes the person's own Git repository: no packages, builds or secrets.
const GITIGNORE: &str = "node_modules/\ndist/\n.astro/\n.preview-dist*/\n.overtcms/\n.agents/\n.env\n.env.*\n!.env.example\n.DS_Store\n";

/// The seed with a new id for every entry, in the same order, and every reference following along.
pub fn with_fresh_ids(seed: &[u8]) -> Vec<u8> {
    let Ok(mut text) = String::from_utf8(seed.to_vec()) else { return seed.to_vec() };
    let mut ids: Vec<String> = text
        .lines()
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .filter(|r| r["type"] == "entry")
        .filter_map(|r| r["data"]["id"].as_str().map(str::to_string))
        .filter(|id| id.len() == 36)
        .collect();
    ids.sort();
    ids.dedup();
    use rand::RngCore;
    let mut b = [0u8; 8];
    rand::thread_rng().fill_bytes(&mut b);
    let r = hex::encode(b);
    let ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0) & 0xffff_ffff_ffff;
    let t = format!("{ms:012x}");
    for (i, id) in ids.iter().enumerate() {
        // UUIDv7: the time, then random bits, then the entry's place.
        let fresh = format!("{}-{}-7{}-8{}-{}{i:04x}", &t[..8], &t[8..], &r[..3], &r[3..6], &r[6..14]);
        text = text.replace(id.as_str(), &fresh);
    }
    text.into_bytes()
}

pub struct UnpackedStarter {
    pub schema_json: Option<Vec<u8>>,
    pub seed_ndjson: Option<Vec<u8>>,
}

fn finalize_unpacked(dest: &Path) -> UnpackedStarter {
    let ignore = dest.join(".gitignore");
    if !ignore.exists() {
        let _ = fs::write(&ignore, GITIGNORE);
    }
    let schema_path = dest.join("schema").join("schema.json");
    let seed_path = dest.join("schema").join("seed.ndjson");
    UnpackedStarter {
        schema_json: schema_path.is_file().then(|| fs::read(&schema_path).ok()).flatten(),
        seed_ndjson: seed_path.is_file().then(|| fs::read(&seed_path).ok()).flatten(),
    }
}

/// Safely extracts a subdirectory (such as `clients/dock`) from a GitHub repository `.zip`
/// archive into `dest`, stripping the repository's top-level folder (`templates-main/`).
fn unpack_subdir(zip_bytes: &[u8], subdir: &str, dest: &Path) -> Result<(), String> {
    let subdir_parts: Vec<&str> = subdir
        .split('/')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    if subdir_parts.is_empty() || subdir_parts.iter().any(|p| *p == "." || *p == "..") {
        return Err(format!("Invalid template path \"{subdir}\"."));
    }

    let mut archive = zip::ZipArchive::new(Cursor::new(zip_bytes)).map_err(|e| format!("Could not read template archive: {e}"))?;
    let mut entries: Vec<(usize, PathBuf)> = Vec::new();
    for i in 0..archive.len() {
        let f = archive.by_index(i).map_err(|e| e.to_string())?;
        let is_link = f.unix_mode().is_some_and(|m| m & 0o170000 == 0o120000);
        if f.is_dir() || is_link {
            continue;
        }
        let Ok(name) = f.name() else { continue };
        if name.contains('\0') || name.starts_with('/') || name.starts_with('\\') {
            continue;
        }
        let norm = name.replace('\\', "/");
        let comps: Vec<String> = norm
            .split('/')
            .filter(|s| !s.is_empty() && *s != ".")
            .map(str::to_string)
            .collect();
        if comps.is_empty() || comps.iter().any(|seg| seg == "..") {
            continue;
        }
        if comps[0].as_bytes().get(1) == Some(&b':') && comps[0].as_bytes()[0].is_ascii_alphabetic() {
            continue;
        }
        // Strip the single top-level GitHub archive directory (e.g. `templates-main/`).
        if comps.len() <= 1 + subdir_parts.len() {
            continue;
        }
        let matches = subdir_parts
            .iter()
            .enumerate()
            .all(|(idx, expected)| comps[idx + 1] == *expected);
        if !matches {
            continue;
        }
        let rel_parts = &comps[1 + subdir_parts.len()..];
        let skip = rel_parts.iter().any(|s| {
            let hidden = s.starts_with('.') && s != ".env.example";
            hidden || matches!(s.as_str(), "node_modules" | "dist" | ".astro" | ".git")
        });
        if skip {
            continue;
        }
        for seg in rel_parts {
            if crate::process_guard::is_windows_reserved_name(seg)
                || seg.split('.').next().is_some_and(|stem| crate::process_guard::is_windows_reserved_name(stem.trim_end_matches(' ')))
                || crate::process_guard::has_invalid_ntfs_chars(seg)
                || seg.ends_with('.')
                || seg.ends_with(' ')
            {
                return Err(format!("Template archive contains a file name this computer cannot store ({}).", rel_parts.join("/")));
            }
        }
        let mut rel = PathBuf::new();
        for part in rel_parts {
            rel.push(part);
        }
        entries.push((i, rel));
    }

    if entries.is_empty() {
        return Err(format!("Template folder \"{subdir}\" was not found in the archive."));
    }

    fs::create_dir_all(dest).map_err(|e| format!("Could not create site folder: {e}"))?;
    let mut total = 0usize;
    for (i, rel) in entries {
        let mut f = archive.by_index(i).map_err(|e| e.to_string())?;
        let mut buf = Vec::with_capacity((f.size() as usize).min(256 * 1024));
        f.by_ref()
            .take((MAX_EXTRACTED_BYTES + 1) as u64)
            .read_to_end(&mut buf)
            .map_err(|e| e.to_string())?;
        total += buf.len();
        if total > MAX_EXTRACTED_BYTES {
            return Err("Template archive is larger than expected.".into());
        }
        let out = dest.join(&rel);
        if let Some(parent) = out.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        fs::write(&out, &buf).map_err(|e| e.to_string())?;
    }
    Ok(())
}

async fn download_repo_archive(http: &reqwest::Client) -> Result<Vec<u8>, String> {
    if let Ok(guard) = archive_cache().lock() {
        if let Some(cached) = guard.as_ref() {
            if cached.fetched_at.elapsed() < CACHE_TTL {
                return Ok(cached.bytes.clone());
            }
        }
    }

    let resp = http
        .get(REPO_ARCHIVE_URL)
        .header("User-Agent", "OvertCMS-Studio")
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .map_err(|e| format!("Could not reach OvertCMS/templates: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("OvertCMS/templates returned HTTP {}", resp.status()));
    }
    let bytes = resp.bytes().await.map_err(|e| format!("Could not read template archive: {e}"))?;
    if bytes.len() > MAX_ARCHIVE_BYTES {
        return Err("OvertCMS/templates archive exceeded size limit.".into());
    }
    let vec = bytes.to_vec();
    if let Ok(mut guard) = archive_cache().lock() {
        *guard = Some(CachedArchive {
            bytes: vec.clone(),
            fetched_at: Instant::now(),
        });
    }
    Ok(vec)
}

/// Unpacks a bundled starter template into `dest`, returning `schema/schema.json` and
/// `schema/seed.ndjson` bytes when present so Core can apply the schema before seeding.
pub fn unpack_template(slug: &str, dest: &Path) -> Result<UnpackedStarter, String> {
    let bytes = zip_for(slug).ok_or_else(|| format!("Unknown starter template \"{slug}\"."))?;
    fs::create_dir_all(dest).map_err(|e| format!("Could not create site folder: {e}"))?;
    super::sync::unpack(bytes, dest)?;
    Ok(finalize_unpacked(dest))
}

/// Unpacks the latest template from `OvertCMS/templates` `main` into `dest`, falling back to
/// the bundled archive when offline. `"blank"` always uses the built-in blank starter.
pub async fn unpack_template_live(http: &reqwest::Client, slug: &str, dest: &Path) -> Result<UnpackedStarter, String> {
    let clean = slug.trim().to_ascii_lowercase();
    if clean.is_empty() || clean == "blank" {
        let d = dest.to_path_buf();
        return tokio::task::spawn_blocking(move || unpack_template("blank", &d))
            .await
            .map_err(|e| e.to_string())?;
    }

    let catalog = load_catalog(http).await;
    let template_path = catalog
        .iter()
        .find(|e| e.slug.eq_ignore_ascii_case(&clean))
        .map(|e| e.path.clone())
        .or_else(|| zip_for(&clean).map(|_| format!("clients/{clean}")));

    let Some(subdir) = template_path else {
        return Err(format!("Unknown starter template \"{slug}\"."));
    };

    if let Ok(archive_bytes) = download_repo_archive(http).await {
        let d = dest.to_path_buf();
        let sub = subdir.clone();
        let extracted = tokio::task::spawn_blocking(move || {
            unpack_subdir(&archive_bytes, &sub, &d)?;
            Ok::<UnpackedStarter, String>(finalize_unpacked(&d))
        })
        .await
        .map_err(|e| e.to_string())?;
        if extracted.is_ok() {
            return extracted;
        }
        // Clean up any partial live extraction before falling back.
        let _ = crate::process_guard::remove_dir_all_retry(dest);
    }

    if zip_for(&clean).is_some() {
        let d = dest.to_path_buf();
        return tokio::task::spawn_blocking(move || unpack_template(&clean, &d))
            .await
            .map_err(|e| e.to_string())?;
    }

    Err(format!("Could not download template \"{slug}\" from OvertCMS/templates. Check your internet connection and try again."))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn fallback_registry_lists_cleaned_templates_with_live_demo_links() {
        let entries = fallback_entries();
        let slugs: Vec<&str> = entries.iter().map(|e| e.slug.as_str()).collect();
        assert!(slugs.contains(&"dock"));
        assert!(slugs.contains(&"docs"));
        assert!(slugs.contains(&"ledger"));
        assert!(!slugs.contains(&"default"));

        let dock = entries.iter().find(|e| e.slug == "dock").unwrap();
        assert_eq!(dock.dto["demoUrl"].as_str(), Some("https://overtcms.github.io/templates/demos/dock/"));
        assert!(dock.dto["summary"].as_str().unwrap_or("").to_lowercase().contains("portfolio"));
        assert_eq!(dock.dto["inspiredBy"][0]["name"].as_str(), Some("Dillion Verma"));

        let docs = entries.iter().find(|e| e.slug == "docs").unwrap();
        assert_eq!(docs.dto["demoUrl"].as_str(), Some("https://overtcms.github.io/templates/demos/docs/"));

        let ledger = entries.iter().find(|e| e.slug == "ledger").unwrap();
        assert_eq!(ledger.dto["demoUrl"].as_str(), Some("https://overtcms.github.io/templates/demos/ledger/"));
        assert_eq!(ledger.dto["inspiredBy"][0]["name"].as_str(), Some("Benji Taylor"));
    }

    #[test]
    fn unpack_subdir_extracts_only_target_template_and_skips_unsafe_paths() {
        let mut buf = Cursor::new(Vec::new());
        {
            let mut z = zip::ZipWriter::new(&mut buf);
            let opts = zip::write::SimpleFileOptions::default();
            z.start_file("templates-main/clients/dock/package.json", opts).unwrap();
            z.write_all(br#"{"name":"dock"}"#).unwrap();
            z.start_file("templates-main/clients/dock/.env.example", opts).unwrap();
            z.write_all(b"OVERTCMS_URL=http://127.0.0.1:8080\n").unwrap();
            z.start_file("templates-main/clients/dock/node_modules/x.js", opts).unwrap();
            z.write_all(b"skip").unwrap();
            z.start_file("templates-main/clients/ledger/package.json", opts).unwrap();
            z.write_all(br#"{"name":"ledger"}"#).unwrap();
            z.start_file("templates-main/clients/dock/../../escape.txt", opts).unwrap();
            z.write_all(b"bad").unwrap();
            z.finish().unwrap();
        }
        let dir = std::env::temp_dir().join(format!("studio-subdir-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        unpack_subdir(buf.get_ref(), "clients/dock", &dir).unwrap();
        assert_eq!(fs::read_to_string(dir.join("package.json")).unwrap(), r#"{"name":"dock"}"#);
        assert!(dir.join(".env.example").is_file());
        assert!(!dir.join("node_modules").exists());
        assert!(!dir.join("escape.txt").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn unpack_subdir_rejects_windows_reserved_names_and_invalid_ntfs_chars() {
        let make_zip = |entry: &str| {
            let mut buf = Cursor::new(Vec::new());
            {
                let mut z = zip::ZipWriter::new(&mut buf);
                let opts = zip::write::SimpleFileOptions::default();
                z.start_file("templates-main/clients/dock/package.json", opts).unwrap();
                z.write_all(b"{}").unwrap();
                z.start_file(entry, opts).unwrap();
                z.write_all(b"bad").unwrap();
                z.finish().unwrap();
            }
            buf.into_inner()
        };
        let dir = std::env::temp_dir().join(format!("studio-subdir-reserved-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);

        for bad in [
            "templates-main/clients/dock/src/CON.astro",
            r"templates-main\clients\dock\src\NUL.txt",
            "templates-main/clients/dock/src/bad?.astro",
            "templates-main/clients/dock/src/trailing.",
        ] {
            assert!(unpack_subdir(&make_zip(bad), "clients/dock", &dir).is_err(), "expected rejection for {bad}");
            assert!(!dir.exists());
        }

        // Backslash-separated valid path normalizes cleanly.
        unpack_subdir(&make_zip(r"templates-main\clients\dock\src\Header.astro"), "clients/dock", &dir).unwrap();
        assert!(dir.join("src/Header.astro").is_file());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_starter_gets_its_own_ids_each_time() {
        for slug in ["dock", "docs", "ledger"] {
            let dir = std::env::temp_dir().join(format!("studio-tpl-{slug}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&dir);
            let seed = unpack_template(slug, &dir).unwrap().seed_ndjson.unwrap();
            assert!(fs::read_to_string(dir.join(".gitignore")).unwrap().contains(".env"));
            let ids = |b: &[u8]| -> Vec<String> {
                std::str::from_utf8(b)
                    .unwrap()
                    .lines()
                    .filter_map(|l| serde_json::from_str::<Value>(l).ok())
                    .filter(|r| r["type"] == "entry")
                    .map(|r| r["data"]["id"].as_str().unwrap().to_string())
                    .collect()
            };
            let (old, a, b) = (ids(&seed), with_fresh_ids(&seed), with_fresh_ids(&seed));
            let (ia, ib) = (ids(&a), ids(&b));
            assert_eq!(ia.len(), old.len());
            assert!(ia.iter().all(|i| i.len() == 36 && !old.contains(i) && !ib.contains(i)));
            // Same order, and no reference left pointing at an old id.
            let rank = |v: &[String]| {
                let mut s = v.to_vec();
                s.sort();
                v.iter().map(|i| s.iter().position(|x| x == i).unwrap()).collect::<Vec<_>>()
            };
            assert_eq!(rank(&ia), rank(&old));
            let text = String::from_utf8(a).unwrap();
            assert!(old.iter().all(|i| !text.contains(i.as_str())));
            let _ = fs::remove_dir_all(&dir);
        }
    }
}
