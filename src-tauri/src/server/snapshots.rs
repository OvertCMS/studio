//! Studio's own history of a site's code: what Undo, rewinding a chat and "before a sync" go back to.
//!
//! One store per site folder, in the app's settings folder, written by Studio alone (no Git needed,
//! and a folder that is the person's own Git repository is never touched):
//!
//! - `blobs/ab/<sha-256>`   a file's content, once however many snapshots hold it
//! - `commits/<id>.json`    a snapshot: every file of the site, its parent, and whose work it was
//! - `HEAD`                 the newest snapshot's id
//!
//! Everything is written to a temporary file and renamed, and checked against its SHA-256 when it is
//! read back. The oldest snapshots are dropped when there are too many or they take too much space.
//! A history that cannot be read back is never taken for an empty one: it is set aside, whole, and a
//! new one starts from the files as they are.
//!
//! While an agent of the person's works in the folder, what it changed waits (`turns.rs`) until its
//! turn ends, so another snapshot in between never passes its files off as the person's.

use super::turns::Turns;
use super::workspace::{fail, Fail};
use crate::state::Shared;
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::io::{ErrorKind, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// Never in a snapshot, at any depth: other histories, installed packages, builds, Studio's own files.
const IGNORED: &[&str] = &[".git", "node_modules", ".astro", "dist", ".next", ".ds_store", ".overtcms", ".agents", ".cache", ".vercel", ".netlify", ".wrangler"];
/// A larger file is followed (a change to it is seen) but its content is not kept.
const MAX_BLOB_BYTES: u64 = 50 * 1024 * 1024;
const MAX_COMMITS: usize = 400;
const MIN_COMMITS: usize = 10;
const MAX_STORE_BYTES: u64 = 1024 * 1024 * 1024;
/// The store is tidied on the first snapshot after a launch, then each time this much was added.
const TIDY_EVERY: usize = 50;
const TIDY_BYTES: u64 = 64 * 1024 * 1024;
/// Keys and passwords: their content is never kept, so they are in no snapshot and no Undo.
const PRIVATE_EXT: &[&str] = &["pem", "key", "p12"];
const PRIVATE_NAMES: &[&str] = &[".npmrc", ".netrc"];
const MAX_DIFF_BYTES: usize = 64 * 1024;
/// Text files past this are compared as binary ones.
const MAX_TEXT_BYTES: u64 = 2 * 1024 * 1024;
/// Never trust a cached `(size, mtime)` hash when the file was modified recently enough that
/// two same-size edits could share one OS filesystem timestamp tick (e.g. Windows NTFS ~15.6ms).
const RACY_STAT_WINDOW: Duration = Duration::from_secs(2);

fn stat_cache_usable(modified: Option<SystemTime>, scan_started: SystemTime) -> bool {
    modified.is_some_and(|m| scan_started.duration_since(m).is_ok_and(|age| age >= RACY_STAT_WINDOW))
}

/// Whose work a snapshot holds.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Owner {
    /// The person's, or nobody known: never undone without asking.
    User,
    Agent,
    /// Studio's own steps: the first snapshot, and undoing.
    Studio,
}

/// A file as it was: its SHA-256, size, and whether it may be run.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Entry {
    #[serde(rename = "h")]
    hash: String,
    #[serde(rename = "n")]
    size: u64,
    #[serde(rename = "x", default, skip_serializing_if = "std::ops::Not::not")]
    exec: bool,
}

impl Entry {
    fn stored(&self) -> bool {
        self.size <= MAX_BLOB_BYTES
    }
}

pub type Manifest = BTreeMap<String, Entry>;
/// What a file should be in the next snapshot; `None` for deleted.
pub type Changes = BTreeMap<String, Option<Entry>>;

#[derive(Serialize, Deserialize)]
struct Commit {
    parent: Option<String>,
    owner: Owner,
    message: String,
    at: u64,
    /// The chat whose work it is, when it is an agent's or an undo and that is known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    chat: Option<String>,
    files: Manifest,
}

/// Why the newest snapshot could not be read.
#[derive(Debug)]
enum Lost {
    /// It is not there, or not what was written.
    Damaged,
    /// The disk did not give it: it may well be fine.
    Unreadable(String),
}

impl From<Lost> for String {
    fn from(lost: Lost) -> Self {
        match lost {
            Lost::Damaged => "The site's undo history is damaged.".into(),
            Lost::Unreadable(e) => format!("The site's undo history could not be read: {e}"),
        }
    }
}

/// Who changed a file since a snapshot, other than the chat that asks.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum By {
    /// An agent, in a chat nobody noted.
    Unknown,
    OtherChat,
    Person,
}

#[derive(Clone, PartialEq)]
struct Stat {
    size: u64,
    changed: Option<SystemTime>,
    modified: Option<SystemTime>,
    inode: u64,
}

/// What is remembered of a store while Studio runs. Holding its lock is holding the store.
pub struct Memory {
    hashes: HashMap<String, (Stat, Entry)>,
    commits_since_tidy: usize,
    bytes_since_tidy: u64,
}

impl Default for Memory {
    fn default() -> Self {
        Self { hashes: HashMap::new(), commits_since_tidy: TIDY_EVERY, bytes_since_tidy: 0 }
    }
}

fn memory_of(dir: &Path) -> Arc<Mutex<Memory>> {
    static ALL: OnceLock<Mutex<HashMap<PathBuf, Arc<Mutex<Memory>>>>> = OnceLock::new();
    let mut all = ALL.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner());
    all.entry(dir.to_path_buf()).or_default().clone()
}

#[derive(Clone)]
pub struct Snapshots {
    dir: PathBuf,
    pub(super) root: PathBuf,
    pub(super) turns: Turns,
    /// The chat this is used for: what it changes is noted as its work.
    pub(super) chat: Option<String>,
    memory: Arc<Mutex<Memory>>,
}

fn store_dir(config_dir: &Path, root: &Path) -> PathBuf {
    // FNV-1a of the folder's path: one history per folder (normalized on Windows so `\\?\`,
    // drive/path casing, and slash style always map to the same snapshot store and lock).
    #[cfg(windows)]
    let key = {
        let stripped = crate::process_guard::strip_windows_verbatim_prefix(root.to_path_buf());
        let s = stripped.to_string_lossy().replace('/', "\\");
        let trimmed = if s.len() > 3 { s.trim_end_matches('\\') } else { s.as_str() };
        trimmed.to_ascii_lowercase()
    };
    #[cfg(not(windows))]
    let key = root.to_string_lossy().into_owned();
    let id = key.bytes().fold(0xcbf29ce484222325u64, |h, b| (h ^ b as u64).wrapping_mul(0x100000001b3));
    config_dir.join("snapshots").join(format!("{id:016x}"))
}

/// Deletes the history kept for a folder (also the one an earlier version of Studio kept). `folder` is
/// the real path the site had; it need not be there any more.
pub fn forget(config_dir: &Path, folder: &Path) -> Result<(), String> {
    let dir = store_dir(config_dir, folder);
    let memory = memory_of(&dir);
    let mut mem = memory.lock().unwrap_or_else(|e| e.into_inner());
    *mem = Memory::default();
    for d in set_aside(&dir).into_iter().chain([dir.with_extension("git"), dir]) {
        match crate::process_guard::remove_dir_all_retry(&d) {
            Err(e) if e.kind() != ErrorKind::NotFound => return Err(format!("Could not delete the site's undo history: {e}")),
            _ => {}
        }
    }
    Ok(())
}

/// Damaged histories of the same folder, kept beside its store.
fn set_aside(dir: &Path) -> Vec<PathBuf> {
    let beside = dir.parent().and_then(|d| fs::read_dir(d).ok());
    beside.into_iter().flatten().flatten().map(|e| e.path()).filter(|p| p.file_stem() == dir.file_name() && p.extension().is_some_and(|e| e.to_string_lossy().starts_with("damaged-"))).collect()
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(ring::digest::digest(&ring::digest::SHA256, bytes))
}

fn random_hex() -> String {
    use rand::RngCore;
    let mut b = [0u8; 8];
    rand::thread_rng().fill_bytes(&mut b);
    hex::encode(b)
}

fn ignored(name: &str) -> bool {
    let low = name.to_ascii_lowercase();
    IGNORED.contains(&low.as_str()) || low.starts_with(".preview-dist") || low == ".env" || low.starts_with(".env.") || low.starts_with(TEMP_PREFIX)
}

fn private(rel: &str) -> bool {
    let name = rel.rsplit('/').next().unwrap_or(rel).to_ascii_lowercase();
    PRIVATE_NAMES.contains(&name.as_str()) || name.rsplit_once('.').is_some_and(|(_, ext)| PRIVATE_EXT.contains(&ext))
}

const TEMP_PREFIX: &str = ".studio-tmp-";

fn stat_of(meta: &fs::Metadata) -> Stat {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let changed = UNIX_EPOCH.checked_add(Duration::new(meta.ctime().max(0) as u64, meta.ctime_nsec().max(0) as u32));
        Stat { size: meta.len(), changed, modified: meta.modified().ok(), inode: meta.ino() }
    }
    #[cfg(not(unix))]
    Stat { size: meta.len(), changed: meta.modified().ok(), modified: meta.modified().ok(), inode: 0 }
}

fn is_exec(meta: &fs::Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o100 != 0
    }
    #[cfg(not(unix))]
    {
        let _ = meta;
        false
    }
}

/// When a file last changed. For one that is gone: when its folder last did.
pub fn changed_at(root: &Path, rel: &str) -> Option<SystemTime> {
    let mut p = root.join(rel);
    loop {
        if let Ok(meta) = fs::symlink_metadata(&p) {
            return stat_of(&meta).changed;
        }
        if p == root || !p.pop() {
            return None;
        }
    }
}

