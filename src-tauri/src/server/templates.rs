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

/// Unpacks a built-in starter template into `dest`, returning `schema/schema.json` and
/// `schema/seed.ndjson` bytes when present so Core can apply the schema before seeding (N5).
pub fn unpack_template(slug: &str, dest: &Path) -> Result<UnpackedStarter, String> {
    let bytes = zip_for(slug).ok_or_else(|| format!("Unknown starter template \"{slug}\"."))?;
    fs::create_dir_all(dest).map_err(|e| format!("Could not create site folder: {e}"))?;
    super::sync::unpack(bytes, dest)?;
    let ignore = dest.join(".gitignore");
    if !ignore.exists() {
        let _ = fs::write(&ignore, GITIGNORE);
    }
    let schema_path = dest.join("schema").join("schema.json");
    let seed_path = dest.join("schema").join("seed.ndjson");
    Ok(UnpackedStarter {
        schema_json: schema_path.is_file().then(|| fs::read(&schema_path).ok()).flatten(),
        seed_ndjson: seed_path.is_file().then(|| fs::read(&seed_path).ok()).flatten(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_starter_gets_its_own_ids_each_time() {
        for slug in ["ledger", "dock"] {
            let dir = std::env::temp_dir().join(format!("studio-tpl-{slug}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&dir);
            let seed = unpack_template(slug, &dir).unwrap().seed_ndjson.unwrap();
            assert!(fs::read_to_string(dir.join(".gitignore")).unwrap().contains(".env"));
            let ids = |b: &[u8]| -> Vec<String> {
                std::str::from_utf8(b).unwrap().lines().filter_map(|l| serde_json::from_str::<Value>(l).ok()).filter(|r| r["type"] == "entry").map(|r| r["data"]["id"].as_str().unwrap().to_string()).collect()
            };
            let (old, a, b) = (ids(&seed), with_fresh_ids(&seed), with_fresh_ids(&seed));
            let (ia, ib) = (ids(&a), ids(&b));
            assert_eq!(ia.len(), old.len());
            assert!(ia.iter().all(|i| i.len() == 36 && !old.contains(i) && !ib.contains(i)));
            // Same order, and no reference left pointing at an old id.
            let rank = |v: &[String]| { let mut s = v.to_vec(); s.sort(); v.iter().map(|i| s.iter().position(|x| x == i).unwrap()).collect::<Vec<_>>() };
            assert_eq!(rank(&ia), rank(&old));
            let text = String::from_utf8(a).unwrap();
            assert!(old.iter().all(|i| !text.contains(i.as_str())));
            let _ = fs::remove_dir_all(&dir);
        }
    }
}
