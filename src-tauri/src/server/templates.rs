//! Built-in local starter templates (`blank`, `ledger`, `dock`) packaged into Studio Desktop
//! so creating unlimited local sites works offline with zero server calls.

use serde_json::{json, Value};
use std::fs;
use std::path::Path;

const BLANK_ZIP: &[u8] = include_bytes!("../../templates/blank.zip");
const LEDGER_ZIP: &[u8] = include_bytes!("../../templates/ledger.zip");
const DOCK_ZIP: &[u8] = include_bytes!("../../templates/dock.zip");

pub fn list() -> Value {
    json!([
        {
            "slug": "ledger",
            "name": "Ledger",
            "summary": "A quiet, ledger-style personal site and journal with writing, projects, and dark mode.",
            "category": "Personal & Journal",
            "framework": "Astro",
            "inspiredBy": [{ "name": "benji.org", "url": "https://benji.org" }],
        },
        {
            "slug": "dock",
            "name": "Dock",
            "summary": "Clean technical documentation with sidebar navigation, search, code blocks, and guides.",
            "category": "Documentation",
            "framework": "Astro",
            "inspiredBy": [{ "name": "Stripe Docs", "url": "https://docs.stripe.com" }],
        }
    ])
}

pub fn zip_for(slug: &str) -> Option<&'static [u8]> {
    match slug.trim().to_ascii_lowercase().as_str() {
        "" | "blank" => Some(BLANK_ZIP),
        "ledger" => Some(LEDGER_ZIP),
        "dock" => Some(DOCK_ZIP),
        _ => None,
    }
}

/// Unpacks a built-in starter template into `dest`, returning `schema/seed.ndjson` bytes if present.
pub fn unpack_template(slug: &str, dest: &Path) -> Result<Option<Vec<u8>>, String> {
    let bytes = zip_for(slug).ok_or_else(|| format!("Unknown starter template \"{slug}\"."))?;
    fs::create_dir_all(dest).map_err(|e| format!("Could not create site folder: {e}"))?;
    super::sync::unpack(bytes, dest)?;
    let seed_path = dest.join("schema").join("seed.ndjson");
    let seed = if seed_path.is_file() { fs::read(&seed_path).ok() } else { None };
    Ok(seed)
}