/// Hands what was written to the disk. `sync_all` also has the disk empty its own cache, which is
/// too slow for every file: one at the end covers those before it.
fn flush(f: &fs::File) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;
        if unsafe { libc::fsync(f.as_raw_fd()) } != 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    }
    #[cfg(not(unix))]
    f.sync_all()
}

/// Gives a file, and the folders it is in, exactly the names in `rel`. Where the disk does not tell
/// cases apart, writing `Header.astro` over `header.astro` may keep the old name.
pub(super) fn respell(root: &Path, rel: &str) -> std::io::Result<()> {
    let mut cur = crate::process_guard::canonicalize_clean(root).unwrap_or_else(|_| root.to_path_buf());
    for part in Path::new(rel).components() {
        cur.push(part);
        let real = crate::process_guard::canonicalize_clean(&cur)?;
        let same_parent = real
            .parent()
            .zip(cur.parent())
            .is_some_and(|(a, b)| crate::process_guard::path_eq(a, b));
        if same_parent && real.file_name() != cur.file_name() {
            crate::process_guard::rename_retry(&real, &cur)?;
        }
    }
    Ok(())
}

/// These files under exactly these names; `None` for one that is not there, or is under another spelling.
fn as_named(now: &Manifest, paths: impl IntoIterator<Item = String>) -> Changes {
    paths.into_iter().map(|p| (p.clone(), now.get(&p).cloned())).collect()
}

/// The file at this path under the name the disk has for it (always forward-slash POSIX keys).
pub(super) fn spelled(root: &Path, rel: &str) -> Option<String> {
    let real_file = crate::process_guard::canonicalize_clean(root.join(rel)).ok()?;
    let real_root = crate::process_guard::canonicalize_clean(root).ok()?;
    let rel_path = crate::process_guard::strip_prefix_ci(&real_file, &real_root)?;
    Some(crate::process_guard::to_slash_rel(&rel_path))
}

/// Writes a file whole or not at all.
pub(super) fn write_atomic(path: &Path, bytes: &[u8], mode: u32) -> std::io::Result<()> {
    let dir = path.parent().ok_or(ErrorKind::InvalidInput)?;
    let tmp = dir.join(format!("{TEMP_PREFIX}{}", random_hex()));
    let res = (|| {
        let mut f = fs::File::create(&tmp)?;
        f.write_all(bytes)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            f.set_permissions(fs::Permissions::from_mode(mode))?;
        }
        #[cfg(not(unix))]
        let _ = mode;
        flush(&f)?;
        drop(f);
        crate::process_guard::rename_retry(&tmp, path)
    })();
    if res.is_err() {
        let _ = crate::process_guard::remove_file_retry(&tmp);
    }
    res
}

/// The files two snapshots differ in.
pub fn changed_paths(a: &Manifest, b: &Manifest) -> Vec<String> {
    let mut out: BTreeSet<&String> = a.iter().filter(|(p, e)| b.get(*p) != Some(e)).map(|(p, _)| p).collect();
    out.extend(b.keys().filter(|p| !a.contains_key(*p)));
    out.into_iter().cloned().collect()
}

fn not_saved(e: String) -> Fail {
    fail(StatusCode::INTERNAL_SERVER_ERROR, "snapshot_failed", format!("Studio could not save a snapshot of the site first, so nothing was changed. {e}"))
}

/// A chat's id as Studio's window sent it.
pub fn chat_id(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim).filter(|s| !s.is_empty() && s.len() <= 128).map(str::to_string)
}

impl Snapshots {
    pub fn of(st: &Shared, root: &Path) -> Self {
        Self::at(&st.config_dir, root, st.agents.turns.clone())
    }

    pub fn at(config_dir: &Path, root: &Path, turns: Turns) -> Self {
        let dir = store_dir(config_dir, root);
        Self { memory: memory_of(&dir), dir, root: root.to_path_buf(), turns, chat: None }
    }

    /// The same store, used for a chat.
    pub fn by(&self, chat: Option<String>) -> Self {
        Self { chat, ..self.clone() }
    }

    pub(super) fn lock(&self) -> MutexGuard<'_, Memory> {
        self.memory.lock().unwrap_or_else(|e| e.into_inner())
    }

    // ---------------------------------------------------------------------------------- the store

    fn head_id(&self) -> Option<String> {
        fs::read_to_string(self.dir.join("HEAD")).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
    }

    /// The newest snapshot's id; empty when there is none yet.
    pub fn head(&self) -> String {
        self.head_id().unwrap_or_default()
    }

    fn read_commit(&self, id: &str) -> Result<Commit, Lost> {
        let bytes = fs::read(self.dir.join("commits").join(format!("{id}.json"))).map_err(|e| match e.kind() {
            ErrorKind::NotFound => Lost::Damaged,
            _ => Lost::Unreadable(e.to_string()),
        })?;
        let mut commit: Commit = serde_json::from_slice(&bytes).map_err(|_| Lost::Damaged)?;
        // Earlier snapshots may hold them: they are followed no more, which is not a deletion.
        commit.files.retain(|p, _| !private(p));
        Ok(commit)
    }

    fn load(&self, id: &str) -> Option<Commit> {
        self.read_commit(id).ok()
    }

    /// The newest snapshot; `None` only when there never was one.
    fn newest(&self) -> Result<Option<(String, Commit)>, Lost> {
        let id = match fs::read(self.dir.join("HEAD")) {
            Ok(bytes) => String::from_utf8_lossy(&bytes).trim().to_string(),
            Err(e) if e.kind() == ErrorKind::NotFound => {
                let any = fs::read_dir(self.dir.join("commits")).is_ok_and(|mut rd| rd.next().is_some());
                return if any { Err(Lost::Damaged) } else { Ok(None) };
            }
            Err(e) => return Err(Lost::Unreadable(e.to_string())),
        };
        if id.len() != 40 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(Lost::Damaged);
        }
        self.read_commit(&id).map(|c| Some((id, c)))
    }

    pub(super) fn head_files(&self) -> Result<Manifest, String> {
        Ok(self.newest()?.map(|(_, c)| c.files).unwrap_or_default())
    }

    /// Whether the newest snapshot was made on top of this one.
    pub(super) fn descends_from(&self, id: &str) -> bool {
        let mut next = self.newest().ok().flatten();
        while let Some((at, commit)) = next {
            if at == id {
                return true;
            }
            next = commit.parent.and_then(|p| self.load(&p).map(|c| (p, c)));
        }
        false
    }

    /// Before anything is changed: a damaged history is set aside, and a new one starts from what is
    /// there. What the old one could undo is then not found, instead of undone wrongly.
    pub(super) fn open(&self, mem: &mut Memory) -> Result<(), String> {
        match self.newest() {
            Ok(_) => return Ok(()),
            Err(Lost::Damaged) => {}
            Err(e) => return Err(e.into()),
        }
        let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
        crate::process_guard::rename_retry(&self.dir, &self.dir.with_extension(format!("damaged-{now}")))
            .map_err(|e| format!("The site's undo history is damaged and could not be set aside: {e}"))?;
        *mem = Memory::default();
        self.sweep(mem, Owner::Studio, "studio: history started over, the earlier one was damaged").map(|_| ())
    }

    fn unknown_commit(&self, what: &str, sha: &str) -> Fail {
        let why = if set_aside(&self.dir).is_empty() { "" } else { " The site's undo history was damaged and had to be started over, so earlier steps can no longer be undone." };
        fail(StatusCode::BAD_REQUEST, "invalid_commit", format!("{what} \"{sha}\" was not found.{why}"))
    }

    /// The whole id of a snapshot named by it or by its first characters.
    fn resolve(&self, sha: &str) -> Option<String> {
        let sha = sha.to_ascii_lowercase();
        if !(7..=40).contains(&sha.len()) || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        let dir = self.dir.join("commits");
        if sha.len() == 40 {
            return dir.join(format!("{sha}.json")).is_file().then_some(sha);
        }
        let mut found = fs::read_dir(dir).ok()?.flatten().filter_map(|e| e.file_name().to_str()?.strip_suffix(".json").filter(|n| n.starts_with(&sha)).map(str::to_string));
        let first = found.next()?;
        found.next().is_none().then_some(first)
    }

    pub fn commit_exists(&self, sha: &str) -> bool {
        self.resolve(sha).is_some()
    }

    fn files_of(&self, sha: &str) -> Result<Manifest, String> {
        self.resolve(sha).and_then(|id| self.load(&id)).map(|c| c.files).ok_or_else(|| format!("Snapshot \"{sha}\" was not found."))
    }

    fn blob_path(&self, hash: &str) -> PathBuf {
        self.dir.join("blobs").join(&hash[..2]).join(hash)
    }

    /// Whether a content is kept, whole. (Read back, it is checked against its SHA-256 as well.)
    fn has_blob(&self, e: &Entry) -> bool {
        fs::metadata(self.blob_path(&e.hash)).is_ok_and(|m| m.is_file() && m.len() == e.size)
    }

    fn make_dirs(&self, dir: &Path) -> std::io::Result<()> {
        let mut b = fs::DirBuilder::new();
        b.recursive(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            b.mode(0o700);
        }
        b.create(dir)
    }

    fn read_blob(&self, e: &Entry) -> Result<Vec<u8>, String> {
        if !e.stored() {
            return Err("The file is too large for Studio to keep earlier versions of it.".into());
        }
        let hash = Some(&e.hash).filter(|h| h.len() == 64 && h.bytes().all(|b| b.is_ascii_hexdigit())).ok_or("The snapshot is damaged.")?;
        let bytes = fs::read(self.blob_path(hash)).map_err(|_| "Its earlier version is no longer kept.".to_string())?;
        if sha256_hex(&bytes) != *hash {
            return Err("Its earlier version is damaged.".into());
        }
        Ok(bytes)
    }

    /// Keeps a file's content as it is on disk now, and says what that was.
    pub(super) fn keep(&self, mem: &mut Memory, rel: &str, seen: &Entry) -> Result<Entry, String> {
        if !seen.stored() || self.has_blob(seen) {
            return Ok(seen.clone());
        }
        let bytes = fs::read(self.root.join(rel)).map_err(|e| format!("Could not read {rel}: {e}"))?;
        // It may have been saved again since it was looked at: what is kept is what was read.
        let entry = Entry { hash: sha256_hex(&bytes), size: bytes.len() as u64, exec: seen.exec };
        let path = self.blob_path(&entry.hash);
        if entry.stored() && !self.has_blob(&entry) {
            self.make_dirs(path.parent().unwrap_or(&self.dir)).and_then(|_| write_atomic(&path, &bytes, 0o600)).map_err(|e| format!("Could not save the snapshot: {e}"))?;
            mem.bytes_since_tidy += entry.size;
        }
        Ok(entry)
    }

    /// Every file of the site as it is now. A file or folder that cannot be read is an error: it must
    /// not look deleted.
    pub(super) fn scan(&self, mem: &mut Memory) -> Result<Manifest, String> {
        let scan_started = SystemTime::now();
        let mut out = Manifest::new();
        let mut hashes = HashMap::new();
        let mut stack = vec![(self.root.clone(), String::new())];
        while let Some((dir, prefix)) = stack.pop() {
            let entries = match fs::read_dir(&dir) {
                Ok(rd) => rd,
                Err(e) if e.kind() == ErrorKind::NotFound && !prefix.is_empty() => continue,
                Err(e) => return Err(format!("Could not read the folder {}: {e}", if prefix.is_empty() { "of the site" } else { &prefix })),
            };
            for ent in entries {
                let ent = ent.map_err(|e| format!("Could not read the folder {prefix}: {e}"))?;
                let name = ent.file_name();
                let Some(name) = name.to_str() else { continue };
                if ignored(name) {
                    continue;
                }
                let rel = if prefix.is_empty() { name.to_string() } else { format!("{prefix}/{name}") };
                // Of the entry itself: a link is never followed.
                let meta = match ent.metadata() {
                    Ok(m) => m,
                    Err(e) if e.kind() == ErrorKind::NotFound => continue,
                    Err(e) => return Err(format!("Could not read {rel}: {e}")),
                };
                if meta.is_dir() {
                    stack.push((ent.path(), rel));
                } else if meta.is_file() && !private(name) {
                    let stat = stat_of(&meta);
                    let known = if stat_cache_usable(stat.modified, scan_started) {
                        mem.hashes.get(&rel).filter(|(s, _)| *s == stat).map(|(_, e)| e.clone())
                    } else {
                        None
                    };
                    let entry = match known {
                        Some(e) => e,
                        None if stat.size > MAX_BLOB_BYTES => {
                            let at = stat.modified.and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_nanos()).unwrap_or(0);
                            Entry { hash: format!("large-{at}"), size: stat.size, exec: is_exec(&meta) }
                        }
                        None => match fs::read(ent.path()) {
                            Ok(bytes) => Entry { hash: sha256_hex(&bytes), size: bytes.len() as u64, exec: is_exec(&meta) },
                            Err(e) if e.kind() == ErrorKind::NotFound => continue,
                            Err(e) => return Err(format!("Could not read {rel}: {e}")),
                        },
                    };
                    hashes.insert(rel.clone(), (stat, entry.clone()));
                    out.insert(rel, entry);
                }
            }
        }
        mem.hashes = hashes;
        Ok(out)
    }

    /// Makes the next snapshot: the newest one, with these files changed. None is made when that
    /// changes nothing. Returns the ids before and after.
    pub(super) fn record(&self, mem: &mut Memory, changes: Changes, owner: Owner, message: &str) -> Result<(String, String), String> {
        let head = self.newest()?.map(|(id, c)| (id, c.files));
        let is_first = head.is_none();
        let (prev, before) = head.unwrap_or_default();
        let mut files = before.clone();
        for (rel, entry) in changes {
            match entry {
                Some(e) => files.insert(rel.clone(), self.keep(mem, &rel, &e)?),
                None => files.remove(&rel),
            };
        }
        if !is_first && files == before {
            return Ok((prev.clone(), prev));
        }
        let at = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
        let chat = self.chat.clone().filter(|_| owner != Owner::User);
        let commit = Commit { parent: (!is_first).then(|| prev.clone()), owner, message: message.to_string(), at, chat, files };
        let bytes = serde_json::to_vec(&commit).map_err(|e| e.to_string())?;
        let id = sha256_hex(&[bytes.as_slice(), random_hex().as_bytes()].concat())[..40].to_string();
        let commits = self.dir.join("commits");
        let file = commits.join(format!("{id}.json"));
        // On the disk, with the contents it names, before HEAD points at it.
        self.make_dirs(&commits)
            .and_then(|_| write_atomic(&file, &bytes, 0o600))
            .and_then(|_| fs::OpenOptions::new().write(true).open(&file)?.sync_all())
            .and_then(|_| write_atomic(&self.dir.join("HEAD"), id.as_bytes(), 0o600))
            .map_err(|e| format!("Could not save the snapshot: {e}"))?;
        mem.commits_since_tidy += 1;
        if mem.commits_since_tidy >= TIDY_EVERY || mem.bytes_since_tidy >= TIDY_BYTES {
            mem.commits_since_tidy = 0;
            mem.bytes_since_tidy = 0;
            self.tidy(MAX_COMMITS, MAX_STORE_BYTES);
        }
        Ok((prev, id))
    }

    /// Drops the oldest snapshots past the limits, and the contents only they held.
    fn tidy(&self, max_commits: usize, max_bytes: u64) {
        let (mut commits, mut blobs, mut bytes) = (HashSet::new(), HashSet::new(), 0u64);
        let mut next = self.head_id();
        while let Some(id) = next {
            if commits.len() >= max_commits || (commits.len() >= MIN_COMMITS && bytes >= max_bytes) {
                break;
            }
            // Not all there: nothing is dropped on a guess.
            let Some(c) = self.load(&id) else { return };
            for e in c.files.into_values().filter(Entry::stored) {
                let size = e.size;
                if blobs.insert(e.hash) {
                    bytes += size;
                }
            }
            commits.insert(format!("{id}.json"));
            next = c.parent;
        }
        if commits.is_empty() {
            return;
        }
        blobs.extend(self.turns.held(&self.root).into_iter().map(|e| e.hash));
        let sweep = |dir: &Path, keep: &HashSet<String>| {
            for ent in fs::read_dir(dir).into_iter().flatten().flatten() {
                if ent.file_name().to_str().is_some_and(|n| !keep.contains(n)) {
                    let _ = crate::process_guard::remove_file_retry(&ent.path());
                }
            }
        };
        sweep(&self.dir.join("commits"), &commits);
        for ent in fs::read_dir(self.dir.join("blobs")).into_iter().flatten().flatten() {
            sweep(&ent.path(), &blobs);
        }
    }

    // ------------------------------------------------------------------------------- taking them

    /// Makes sure the folder has a first snapshot. If that fails, so does the next change to a file,
    /// which says why.
    pub fn ensure(&self) {
        let there = self.head_id().is_some_and(|id| self.dir.join("commits").join(format!("{id}.json")).is_file());
        if !there {
            let mut mem = self.lock();
            if self.open(&mut mem).is_ok() && self.head_id().is_none() {
                let _ = self.sweep(&mut mem, Owner::Studio, "studio: initial workspace");
            }
        }
    }

    /// Snapshots every change on disk but those of agents still at work. The first snapshot holds
    /// every file: one it left out would look like it had not been there.
    pub(super) fn sweep(&self, mem: &mut Memory, owner: Owner, message: &str) -> Result<(String, String), String> {
        let now = self.scan(mem)?;
        let (is_first, head) = self.newest()?.map(|(_, c)| (false, c.files)).unwrap_or((true, Manifest::new()));
        // Contents that went missing or were cut short are kept again while the file still has them.
        for (rel, e) in now.iter().filter(|(rel, e)| head.get(*rel) == Some(*e) && !self.has_blob(e)) {
            let _ = self.keep(mem, rel, e);
        }
        let waiting = if is_first { BTreeSet::new() } else { self.turns.waiting(&self.root, &now, &head) };
        let changes = changed_paths(&head, &now).into_iter().filter(|p| !waiting.contains(p)).map(|p| (p.clone(), now.get(&p).cloned())).collect();
        self.record(mem, changes, owner, message)
    }

    /// Snapshots what the person changed. Returns the ids before and after.
    #[cfg(test)]
    pub fn commit(&self, message: &str) -> Result<(String, String), String> {
        self.sweep(&mut self.lock(), Owner::User, message)
    }

    /// Changes files as one Undo step: what is there is snapshotted first (when that fails, nothing is
    /// changed), and only `paths` are in the step. Returns what `change` did, and the ids before and after.
    pub fn change<T>(&self, paths: &[String], owner: Owner, before: &str, message: &str, change: impl FnOnce() -> Result<T, Fail>) -> Result<(T, String, String), Fail> {
        let mut mem = self.lock();
        self.open(&mut mem).map_err(not_saved)?;
        self.sweep(&mut mem, Owner::User, before).map_err(not_saved)?;
        // What is left of these files is a working agent's: a step of its own, so Undo returns to it.
        let theirs = self.scan(&mut mem).map(|now| self.on_disk(&now, paths)).map_err(not_saved)?;
        let had: Vec<String> = theirs.keys().cloned().collect();
        for (chat, theirs) in self.turns.by_chat(&self.root, theirs) {
            self.by(chat).record(&mut mem, theirs, Owner::Agent, before).map_err(not_saved)?;
        }
        let prev = self.head();
        let done = change();
        let after = self.scan(&mut mem).and_then(|all| {
            let mut now = self.on_disk(&all, paths);
            // A name that is gone since is a deletion, also when the file is there under another spelling.
            now.extend(as_named(&all, had));
            self.turns.changed_outside(&self.root, &now);
            self.record(&mut mem, now, owner, message)
        });
        let done = done?;
        let (_, next) = after.map_err(|e| fail(StatusCode::INTERNAL_SERVER_ERROR, "snapshot_failed", format!("The change was saved, but Studio could not snapshot it, so it cannot be undone. {e}")))?;
        Ok((done, prev, next))
    }

    /// These files as they are now, under the names the disk has for them: where it does not tell cases
    /// apart, a change to `header.astro` is one to the `Header.astro` that is there.
    fn on_disk(&self, now: &Manifest, paths: &[String]) -> Changes {
        let named = |p: &String| if now.contains_key(p) { None } else { spelled(&self.root, p).filter(|real| now.contains_key(real)) };
        as_named(now, paths.iter().map(|p| named(p).unwrap_or_else(|| p.clone())))
    }

    // ------------------------------------------------------------------------------ going back

    /// Puts the files of a turn back as they were before it: all of them or none.
    ///
    /// With `after_sha` those are the files between the two snapshots; without it (rewinding a chat)
    /// everything since `before_sha`. A file someone else changed since then, the person or another
    /// chat, is a conflict, and nothing is touched unless `force`.
    pub fn revert_turn(&self, before_sha: &str, after_sha: Option<&str>, force: bool, keep: &[String]) -> Result<(), Fail> {
        let broken = |e: String| fail(StatusCode::INTERNAL_SERVER_ERROR, "revert_failed", e);
        let mut mem = self.lock();
        self.open(&mut mem).map_err(not_saved)?;
        let before_id = self.resolve(before_sha).ok_or_else(|| self.unknown_commit("Snapshot commit", before_sha))?;
        let before = self.files_of(&before_id).map_err(broken)?;
        let after = match after_sha {
            Some(sha) => Some(self.files_of(sha).map_err(|_| self.unknown_commit("End-of-turn commit", sha))?),
            None => None,
        };
        // Whatever is there now can be gone back to.
        self.sweep(&mut mem, Owner::User, "studio: before undo").map_err(not_saved)?;
        let now = self.scan(&mut mem).map_err(not_saved)?;
        let keep_set: HashSet<String> = keep
            .iter()
            .flat_map(|k| std::iter::once(k.clone()).chain(spelled(&self.root, k)))
            .collect();
        let is_kept = |p: &String| {
            keep_set.contains(p)
                || (before.get(p).is_none() && spelled(&self.root, p).is_some_and(|s| keep_set.contains(&s)))
        };
        let mut targets: Vec<String> = changed_paths(&before, after.as_ref().unwrap_or(&now))
            .into_iter()
            .filter(|p| !is_kept(p) && before.get(p) != now.get(p))
            .collect();
        if targets.is_empty() {
            return Ok(());
        }
        // Where the disk does not tell cases apart, a file to put back may be there under another
        // spelling: it is the same file, so it goes when the old name comes back.
        let respelled: Vec<String> = targets
            .iter()
            .filter(|p| !now.contains_key(*p) && self.check_place(p).is_ok())
            .filter_map(|p| spelled(&self.root, p))
            .filter(|p| now.contains_key(p) && !targets.contains(p))
            .collect();
        if !force {
            let (mut edited, mut other_chat, mut unknown) = (vec![], vec![], vec![]);
            let theirs = if after.is_none() { self.changed_by_others(&before_id, &now) } else { None };
            for p in &targets {
                let by = match (&after, &theirs) {
                    (Some(after), _) => (after.get(p) != now.get(p)).then_some(By::Person),
                    (None, Some(theirs)) => theirs.get(p).copied(),
                    (None, None) => Some(By::Unknown),
                };
                match by {
                    Some(By::Person) => edited.push(p.as_str()),
                    Some(By::OtherChat) => other_chat.push(p.as_str()),
                    Some(By::Unknown) => unknown.push(p.as_str()),
                    None => {}
                }
            }
            edited.extend(respelled.iter().map(String::as_str));
            let mut why = vec![];
            if !edited.is_empty() {
                why.push(format!("Cannot undo cleanly because these files were edited after that turn: {}. Those edits were kept safe.", edited.join(", ")));
            }
            if !other_chat.is_empty() {
                why.push(format!("Another chat changed these files since then: {}. Its work was kept.", other_chat.join(", ")));
            }
            if !unknown.is_empty() {
                why.push(format!("These files were changed since then, and Studio did not note in which chat: {}. They were kept as they are.", unknown.join(", ")));
            }
            if !why.is_empty() {
                return Err(fail(StatusCode::CONFLICT, "revert_conflict", why.join(" ")));
            }
        }
        targets.extend(respelled);
        // Everything that could go wrong is looked at before the first file is written.
        let mut steps = Vec::new();
        for rel in &targets {
            let load = |e: Option<&Entry>| e.map(|e| self.read_blob(e).map(|b| (b, e.exec))).transpose().map_err(|e| broken(format!("Nothing was undone: {rel} could not be restored. {e}")));
            self.check_place(rel).map_err(|e| broken(format!("Nothing was undone: {e}")))?;
            let back = load(before.get(rel))?;
            // Kept to put things back if a later file fails. Forced past an agent's unfinished work,
            // that file may not be in a snapshot yet.
            if let Some(e) = now.get(rel) {
                self.keep(&mut mem, rel, e).map_err(not_saved)?;
            }
            steps.push((rel, back, load(now.get(rel))?));
        }
        // Deleting comes first, here and when putting things back: two names that differ only in case
        // may be one file, and the one written must be the one that stays.
        steps.sort_by_key(|(_, back, _)| back.is_some());
        for (i, (rel, back, _)) in steps.iter().enumerate() {
            if let Err(e) = self.put(rel, back.as_ref()) {
                let mut undo: Vec<_> = steps[..=i].iter().map(|(rel, _, was)| (rel.as_str(), was.as_ref())).collect();
                undo.sort_by_key(|(_, was)| was.is_some());
                let stuck: Vec<&str> = undo.into_iter().filter(|(rel, was)| self.put(rel, *was).is_err()).map(|(rel, _)| rel).collect();
                return Err(broken(if stuck.is_empty() {
                    format!("Nothing was undone: could not restore {rel}: {e}")
                } else {
                    format!("Could not restore {rel}: {e}. These files could not be put back as they were either: {}. Studio still has their contents.", stuck.join(", "))
                }));
            }
        }
        let scanned = self.scan(&mut mem).map_err(broken)?;
        let mut done = as_named(&scanned, targets);
        let head_files = self.head_files().map_err(broken)?;
        for (k, old_entry) in &head_files {
            if !done.contains_key(k) && !scanned.contains_key(k) {
                if let Some(real) = spelled(&self.root, k) {
                    if let Some(new_entry) = scanned.get(&real) {
                        if new_entry == old_entry {
                            done.insert(k.clone(), None);
                            done.entry(real).or_insert_with(|| Some(new_entry.clone()));
                        }
                    }
                }
            }
        }
        self.turns.changed_outside(&self.root, &done);
        self.record(&mut mem, done, Owner::Studio, &format!("studio: revert to {}", &before_id[..7])).map_err(broken)?;
        Ok(())
    }

    /// Files changed since a snapshot by anyone but this chat: the person, other chats, and agents at
    /// work now. `None` when the snapshots in between are not all there to tell.
    fn changed_by_others(&self, since: &str, now: &Manifest) -> Option<HashMap<String, By>> {
        let (mut id, mut commit) = self.newest().ok()??;
        let mut out: HashMap<String, By> = changed_paths(&commit.files, now).into_iter().map(|p| (p, By::OtherChat)).collect();
        while id != since {
            let parent_id = commit.parent.clone()?;
            let parent = self.load(&parent_id)?;
            let by = match (commit.owner, &commit.chat) {
                (Owner::User, _) => Some(By::Person),
                (_, None) => Some(By::Unknown),
                (_, chat) => (*chat != self.chat).then_some(By::OtherChat),
            };
            if let Some(by) = by {
                for p in changed_paths(&parent.files, &commit.files) {
                    out.entry(p).and_modify(|b| *b = by.max(*b)).or_insert(by);
                }
            }
            (id, commit) = (parent_id, parent);
        }
        Some(out)
    }

    /// Whether a file can be put at this path: inside the folder, through no link.
    fn check_place(&self, rel: &str) -> Result<(), String> {
        let mut cur = self.root.clone();
        let parts: Vec<_> = Path::new(rel).components().collect();
        for (i, c) in parts.iter().enumerate() {
            let Component::Normal(name) = c else { return Err(format!("{rel} is outside the site's folder.")) };
            cur.push(name);
            let Ok(meta) = fs::symlink_metadata(&cur) else { return Ok(()) };
            let last = i + 1 == parts.len();
            if meta.file_type().is_symlink() {
                return Err(format!("{rel} is now a link, or in a linked folder."));
            }
            if last == meta.is_dir() {
                return Err(format!("a folder and a file are both called {}.", cur.strip_prefix(&self.root).unwrap_or(&cur).display()));
            }
        }
        Ok(())
    }

    fn put(&self, rel: &str, content: Option<&(Vec<u8>, bool)>) -> std::io::Result<()> {
        let path = self.root.join(rel);
        match content {
            Some((bytes, exec)) => {
                if let Some(dir) = path.parent() {
                    fs::create_dir_all(dir)?;
                }
                write_atomic(&path, bytes, if *exec { 0o755 } else { 0o644 })?;
                respell(&self.root, rel)
            }
            None => {
                match crate::process_guard::remove_file_retry(&path) {
                    Err(e) if e.kind() != ErrorKind::NotFound => return Err(e),
                    _ => {}
                }
                // Folders that held nothing else go with it.
                let mut dir = path.parent();
                while let Some(d) = dir.filter(|d| !crate::process_guard::path_eq(d, &self.root) && fs::remove_dir(d).is_ok()) {
                    dir = d.parent();
                }
                Ok(())
            }
        }
    }

    // ----------------------------------------------------------------------------- differences

    #[cfg(test)]
    pub fn diff_paths(&self, from: &str, to: &str) -> Result<Vec<String>, String> {
        Ok(changed_paths(&self.files_of(from)?, &self.files_of(to)?))
    }

    /// A file's text on one side of a comparison: empty when it is not there, `None` when it is not text.
    fn text_of(&self, e: Option<&Entry>) -> Result<Option<String>, String> {
        match e {
            None => Ok(Some(String::new())),
            Some(e) if e.size > MAX_TEXT_BYTES => Ok(None),
            Some(e) => {
                let bytes = self.read_blob(e)?;
                Ok((!bytes.contains(&0)).then(|| String::from_utf8_lossy(&bytes).into_owned()))
            }
        }
    }

    /// Lines added and removed, file by file, between two snapshots.
    pub fn diff_summary(&self, from: &str, to: &str) -> Result<Value, String> {
        let (a, b) = (self.files_of(from)?, self.files_of(to)?);
        let paths = changed_paths(&a, &b);
        let (mut files, mut total_added, mut total_removed) = (vec![], 0, 0);
        for path in &paths {
            let (old, new) = (self.text_of(a.get(path))?, self.text_of(b.get(path))?);
            let (binary, added, removed) = match (&old, &new) {
                (Some(old), Some(new)) => {
                    let ops = diff_lines(&lines(old), &lines(new));
                    (false, ops.iter().filter(|o| matches!(o, Op::Add(_))).count(), ops.iter().filter(|o| matches!(o, Op::Remove(_))).count())
                }
                _ => (true, 0, 0),
            };
            total_added += added;
            total_removed += removed;
            if files.len() < 100 {
                files.push(json!({ "path": path, "added": added, "removed": removed, "binary": binary }));
            }
        }
        Ok(json!({ "fromCommit": from, "toCommit": to, "fileCount": paths.len(), "totalAdded": total_added, "totalRemoved": total_removed, "files": files }))
    }

    /// One file's unified diff between two snapshots, up to a limit.
    pub fn file_diff(&self, from: &str, to: &str, path: &str) -> Result<Value, String> {
        let (a, b) = (self.files_of(from)?, self.files_of(to)?);
        let (old, new) = (a.get(path), b.get(path));
        let mut diff = String::new();
        if old != new {
            let left = if old.is_some() { format!("a/{path}") } else { "/dev/null".into() };
            let right = if new.is_some() { format!("b/{path}") } else { "/dev/null".into() };
            diff = format!("diff --git a/{path} b/{path}\n");
            match (old, new) {
                (None, Some(_)) => diff.push_str("new file\n"),
                (Some(_), None) => diff.push_str("deleted file\n"),
                _ => {}
            }
            match (self.text_of(old)?, self.text_of(new)?) {
                (Some(x), Some(y)) => {
                    let hunks = unified(&x, &y, 3);
                    if !hunks.is_empty() {
                        diff.push_str(&format!("--- {left}\n+++ {right}\n{hunks}"));
                    }
                }
                _ => diff.push_str(&format!("Binary files {left} and {right} differ\n")),
            }
        }
        let truncated = diff.len() > MAX_DIFF_BYTES;
        if truncated {
            let mut end = MAX_DIFF_BYTES;
            while !diff.is_char_boundary(end) {
                end -= 1;
            }
            diff.truncate(end);
        }
        Ok(json!({ "fromCommit": from, "toCommit": to, "path": path, "diff": diff, "truncated": truncated }))
    }
}

// ------------------------------------------------------------------------------------- line diff

/// Lines with their endings, so a last line without one differs from the same line with it.
fn lines(text: &str) -> Vec<&str> {
    text.split_inclusive('\n').collect()
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Op {
    /// In both: the old line's index, the new line's.
    Same(usize, usize),
    Remove(usize),
    Add(usize),
}

/// Two texts further apart than this are shown as one replaced by the other.
const MAX_EDITS: usize = 1500;

/// The shortest way from `a` to `b`, line by line (Myers' algorithm).
fn diff_lines(a: &[&str], b: &[&str]) -> Vec<Op> {
    let head = a.iter().zip(b).take_while(|(x, y)| x == y).count();
    let tail = a[head..].iter().rev().zip(b[head..].iter().rev()).take_while(|(x, y)| x == y).count();
    let (mid_a, mid_b) = (&a[head..a.len() - tail], &b[head..b.len() - tail]);
    let mut ops: Vec<Op> = (0..head).map(|i| Op::Same(i, i)).collect();
    ops.extend(middle(mid_a, mid_b).into_iter().map(|op| match op {
        Op::Same(i, j) => Op::Same(i + head, j + head),
        Op::Remove(i) => Op::Remove(i + head),
        Op::Add(j) => Op::Add(j + head),
    }));
    ops.extend((0..tail).map(|i| Op::Same(a.len() - tail + i, b.len() - tail + i)));
    ops
}

fn middle(a: &[&str], b: &[&str]) -> Vec<Op> {
    let replaced = || (0..a.len()).map(Op::Remove).chain((0..b.len()).map(Op::Add)).collect::<Vec<_>>();
    if a.is_empty() || b.is_empty() {
        return replaced();
    }
    let (n, m) = (a.len() as isize, b.len() as isize);
    let max = ((n + m) as usize).min(MAX_EDITS) as isize;
    // v[k + max + 1]: how far into `a` the best path on diagonal k has come. One copy per step.
    let mut v = vec![0isize; 2 * max as usize + 3];
    let at = |k: isize| (k + max + 1) as usize;
    let mut trace: Vec<Vec<isize>> = vec![];
    let mut found = false;
    'search: for d in 0..=max {
        trace.push(v[at(-d - 1)..=at(d + 1)].to_vec());
        for k in (-d..=d).step_by(2) {
            let mut x = if k == -d || (k != d && v[at(k - 1)] < v[at(k + 1)]) { v[at(k + 1)] } else { v[at(k - 1)] + 1 };
            while x < n && x - k < m && a[x as usize] == b[(x - k) as usize] {
                x += 1;
            }
            v[at(k)] = x;
            if x >= n && x - k >= m {
                found = true;
                break 'search;
            }
        }
    }
    if !found {
        return replaced();
    }
    let mut ops = vec![];
    let (mut x, mut y) = (n, m);
    for (d, row) in trace.iter().enumerate().rev() {
        let d = d as isize;
        let get = |k: isize| row[(k + d + 1) as usize];
        let k = x - y;
        let down = k == -d || (k != d && get(k - 1) < get(k + 1));
        let from_k = if down { k + 1 } else { k - 1 };
        let (px, py) = if d == 0 { (0, 0) } else { (get(from_k), get(from_k) - from_k) };
        while x > px && y > py {
            (x, y) = (x - 1, y - 1);
            ops.push(Op::Same(x as usize, y as usize));
        }
        if d > 0 {
            ops.push(if down { Op::Add(py as usize) } else { Op::Remove(px as usize) });
            (x, y) = (px, py);
        }
    }
    ops.reverse();
    ops
}

/// The `@@` parts of a unified diff.
fn unified(old: &str, new: &str, context: usize) -> String {
    let (a, b) = (lines(old), lines(new));
    let ops = diff_lines(&a, &b);
    let edits: Vec<usize> = ops.iter().enumerate().filter(|(_, o)| !matches!(o, Op::Same(..))).map(|(i, _)| i).collect();
    let mut out = String::new();
    let mut i = 0;
    while i < edits.len() {
        let mut last = i;
        while last + 1 < edits.len() && edits[last + 1] - edits[last] <= 2 * context + 1 {
            last += 1;
        }
        let (from, to) = (edits[i].saturating_sub(context), (edits[last] + context + 1).min(ops.len()));
        let hunk = &ops[from..to];
        let (old_n, new_n) = (hunk.iter().filter(|o| !matches!(o, Op::Add(_))).count(), hunk.iter().filter(|o| !matches!(o, Op::Remove(_))).count());
        let (old_at, new_at) = (ops[..from].iter().filter(|o| !matches!(o, Op::Add(_))).count(), ops[..from].iter().filter(|o| !matches!(o, Op::Remove(_))).count());
        let span = |at: usize, n: usize| match n {
            0 => format!("{at},0"),
            1 => format!("{}", at + 1),
            _ => format!("{},{n}", at + 1),
        };
        out.push_str(&format!("@@ -{} +{} @@\n", span(old_at, old_n), span(new_at, new_n)));
        for op in hunk {
            let (sign, line) = match *op {
                Op::Same(x, _) => (' ', a[x]),
                Op::Remove(x) => ('-', a[x]),
                Op::Add(y) => ('+', b[y]),
            };
            out.push(sign);
            out.push_str(line);
            if !line.ends_with('\n') {
                out.push_str("\n\\ No newline at end of file\n");
            }
        }
        i = last + 1;
    }
    out
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;

    /// A site folder with one file, and its store, in a temporary folder of their own.
    pub fn site(name: &str) -> (PathBuf, PathBuf, Snapshots) {
        let base = std::env::temp_dir().join(format!("overtcms-snap-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(base.join("site/src")).unwrap();
        let base = crate::process_guard::canonicalize_clean(&base).unwrap();
        let root = base.join("site");
        fs::write(root.join("src/index.astro"), "one\ntwo\nthree\n").unwrap();
        let repo = Snapshots::at(&base, &root, Turns::default());
        repo.ensure();
        (base, root, repo)
    }

    fn read(root: &Path, rel: &str) -> String {
        fs::read_to_string(root.join(rel)).unwrap()
    }

    /// Makes the store unusable: its folder is a file.
    pub fn break_store(repo: &Snapshots) {
        let _ = fs::remove_dir_all(&repo.dir);
        fs::write(&repo.dir, "not a folder").unwrap();
    }

    #[test]
    fn leaves_out_secrets_packages_builds_and_links_and_keeps_the_rest() {
        let (base, root, repo) = site("excludes");
        for f in [".env", ".env.local", "node_modules/x/i.js", "src/node_modules/y.js", "dist/i.html", ".preview-dist-publish/i.html", ".git/config", ".agents/s.md", ".DS_Store"] {
            fs::create_dir_all(root.join(f).parent().unwrap()).unwrap();
            fs::write(root.join(f), "x").unwrap();
        }
        fs::write(base.join("outside"), "secret").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(base.join("outside"), root.join("src/link.txt")).unwrap();
        fs::create_dir_all(root.join("public/.well-known")).unwrap();
        fs::write(root.join("public/.well-known/a.txt"), "x").unwrap();
        fs::write(root.join("public/pic.png"), [0u8, 159, 146, 150]).unwrap();
        fs::write(root.join(".gitignore"), "dist\n").unwrap();
        let (_, id) = repo.commit("all").unwrap();
        let files: Vec<String> = repo.files_of(&id).unwrap().into_keys().collect();
        assert_eq!(files, [".gitignore", "public/.well-known/a.txt", "public/pic.png", "src/index.astro"]);
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn ids_fit_the_api_and_an_old_git_id_is_simply_not_found() {
        let (base, root, repo) = site("ids");
        let id = repo.head();
        assert!(id.len() == 40 && id.bytes().all(|b| b.is_ascii_hexdigit()));
        assert!(repo.commit_exists(&id) && repo.commit_exists(&id[..7]));
        assert_eq!(repo.commit("nothing changed").unwrap(), (id.clone(), id.clone()));
        let old = "90c2711aa0a4f2f3c1b2d3e4f5a6b7c8d9e0f1a2";
        assert!(!repo.commit_exists(old));
        for after in [None, Some(old)] {
            let e = repo.revert_turn(if after.is_some() { &id } else { old }, after, true, &[]).unwrap_err();
            assert_eq!((e.0, e.1), (StatusCode::BAD_REQUEST, "invalid_commit"));
            assert!(e.2.contains("was not found"));
        }
        assert_eq!(read(&root, "src/index.astro"), "one\ntwo\nthree\n");
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn undo_restores_binary_and_runnable_files() {
        let (base, root, repo) = site("binary");
        let pic: Vec<u8> = (0..200_000u32).map(|i| (i * 7 % 251) as u8).collect();
        fs::write(root.join("src/pic.bin"), &pic).unwrap();
        fs::write(root.join("src/run.sh"), "echo\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(root.join("src/run.sh"), fs::Permissions::from_mode(0o755)).unwrap();
        }
        let (_, before) = repo.commit("before").unwrap();
        fs::write(root.join("src/pic.bin"), [0u8, 1]).unwrap();
        fs::remove_file(root.join("src/run.sh")).unwrap();
        fs::create_dir_all(root.join("src/new/deep")).unwrap();
        fs::write(root.join("src/new/deep/a.txt"), "x").unwrap();
        let (_, after) = repo.commit("turn").unwrap();
        assert_eq!(repo.diff_paths(&before, &after).unwrap(), ["src/new/deep/a.txt", "src/pic.bin", "src/run.sh"]);
        assert_eq!(repo.diff_summary(&before, &after).unwrap()["files"][1], json!({ "path": "src/pic.bin", "added": 0, "removed": 0, "binary": true }));
        repo.revert_turn(&before, Some(&after), false, &[]).unwrap();
        assert_eq!(fs::read(root.join("src/pic.bin")).unwrap(), pic);
        assert!(is_exec(&fs::metadata(root.join("src/run.sh")).unwrap()) || cfg!(not(unix)));
        assert!(!root.join("src/new").exists());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn a_change_that_cannot_be_snapshotted_is_not_made() {
        let (base, root, repo) = site("broken");
        break_store(&repo);
        let mut wrote = false;
        let e = repo
            .change(&["src/index.astro".into()], Owner::Agent, "before", "write", || {
                wrote = true;
                Ok(())
            })
            .unwrap_err();
        assert_eq!((e.0, e.1, wrote), (StatusCode::INTERNAL_SERVER_ERROR, "snapshot_failed", false));
        assert_eq!(read(&root, "src/index.astro"), "one\ntwo\nthree\n");
        assert!(super::super::turns::Turn::start(repo, "Agent").is_err());
        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn a_folder_that_cannot_be_read_is_an_error_not_a_deletion() {
        use std::os::unix::fs::PermissionsExt;
        let (base, root, repo) = site("unreadable");
        fs::set_permissions(root.join("src"), fs::Permissions::from_mode(0o000)).unwrap();
        let res = repo.commit("x");
        fs::set_permissions(root.join("src"), fs::Permissions::from_mode(0o755)).unwrap();
        assert!(res.unwrap_err().contains("src"));
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn rewinding_stops_at_files_the_person_changed_since() {
        let (base, root, repo) = site("rewind");
        let repo = repo.by(Some("chat".into()));
        let start = repo.head();
        let path = vec!["src/index.astro".to_string()];
        let write = |text: &'static str| {
            let file = root.join("src/index.astro");
            repo.change(&path, Owner::Agent, "before", "write", move || {
                fs::write(file, text).unwrap();
                Ok(())
            })
            .unwrap()
        };
        write("agent\n");
        repo.revert_turn(&start, None, false, &[]).expect("only the agent's work since");
        assert_eq!(read(&root, "src/index.astro"), "one\ntwo\nthree\n");

        // The person's file, unsaved in any snapshot: nothing at all is put back.
        write("agent\n");
        fs::write(root.join("src/mine.astro"), "mine\n").unwrap();
        let e = repo.revert_turn(&start, None, false, &[]).unwrap_err();
        assert_eq!((e.0, e.1), (StatusCode::CONFLICT, "revert_conflict"));
        assert!(e.2.contains("src/mine.astro") && !e.2.contains("src/index.astro"));
        // Snapshotted by now, and still theirs, also when the agent wrote after them.
        fs::write(root.join("src/index.astro"), "person\n").unwrap();
        write("agent again\n");
        let e = repo.revert_turn(&start, None, false, &["src/mine.astro".into()]).unwrap_err();
        assert!(e.2.contains("src/index.astro"));
        assert_eq!((read(&root, "src/index.astro"), read(&root, "src/mine.astro")), ("agent again\n".into(), "mine\n".into()));

        repo.revert_turn(&start, None, true, &[]).unwrap();
        assert_eq!(read(&root, "src/index.astro"), "one\ntwo\nthree\n");
        assert!(!root.join("src/mine.astro").exists());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn undo_is_all_files_or_none() {
        let (base, root, repo) = site("partial");
        fs::write(root.join("src/z.astro"), "z\n").unwrap();
        let (_, before) = repo.commit("before").unwrap();
        fs::write(root.join("src/index.astro"), "changed\n").unwrap();
        fs::write(root.join("src/z.astro"), "changed\n").unwrap();
        let (_, after) = repo.commit("turn").unwrap();
        let lost = repo.files_of(&before).unwrap()["src/z.astro"].clone();
        fs::remove_file(repo.blob_path(&lost.hash)).unwrap();
        let e = repo.revert_turn(&before, Some(&after), false, &[]).unwrap_err();
        assert_eq!(e.1, "revert_failed");
        assert_eq!(read(&root, "src/index.astro"), "changed\n");
        // Damaged is as bad as gone.
        fs::write(repo.blob_path(&lost.hash), "other").unwrap();
        assert!(repo.revert_turn(&before, Some(&after), false, &[]).unwrap_err().2.contains("damaged"));

        // Never through a link that took a folder's place.
        #[cfg(unix)]
        {
            fs::write(repo.blob_path(&lost.hash), "z\n").unwrap();
            fs::rename(root.join("src"), base.join("elsewhere")).unwrap();
            std::os::unix::fs::symlink(base.join("elsewhere"), root.join("src")).unwrap();
            assert!(repo.revert_turn(&before, None, true, &[]).unwrap_err().2.contains("link"));
            assert_eq!(fs::read_to_string(base.join("elsewhere/index.astro")).unwrap(), "changed\n");
        }
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn old_snapshots_and_their_contents_are_dropped() {
        let (base, root, repo) = site("tidy");
        let first = repo.head();
        let ids: Vec<String> = (0..30)
            .map(|i| {
                fs::write(root.join("src/index.astro"), format!("version {i}\n")).unwrap();
                repo.commit("v").unwrap().1
            })
            .collect();
        repo.tidy(20, u64::MAX);
        assert!(!repo.commit_exists(&first) && !repo.commit_exists(&ids[9]) && repo.commit_exists(&ids[10]));
        let blobs = || fs::read_dir(repo.dir.join("blobs")).unwrap().flatten().map(|d| fs::read_dir(d.path()).unwrap().count()).sum::<usize>();
        assert_eq!(blobs(), 20);
        // Too large: down to the few that are always kept, and those still work.
        repo.tidy(20, 1);
        assert_eq!(blobs(), MIN_COMMITS);
        repo.revert_turn(&ids[25], None, true, &[]).unwrap();
        assert_eq!(read(&root, "src/index.astro"), "version 25\n");
        // Past the oldest one kept, whose changes these were cannot be told: a conflict, not a guess.
        assert_eq!(repo.revert_turn(&first, None, false, &[]).unwrap_err().1, "invalid_commit");
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn forgetting_a_folder_that_is_gone_removes_only_its_history() {
        let (base, root, repo) = site("forget");
        let other = base.join("other");
        fs::create_dir_all(&other).unwrap();
        fs::write(other.join("a"), "a").unwrap();
        let kept = Snapshots::at(&base, &other, Turns::default());
        kept.ensure();
        fs::create_dir_all(repo.dir.with_extension("git")).unwrap();
        fs::remove_dir_all(&root).unwrap();
        forget(&base, &root).unwrap();
        assert!(!repo.dir.exists() && !repo.dir.with_extension("git").exists() && !kept.head().is_empty());
        forget(&base, &root).expect("nothing there is fine");
        // A new site in the same place starts clean.
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src/b"), "b").unwrap();
        repo.ensure();
        assert_eq!(repo.files_of(&repo.head()).unwrap().len(), 1);
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn unified_diffs_read_like_gits() {
        let old: String = (1..=20).map(|i| format!("l{i}\n")).collect();
        let new = old.replace("l3\n", "L3\n").replace("l18\n", "").replace("l20\n", "l20");
        assert_eq!(
            unified(&old, &new, 3),
            "@@ -1,6 +1,6 @@\n l1\n l2\n-l3\n+L3\n l4\n l5\n l6\n@@ -15,6 +15,5 @@\n l15\n l16\n l17\n-l18\n l19\n-l20\n+l20\n\\ No newline at end of file\n"
        );
        assert_eq!(unified("", "a\nb\n", 3), "@@ -0,0 +1,2 @@\n+a\n+b\n");
        assert_eq!(unified("a\n", "", 3), "@@ -1 +0,0 @@\n-a\n");
        assert_eq!(unified("same\n", "same\n", 3), "");
    }

    #[test]
    fn a_line_diff_always_rebuilds_the_new_text_with_the_fewest_edits() {
        // Every pair of short texts over three lines, against the textbook answer.
        let all: Vec<Vec<&str>> = (0..=4u32).flat_map(|n| (0..3usize.pow(n)).map(move |mut i| (0..n).map(|_| { let l = ["a", "b", "c"][i % 3]; i /= 3; l }).collect())).collect();
        for a in &all {
            for b in &all {
                let ops = diff_lines(a, b);
                let rebuilt: Vec<&str> = ops.iter().filter_map(|o| match *o { Op::Same(_, j) | Op::Add(j) => Some(b[j]), _ => None }).collect();
                let undone: Vec<&str> = ops.iter().filter_map(|o| match *o { Op::Same(i, _) | Op::Remove(i) => Some(a[i]), _ => None }).collect();
                assert_eq!((&rebuilt, &undone), (b, a));
                let mut lcs = vec![vec![0; b.len() + 1]; a.len() + 1];
                for i in 0..a.len() {
                    for j in 0..b.len() {
                        lcs[i + 1][j + 1] = if a[i] == b[j] { lcs[i][j] + 1 } else { lcs[i][j + 1].max(lcs[i + 1][j]) };
                    }
                }
                assert_eq!(ops.iter().filter(|o| matches!(o, Op::Same(..))).count(), lcs[a.len()][b.len()], "{a:?} {b:?}");
            }
        }
        // Nothing in common and long: replaced, not searched forever.
        let (x, y): (Vec<String>, Vec<String>) = (0..5000).map(|i| (format!("x{i}"), format!("y{i}"))).unzip();
        let (x, y): (Vec<&str>, Vec<&str>) = (x.iter().map(String::as_str).collect(), y.iter().map(String::as_str).collect());
        assert_eq!(diff_lines(&x, &y).len(), 10000);
    }

    /// Every file under `src`, by the names the disk has for them.
    fn on_disk(root: &Path) -> Vec<String> {
        let (mut out, mut stack) = (vec![], vec![root.join("src")]);
        while let Some(dir) = stack.pop() {
            for e in fs::read_dir(dir).unwrap().flatten() {
                match e.file_type().unwrap().is_dir() {
                    true => stack.push(e.path()),
                    false => out.push(crate::process_guard::to_slash_rel(e.path().strip_prefix(root).unwrap())),
                }
            }
        }
        out.sort();
        out
    }

    #[test]
    fn a_change_under_another_spelling_is_undone_under_the_disks_own() {
        let (base, root, repo) = site("spelling");
        fs::create_dir_all(root.join("src/Parts")).unwrap();
        for f in ["src/Header.astro", "src/Parts/A.astro", "src/\u{e9}.astro"] {
            fs::write(root.join(f), "mine\n").unwrap();
        }
        // Told apart by the disk, they are two files and there is nothing to test.
        if root.join("src/header.astro").exists() {
            let there = on_disk(&root);
            let edit = |typed: &str, text: Option<&str>| {
                let full = root.join(typed);
                repo.change(&[typed.to_string()], Owner::Agent, "before", "edit", || Ok(text.map_or_else(|| fs::remove_file(&full), |t| fs::write(&full, t)).unwrap())).unwrap()
            };
            for (typed, real) in [("src/header.astro", "src/Header.astro"), ("src/parts/a.astro", "src/Parts/A.astro"), ("src/e\u{301}.astro", "src/\u{e9}.astro")] {
                if !root.join(typed).exists() {
                    continue;
                }
                // Edited twice, then deleted: each step goes back on its own, and again after that.
                for text in [Some("ai\n"), None, Some("ai again\n")] {
                    let (_, prev, head) = edit(typed, text);
                    assert_ne!(prev, head, "{typed}: a change is a step");
                    assert_eq!(fs::read_to_string(root.join(real)).ok().as_deref(), text);
                    repo.revert_turn(&prev, Some(&head), false, &[]).unwrap();
                    assert_eq!((on_disk(&root), fs::read_to_string(root.join(real)).unwrap()), (there.clone(), "mine\n".to_string()), "{typed}");
                }
                // Two steps undone as one, and nothing of them taken for the person's.
                let (_, prev, _) = edit(typed, Some("one\n"));
                edit(typed, None);
                repo.revert_turn(&prev, None, false, &[]).unwrap_err();
                let chat = repo.by(Some("a".into()));
                repo.revert_turn(&prev, None, true, &[]).unwrap();
                let start = repo.head();
                for t in ["two\n", "three\n"] {
                    chat.change(&[typed.to_string()], Owner::Agent, "before", "edit", || Ok(fs::write(root.join(typed), t).unwrap())).unwrap();
                }
                chat.revert_turn(&start, None, false, &[]).unwrap();
                assert_eq!((on_disk(&root), fs::read_to_string(root.join(real)).unwrap()), (there.clone(), "mine\n".to_string()), "{typed}");
            }
            // A new file lands in the folder that is there, and Undo removes it.
            let (_, prev, head) = edit("src/parts/New.astro", Some("ai\n"));
            assert!(on_disk(&root).contains(&"src/Parts/New.astro".to_string()));
            repo.revert_turn(&prev, Some(&head), false, &[]).unwrap();
            assert_eq!(on_disk(&root), there);
        }
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn undoing_a_rename_that_only_changes_case_keeps_the_files() {
        for (from, to) in [("Header.astro", "header.astro"), ("header.astro", "Header.astro"), ("Parts", "parts"), ("parts", "Parts"), ("\u{e9}.astro", "e\u{301}.astro"), ("e\u{301}.astro", "\u{e9}.astro")] {
            let (base, root, repo) = site("case");
            let folder = !from.ends_with(".astro");
            let files: Vec<String> = if folder { ["a", "b"].iter().map(|f| format!("src/{from}/{f}.astro")).collect() } else { vec![format!("src/{from}")] };
            for f in &files {
                fs::create_dir_all(root.join(f).parent().unwrap()).unwrap();
                fs::write(root.join(f), f).unwrap();
            }
            if folder {
                // Never in a snapshot, so the folder is not empty when its files are gone.
                fs::write(root.join("src").join(from).join(".DS_Store"), "x").unwrap();
            }
            let (_, before) = repo.commit("before").unwrap();
            let was = on_disk(&root);
            fs::rename(root.join("src").join(from), root.join("src").join(to)).unwrap();
            let (_, after) = repo.commit("renamed").unwrap();
            assert_ne!(on_disk(&root), was);
            repo.revert_turn(&before, Some(&after), false, &[]).unwrap();
            assert_eq!(on_disk(&root), was, "{from} -> {to}");
            assert!(files.iter().all(|f| read(&root, f) == *f));
            // The undo is noted whole: nothing is left that would count as the person's.
            let head = repo.head();
            assert_eq!(repo.commit("nothing new").unwrap(), (head.clone(), head));
            let _ = fs::remove_dir_all(&base);
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_failed_undo_puts_a_rename_that_only_changes_case_back() {
        use std::os::unix::fs::PermissionsExt;
        for (from, to) in [("Header.astro", "header.astro"), ("header.astro", "Header.astro")] {
            let (base, root, repo) = site("case-rollback");
            fs::create_dir_all(root.join("z")).unwrap();
            fs::write(root.join("z/f"), "old").unwrap();
            fs::write(root.join("src").join(from), "header").unwrap();
            let (_, before) = repo.commit("before").unwrap();
            fs::rename(root.join("src").join(from), root.join("src").join(to)).unwrap();
            fs::write(root.join("z/f"), "new").unwrap();
            let (_, after) = repo.commit("turn").unwrap();
            let is = on_disk(&root);
            fs::set_permissions(root.join("z"), fs::Permissions::from_mode(0o555)).unwrap();
            let e = repo.revert_turn(&before, Some(&after), false, &[]).unwrap_err();
            fs::set_permissions(root.join("z"), fs::Permissions::from_mode(0o755)).unwrap();
            assert_eq!(e.1, "revert_failed");
            assert_eq!((on_disk(&root), read(&root, &format!("src/{to}"))), (is, "header".into()));
            let _ = fs::remove_dir_all(&base);
        }
    }

    #[test]
    fn a_file_the_person_renamed_by_case_since_is_a_conflict() {
        let (base, root, repo) = site("case-person");
        fs::write(root.join("src/Header.astro"), "header").unwrap();
        // Only where the disk does not tell cases apart are they one file.
        if root.join("src/HEADER.astro").exists() {
            let (_, before) = repo.commit("before").unwrap();
            fs::remove_file(root.join("src/Header.astro")).unwrap();
            let (_, after) = repo.commit("turn").unwrap();
            fs::write(root.join("src/HEADER.astro"), "person").unwrap();
            for keep in [vec![], vec!["src/HEADER.astro".to_string()]] {
                let e = repo.revert_turn(&before, Some(&after), false, &keep).unwrap_err();
                assert!(e.1 == "revert_conflict" && e.2.contains("src/HEADER.astro"));
            }
            assert_eq!(read(&root, "src/HEADER.astro"), "person");
        }
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn a_damaged_history_is_set_aside_and_never_undone_into_a_deletion() {
        let damages: [fn(&Snapshots); 4] = [
            |r| fs::write(r.dir.join("HEAD"), "").unwrap(),
            |r| fs::remove_file(r.dir.join("HEAD")).unwrap(),
            |r| fs::write(r.dir.join("commits").join(format!("{}.json", r.head())), "{").unwrap(),
            |r| fs::remove_file(r.dir.join("commits").join(format!("{}.json", r.head()))).unwrap(),
        ];
        for damage in damages {
            let (base, root, repo) = site("damaged");
            let before = repo.head();
            fs::write(root.join("src/index.astro"), "agent\n").unwrap();
            let (_, after) = repo.commit("turn").unwrap();
            damage(&repo);
            assert!(repo.commit("next").unwrap_err().contains("damaged"));

            // The site can be worked on again, from the files as they are.
            repo.ensure();
            let e = repo.revert_turn(&before, Some(&after), false, &[]).unwrap_err();
            assert!(e.1 == "invalid_commit" && e.2.contains("started over"), "{}", e.2);
            assert_eq!(repo.head_files().unwrap().len(), 1);
            assert!(set_aside(&repo.dir)[0].join("commits").join(format!("{before}.json")).is_file());
            assert_eq!(read(&root, "src/index.astro"), "agent\n");
            fs::write(root.join("src/index.astro"), "later\n").unwrap();
            let (prev, next) = repo.commit("later").unwrap();
            repo.revert_turn(&prev, Some(&next), false, &[]).unwrap();
            assert_eq!(read(&root, "src/index.astro"), "agent\n");
            forget(&base, &root).unwrap();
            assert!(set_aside(&repo.dir).is_empty());
            let _ = fs::remove_dir_all(&base);
        }
    }

    #[test]
    fn nothing_is_dropped_while_a_snapshot_cannot_be_read() {
        let (base, root, repo) = site("tidy-damaged");
        let first = repo.head();
        let ids: Vec<String> = (0..5)
            .map(|i| {
                fs::write(root.join("src/index.astro"), format!("version {i}\n")).unwrap();
                repo.commit("v").unwrap().1
            })
            .collect();
        fs::write(repo.dir.join("commits").join(format!("{}.json", ids[2])), "").unwrap();
        repo.tidy(20, u64::MAX);
        assert!(repo.commit_exists(&first) && repo.commit_exists(&ids[0]));
        repo.revert_turn(&first, Some(&ids[0]), true, &[]).unwrap();
        assert_eq!(read(&root, "src/index.astro"), "one\ntwo\nthree\n");
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn a_content_that_was_cut_short_is_kept_again() {
        let (base, root, repo) = site("repair");
        let e = repo.head_files().unwrap()["src/index.astro"].clone();
        fs::write(repo.blob_path(&e.hash), "").unwrap();
        let before = repo.commit("nothing changed").unwrap().1;
        fs::write(root.join("src/index.astro"), "agent\n").unwrap();
        let (_, after) = repo.commit("turn").unwrap();
        repo.revert_turn(&before, Some(&after), false, &[]).unwrap();
        assert_eq!(read(&root, "src/index.astro"), "one\ntwo\nthree\n");
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn rewinding_a_chat_stops_at_what_another_chat_changed() {
        let (base, root, repo) = site("rewind-chats");
        let start = repo.head();
        let write = |chat: Option<&str>, file: &str| {
            let full = root.join(file);
            let repo = repo.by(chat.map(str::to_string));
            repo.change(&[file.to_string()], Owner::Agent, "before", "write", || Ok(fs::write(full, "agent\n").unwrap())).unwrap()
        };
        write(Some("a"), "src/a.astro");
        write(Some("b"), "src/b.astro");
        // Saved before chats were noted.
        write(None, "src/old.astro");
        let a = repo.by(Some("a".into()));
        let e = a.revert_turn(&start, None, false, &[]).unwrap_err();
        assert_eq!((e.0, e.1), (StatusCode::CONFLICT, "revert_conflict"));
        assert!(e.2.contains("Another chat changed these files since then: src/b.astro.") && e.2.contains("did not note in which chat: src/old.astro."), "{}", e.2);
        assert!(!e.2.contains("src/a.astro") && !e.2.to_lowercase().contains("your edits"));
        assert!(root.join("src/a.astro").exists());
        // Nobody's name for who asks is no reason to take anyone's work for theirs.
        assert!(repo.revert_turn(&start, None, false, &[]).unwrap_err().2.contains("src/a.astro"));

        a.revert_turn(&start, None, false, &["src/b.astro".into(), "src/old.astro".into()]).unwrap();
        assert!(!root.join("src/a.astro").exists() && root.join("src/b.astro").exists() && root.join("src/old.astro").exists());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn keys_are_never_kept_and_never_deleted_by_an_undo() {
        let (base, root, repo) = site("keys");
        let keys = ["server.pem", "Server.KEY", "id.p12", ".npmrc", "src/.NETRC"];
        for f in keys {
            fs::write(root.join(f), "secret").unwrap();
        }
        assert_eq!(repo.commit("keys").unwrap().1, repo.head());
        assert_eq!(repo.head_files().unwrap().into_keys().collect::<Vec<_>>(), ["src/index.astro"]);

        // A history from before they were left out.
        let id = repo.head();
        let file = repo.dir.join("commits").join(format!("{id}.json"));
        let mut old: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
        for f in keys {
            old["files"][f] = json!({ "h": sha256_hex(b"earlier"), "n": 7 });
        }
        fs::write(&file, old.to_string()).unwrap();
        assert_eq!(repo.commit("nothing changed").unwrap(), (id.clone(), id.clone()));
        fs::write(root.join("src/index.astro"), "agent\n").unwrap();
        let (_, after) = repo.commit("turn").unwrap();
        assert_eq!(repo.diff_paths(&id, &after).unwrap(), ["src/index.astro"]);
        repo.revert_turn(&id, Some(&after), false, &[]).unwrap();
        repo.revert_turn(&id, None, false, &[]).unwrap();
        assert!(keys.iter().all(|f| read(&root, f) == "secret"));
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn revert_turn_matches_keep_by_disk_spelling_and_updates_respell_siblings() {
        let (base, root, repo) = site("respell-siblings");
        fs::create_dir_all(root.join("src/Parts")).unwrap();
        fs::write(root.join("src/Parts/a.astro"), "a\n").unwrap();
        fs::write(root.join("src/Parts/sibling.astro"), "sib\n").unwrap();
        if root.join("src/parts/a.astro").exists() {
            let (_, before) = repo.commit("before").unwrap();
            // Turn renames directory to lowercase by rewriting a.astro under lowercase parent, while sibling stays untouched.
            fs::rename(root.join("src/Parts"), root.join("src/parts")).unwrap();
            fs::write(root.join("src/parts/a.astro"), "a2\n").unwrap();
            let (_, after) = repo.commit("turn").unwrap();
            // `sibling.astro` is in HEAD under `src/parts/sibling.astro`; reverting `a.astro` respells `src/parts` -> `src/Parts`.
            repo.revert_turn(&before, Some(&after), false, &[]).unwrap();
            assert!(on_disk(&root).contains(&"src/Parts/sibling.astro".to_string()));
            let head_keys: Vec<String> = repo.head_files().unwrap().into_keys().collect();
            assert!(head_keys.contains(&"src/Parts/sibling.astro".to_string()), "{head_keys:?}");
            assert!(!head_keys.contains(&"src/parts/sibling.astro".to_string()), "{head_keys:?}");

            // `keep` spelled in a different case still protects the file on disk.
            fs::write(root.join("src/Parts/a.astro"), "a3\n").unwrap();
            let (_, after2) = repo.commit("turn2").unwrap();
            repo.revert_turn(&before, Some(&after2), false, &["src/parts/a.astro".to_string()]).unwrap();
            assert_eq!(read(&root, "src/Parts/a.astro"), "a3\n");
        }
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn racy_stat_cache_never_misses_back_to_back_same_size_writes() {
        let now = SystemTime::now();
        assert!(!stat_cache_usable(None, now));
        assert!(!stat_cache_usable(Some(now), now));
        assert!(!stat_cache_usable(Some(now + Duration::from_secs(5)), now));
        assert!(!stat_cache_usable(Some(now - Duration::from_millis(500)), now));
        assert!(stat_cache_usable(Some(now - RACY_STAT_WINDOW - Duration::from_millis(10)), now));

        let (base, root, repo) = site("racy-stat");
        let file = root.join("src/index.astro");
        fs::write(&file, "a\n").unwrap();
        let mut mem = repo.lock();
        let first = repo.scan(&mut mem).unwrap();
        fs::write(&file, "b\n").unwrap();
        let second = repo.scan(&mut mem).unwrap();
        assert_ne!(first.get("src/index.astro"), second.get("src/index.astro"));
        drop(mem);
        let _ = fs::remove_dir_all(&base);
    }
}
