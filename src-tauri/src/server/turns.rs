//! Whose change is it? While agents work in a site's folder, this follows which files each of them
//! really changed, so Undo takes back an agent's work and nothing else.
//!
//! - An editing tool says which files it writes: those are the agent's.
//! - A shell command does not: the files that change while it runs are.
//! - A file changed at any other time, by Studio, or while the commands of two agents were running
//!   is not known to be the agent's. It is kept as the person's and never undone.
//! - A file someone changes after the agent's last write to it is theirs from then on.
//!
//! What an agent changed is snapshotted when its turn ends, on top of everything else, so its two
//! snapshots differ in exactly its files.

use super::snapshots::{changed_at, changed_paths, Changes, Entry, Manifest, Memory, Owner, Snapshots};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime};

/// How late the news of a tool starting may reach Studio: a change this recent may be its own.
const LATE: Duration = Duration::from_secs(1);

/// What a tool call may change.
#[derive(Clone, Debug, PartialEq)]
pub enum Reach {
    Files(Vec<String>),
    /// A shell command, or an edit that does not say of what.
    Anything,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Touch {
    /// `since` when the tool started before this was heard of.
    Start { id: String, reach: Reach, since: Option<SystemTime> },
    Done { id: String },
}

impl Touch {
    pub fn start(id: &str, reach: Reach) -> Self {
        Touch::Start { id: id.to_string(), reach, since: None }
    }
    pub fn done(id: &str) -> Self {
        Touch::Done { id: id.to_string() }
    }
}

/// What a tool of an agent's may change, by its name and input. `None` for tools that only read.
pub fn reach_of(name: &str, input: &Value) -> Option<Reach> {
    let short: String = name.chars().filter(char::is_ascii_alphanumeric).collect::<String>().to_ascii_lowercase();
    match short.as_str() {
        "bash" | "shell" | "localshell" | "commandexecution" | "runshellcommand" | "runcommand" | "exec" | "execcommand" | "terminal" => Some(Reach::Anything),
        "write" | "edit" | "multiedit" | "notebookedit" | "applypatch" | "patch" | "filechange" | "writefile" | "writetofile" | "createfile" | "editfile" | "replace" | "strreplace"
        | "replacefilecontent" | "multireplacefilecontent" | "delete" | "deletefile" | "move" | "movefile" => {
            let files = written_paths(input);
            Some(if files.is_empty() { Reach::Anything } else { Reach::Files(files) })
        }
        _ => None,
    }
}

fn written_paths(input: &Value) -> Vec<String> {
    let mut out: Vec<String> = vec![];
    let mut take = |v: Option<&Value>| out.extend(v.and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string));
    for key in ["file_path", "filePath", "path", "notebook_path", "notebookPath", "TargetFile", "AbsolutePath", "source", "destination", "old_path", "new_path"] {
        take(input.get(key));
    }
    for change in input.get("changes").and_then(Value::as_array).into_iter().flatten() {
        take(change.get("path"));
        take(change.get("move_path"));
        take(change.pointer("/kind/move_path"));
    }
    for key in ["patchText", "patch", "input"] {
        for line in input.get(key).and_then(Value::as_str).unwrap_or("").lines() {
            for mark in ["*** Add File: ", "*** Update File: ", "*** Delete File: ", "*** Move to: "] {
                out.extend(line.strip_prefix(mark).map(|p| p.trim().to_string()));
            }
        }
    }
    out
}

struct Tool {
    started: SystemTime,
    anything: bool,
    paths: BTreeSet<String>,
}

impl Tool {
    fn names(&self, rel: &str) -> bool {
        // The name of a folder stands for what is in it; the disk does not tell cases apart.
        self.paths.iter().any(|p| {
            let same = rel.get(..p.len()).is_some_and(|start| start.eq_ignore_ascii_case(p));
            same && (rel.len() == p.len() || rel.as_bytes()[p.len()] == b'/')
        })
    }
    /// Whether a file that changed at `at` may be this tool's doing.
    fn may_have(&self, rel: &str, at: Option<SystemTime>) -> bool {
        self.names(rel) || (self.anything && at.is_none_or(|at| at + LATE >= self.started))
    }
}

struct Running {
    id: u64,
    root: PathBuf,
    chat: Option<String>,
    /// The snapshot it started from.
    start: String,
    /// Each file as it was when it was last known whose it is.
    known: Manifest,
    /// What this agent changed, as it left it.
    agent: Changes,
    /// What others changed meanwhile.
    others: BTreeSet<String>,
    tools: HashMap<String, Tool>,
}

impl Running {
    fn learn(&mut self, rel: &str, now: Option<&Entry>) {
        match now {
            Some(e) => self.known.insert(rel.to_string(), e.clone()),
            None => self.known.remove(rel),
        };
    }
    /// The file is not this agent's (any more).
    fn not_mine(&mut self, rel: &str, now: Option<&Entry>) {
        self.learn(rel, now);
        self.agent.remove(rel);
        self.others.insert(rel.to_string());
    }
}

/// The agents at work, in every folder. The lock is only ever taken with the folder's store locked.
#[derive(Clone, Default)]
pub struct Turns(Arc<Mutex<Vec<Running>>>);

impl Turns {
    fn lock(&self) -> MutexGuard<'_, Vec<Running>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Changed files that wait for an agent's turn to end, or may be the doing of a tool still running.
    pub fn waiting(&self, root: &Path, now: &Manifest, head: &Manifest) -> BTreeSet<String> {
        let running = self.lock();
        let here: Vec<&Running> = running.iter().filter(|t| crate::process_guard::path_eq(&t.root, root)).collect();
        if here.is_empty() {
            return BTreeSet::new();
        }
        changed_paths(head, now)
            .into_iter()
            .filter(|p| {
                let at = changed_at(root, p);
                here.iter().any(|t| {
                    t.agent.get(p).is_some_and(|e| e.as_ref() == now.get(p)) || (t.known.get(p) != now.get(p) && t.tools.values().any(|tool| tool.may_have(p, at)))
                })
            })
            .collect()
    }

    /// These files by the chat of the agent at work on them; `None` where that is not known.
    pub fn by_chat(&self, root: &Path, files: Changes) -> BTreeMap<Option<String>, Changes> {
        let running = self.lock();
        let mut out: BTreeMap<Option<String>, Changes> = BTreeMap::new();
        for (p, e) in files {
            let of = running
                .iter()
                .filter(|t| crate::process_guard::path_eq(&t.root, root))
                .find(|t| t.agent.contains_key(&p) || t.tools.values().any(|tool| tool.names(&p)));
            out.entry(of.and_then(|t| t.chat.clone())).or_default().insert(p, e);
        }
        out
    }

    /// Contents a turn still needs though no snapshot may hold them.
    pub fn held(&self, root: &Path) -> Vec<Entry> {
        self.lock()
            .iter()
            .filter(|t| crate::process_guard::path_eq(&t.root, root))
            .flat_map(|t| t.agent.values().flatten().cloned())
            .collect()
    }

    /// Studio itself changed these files: they are no running agent's.
    pub fn changed_outside(&self, root: &Path, now: &Changes) {
        for t in self.lock().iter_mut().filter(|t| crate::process_guard::path_eq(&t.root, root)) {
            for (rel, e) in now {
                if t.known.get(rel) != e.as_ref() {
                    t.not_mine(rel, e.as_ref());
                }
            }
        }
    }
}

/// What came of a turn: the snapshots before and after the agent's own changes.
#[derive(Debug, Default)]
pub struct Outcome {
    /// The files it changed; none, and no snapshots, when it changed nothing.
    pub files: Vec<String>,
    pub prev: String,
    pub commit: String,
    /// Files others changed while it ran.
    pub kept: Vec<String>,
}

struct Inner {
    repo: Snapshots,
    id: u64,
    cwd: PathBuf,
}

impl Drop for Inner {
    fn drop(&mut self) {
        self.repo.turns.lock().retain(|t| t.id != self.id);
    }
}

/// One turn of an agent in a site's folder.
#[derive(Clone)]
pub struct Turn(Arc<Inner>);

impl Turn {
    /// Snapshots what is there and starts following. An error means the turn could not be undone, so
    /// it must not start.
    pub fn start(repo: Snapshots, agent: &str) -> Result<Self, String> {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
        let id = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        {
            let mut mem = repo.lock();
            repo.open(&mut mem)?;
            repo.sweep(&mut mem, Owner::User, &format!("studio: before {agent}"))?;
            let known = repo.scan(&mut mem)?;
            repo.turns.lock().push(Running { id, root: repo.root.clone(), chat: repo.chat.clone(), start: repo.head(), known, agent: Changes::new(), others: BTreeSet::new(), tools: HashMap::new() });
        }
        let cwd = repo.root.clone();
        Ok(Self(Arc::new(Inner { repo, id, cwd })))
    }

    pub fn repo(&self) -> &Snapshots {
        &self.0.repo
    }

    /// A path as an agent wrote it, as one inside the site's folder.
    fn relative(&self, raw: &str) -> Option<String> {
        let raw = raw
            .strip_prefix("file://")
            .map(|s| {
                let b = s.as_bytes();
                if b.len() >= 3 && b[0] == b'/' && b[1].is_ascii_alphabetic() && b[2] == b':' {
                    &s[1..]
                } else {
                    s
                }
            })
            .unwrap_or(raw);
        let full = self.0.cwd.join(raw);
        // The nearest folder that exists, by its real path, then the rest.
        let (mut base, mut rest) = (full.as_path(), vec![]);
        let real = loop {
            if let Ok(real) = crate::process_guard::canonicalize_clean(base) {
                break real;
            }
            rest.push(base.file_name()?.to_os_string());
            base = base.parent()?;
        };
        let real = rest.into_iter().rev().fold(real, |p, name| p.join(name));
        let root_clean = crate::process_guard::canonicalize_clean(&self.0.repo.root)
            .unwrap_or_else(|_| crate::process_guard::strip_windows_verbatim_prefix(self.0.repo.root.clone()));
        let rel = crate::process_guard::strip_prefix_ci(&real, &root_clean)?;
        let s = crate::process_guard::to_slash_rel(&rel);
        (!s.is_empty()).then_some(s)
    }

    /// Takes in that a tool started or finished.
    pub fn touch(&self, touch: Touch) {
        let mut mem = self.0.repo.lock();
        // What cannot be read now is looked at again with the next tool, or when the turn ends.
        let Ok(now) = self.0.repo.scan(&mut mem) else { return };
        match touch {
            Touch::Start { id, reach, since } => {
                let heard = since.unwrap_or_else(SystemTime::now);
                let (anything, paths) = match reach {
                    Reach::Anything => (true, BTreeSet::new()),
                    Reach::Files(files) => (false, files.iter().filter_map(|f| self.relative(f)).collect()),
                };
                if !anything && paths.is_empty() {
                    return;
                }
                let mut stale = vec![];
                self.with(|t| {
                    let started = t.tools.get(&id).map(|tool| tool.started).unwrap_or(heard);
                    let new = Tool { started, anything, paths };
                    stale = changed_paths(&t.known, &now)
                        .into_iter()
                        .filter(|p| new.anything || new.names(p))
                        .filter(|p| {
                            // Changed before this tool, and by none that is running: not the agent's.
                            let at = changed_at(&t.root, p);
                            at.is_some_and(|at| at + LATE < started) && !t.tools.values().any(|tool| tool.may_have(p, at))
                        })
                        .collect();
                    let tool = t.tools.entry(id).or_insert(Tool { started, anything: false, paths: BTreeSet::new() });
                    tool.anything |= new.anything;
                    tool.paths.extend(new.paths);
                });
                self.hand_over(&mut mem, &now, stale);
            }
            Touch::Done { id } => {
                let mut tool = None;
                self.with(|t| tool = t.tools.remove(&id));
                if let Some(tool) = tool {
                    self.claim(&mut mem, &now, &tool);
                }
            }
        }
    }

    /// The person just answered what the agent asked. A single command that waited for that had not
    /// started: what changed meanwhile is not its doing.
    pub fn answered(&self) {
        let mut mem = self.0.repo.lock();
        let Ok(now) = self.0.repo.scan(&mut mem) else { return };
        let mut stale = vec![];
        self.with(|t| {
            if t.tools.len() == 1 {
                stale = changed_paths(&t.known, &now);
                t.tools.values_mut().for_each(|tool| tool.started = SystemTime::now());
            }
        });
        self.hand_over(&mut mem, &now, stale);
    }

    fn with(&self, f: impl FnOnce(&mut Running)) {
        if let Some(t) = self.0.repo.turns.lock().iter_mut().find(|t| t.id == self.0.id) {
            f(t);
        }
    }

    /// These files were changed by the person: snapshotted as such now, so undoing what the agent does
    /// to them next returns to the person's version.
    fn hand_over(&self, mem: &mut Memory, now: &Manifest, files: Vec<String>) {
        if files.is_empty() {
            return;
        }
        let mut before = Changes::new();
        self.with(|t| {
            for p in &files {
                before.extend(t.agent.remove_entry(p));
                t.not_mine(p, now.get(p));
            }
        });
        let theirs = files.into_iter().map(|p| (p.clone(), now.get(&p).cloned())).collect();
        // Failing here loses no file: they only stay unsnapshotted until the turn ends, which reports it.
        let _ = self.0.repo.record(mem, before, Owner::Agent, "studio: agent edit").and_then(|_| self.0.repo.record(mem, theirs, Owner::User, "studio: edits during a turn"));
    }

    /// What this tool changed is the agent's.
    fn claim(&self, mem: &mut Memory, now: &Manifest, tool: &Tool) {
        let repo = &self.0.repo;
        let (mut mine, mut nobodys, mut overwritten) = (vec![], vec![], BTreeMap::<Option<String>, Changes>::new());
        {
            let mut running = repo.turns.lock();
            let Some(at) = running.iter().position(|t| t.id == self.0.id) else { return };
            for p in changed_paths(&running[at].known, now).into_iter().filter(|p| tool.anything || tool.names(p)) {
                let when = changed_at(&repo.root, &p);
                let mut others = running
                    .iter()
                    .enumerate()
                    .filter(|(i, t)| *i != at && crate::process_guard::path_eq(&t.root, &repo.root))
                    .map(|(_, t)| t);
                if tool.names(&p) {
                    mine.push(p);
                } else if others.clone().any(|t| t.tools.values().any(|o| o.names(&p))) {
                    // Another agent is writing it: its own news settles it.
                } else if others.any(|t| t.tools.values().any(|o| o.may_have(&p, when))) {
                    nobodys.push(p);
                } else {
                    mine.push(p);
                }
            }
            for p in &nobodys {
                running
                    .iter_mut()
                    .filter(|t| crate::process_guard::path_eq(&t.root, &repo.root))
                    .for_each(|t| t.not_mine(p, now.get(p)));
            }
        }
        for p in mine {
            // Kept now: the person may change the file before the turn ends.
            let entry = match now.get(&p).map(|e| repo.keep(mem, &p, e)).transpose() {
                Ok(e) => e,
                Err(_) => now.get(&p).cloned(),
            };
            let mut running = repo.turns.lock();
            for t in running.iter_mut().filter(|t| crate::process_guard::path_eq(&t.root, &repo.root)) {
                if t.id == self.0.id {
                    t.learn(&p, entry.as_ref());
                    t.agent.insert(p.clone(), entry.clone());
                    t.others.remove(&p);
                } else {
                    overwritten.entry(t.chat.clone()).or_default().extend(t.agent.remove_entry(&p));
                    t.not_mine(&p, entry.as_ref());
                }
            }
        }
        // Another agent's version this one wrote over: what undoing this turn returns to.
        for (chat, files) in overwritten {
            let _ = repo.by(chat).record(mem, files, Owner::Agent, "studio: agent edit");
        }
    }

    /// Ends the turn: everyone else's changes are snapshotted first, then the agent's.
    pub fn finish(&self, agent: &str) -> Result<Outcome, String> {
        let repo = &self.0.repo;
        let mut mem = repo.lock();
        let done = self.settle(&mut mem, agent);
        repo.turns.lock().retain(|t| t.id != self.0.id);
        done
    }

    fn settle(&self, mem: &mut Memory, agent: &str) -> Result<Outcome, String> {
        let repo = &self.0.repo;
        let now = repo.scan(mem)?;
        // Without the snapshot it started from, nothing says what was there before the agent.
        let mut start = String::new();
        self.with(|t| start = t.start.clone());
        if !repo.descends_from(&start) {
            return Err("The snapshot from before it started is no longer in the site's undo history.".into());
        }
        // Tools the turn ended in the middle of.
        let mut open = vec![];
        self.with(|t| open = std::mem::take(&mut t.tools).into_values().collect());
        for tool in &open {
            self.claim(mem, &now, tool);
        }
        let (mut mine, mut kept) = (Changes::new(), BTreeSet::new());
        self.with(|t| {
            kept = std::mem::take(&mut t.others);
            // Only what is still as the agent left it.
            let (same, changed): (BTreeMap<_, _>, BTreeMap<_, _>) = std::mem::take(&mut t.agent).into_iter().partition(|(p, e)| now.get(p) == e.as_ref());
            t.agent = same.clone();
            mine = same;
            kept.extend(changed.into_keys());
        });
        let before_sweep = repo.head_files()?;
        repo.sweep(mem, Owner::User, &format!("studio: edits while {agent} worked"))?;
        let swept = repo.head_files()?;
        kept.extend(changed_paths(&before_sweep, &swept));
        kept.retain(|p| !mine.contains_key(p));
        let files: Vec<String> = mine.iter().filter(|(p, e)| swept.get(*p) != e.as_ref()).map(|(p, _)| p.clone()).collect();
        let kept = kept.into_iter().collect();
        if files.is_empty() {
            return Ok(Outcome { kept, ..Default::default() });
        }
        let (prev, commit) = repo.record(mem, mine, Owner::Agent, &format!("studio: {agent} edit"))?;
        Ok(Outcome { files, prev, commit, kept })
    }
}

#[cfg(test)]
mod tests {
    use super::super::snapshots::tests::{break_store, site};
    use super::*;
    use serde_json::json;
    use std::fs;

    fn files(f: &str) -> Reach {
        Reach::Files(vec![f.to_string()])
    }

    fn read(root: &Path, rel: &str) -> Option<String> {
        fs::read_to_string(root.join(rel)).ok()
    }

    /// Longer than news of a tool may be late.
    fn a_while() {
        std::thread::sleep(LATE + Duration::from_millis(150));
    }

    #[test]
    fn undo_takes_back_the_agents_files_and_nothing_else() {
        let (base, root, repo) = site("turn-own");
        fs::write(root.join("src/a.astro"), "a\n").unwrap();
        let turn = Turn::start(repo.clone(), "Agent").unwrap();
        turn.touch(Touch::start("1", files(root.join("src/index.astro").to_str().unwrap())));
        fs::write(root.join("src/index.astro"), "agent\n").unwrap();
        turn.touch(Touch::done("1"));
        // Meanwhile the person edits one file and makes another in their own editor.
        fs::write(root.join("src/a.astro"), "person\n").unwrap();
        fs::write(root.join("src/b.astro"), "person\n").unwrap();
        let out = turn.finish("Agent").unwrap();
        assert_eq!(out.files, ["src/index.astro"]);
        assert_eq!(out.kept, ["src/a.astro", "src/b.astro"]);
        assert_eq!(repo.diff_paths(&out.prev, &out.commit).unwrap(), ["src/index.astro"]);

        repo.revert_turn(&out.prev, Some(&out.commit), false, &out.kept).unwrap();
        assert_eq!(read(&root, "src/index.astro").unwrap(), "one\ntwo\nthree\n");
        assert_eq!((read(&root, "src/a.astro").unwrap(), read(&root, "src/b.astro").unwrap()), ("person\n".into(), "person\n".into()));
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn a_file_the_person_changed_after_the_agent_is_theirs() {
        let (base, root, repo) = site("turn-after");
        let turn = Turn::start(repo.clone(), "Agent").unwrap();
        for f in ["src/index.astro", "src/new.astro"] {
            turn.touch(Touch::start(f, files(f)));
            fs::write(root.join(f), "agent\n").unwrap();
            turn.touch(Touch::done(f));
        }
        fs::write(root.join("src/index.astro"), "agent\nperson\n").unwrap();
        let out = turn.finish("Agent").unwrap();
        assert_eq!((out.files, out.kept), (vec!["src/new.astro".to_string()], vec!["src/index.astro".to_string()]));
        repo.revert_turn(&out.prev, Some(&out.commit), false, &[]).unwrap();
        assert_eq!((read(&root, "src/index.astro").unwrap(), read(&root, "src/new.astro")), ("agent\nperson\n".into(), None));
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn a_command_is_credited_with_what_changed_while_it_ran() {
        let (base, root, repo) = site("turn-command");
        fs::write(root.join("src/old.astro"), "old\n").unwrap();
        let turn = Turn::start(repo.clone(), "Agent").unwrap();
        fs::write(root.join("src/person.astro"), "person\n").unwrap();
        a_while();
        turn.touch(Touch::start("sh", Reach::Anything));
        fs::write(root.join("src/index.astro"), "formatted\n").unwrap();
        fs::remove_file(root.join("src/old.astro")).unwrap();
        turn.touch(Touch::done("sh"));
        fs::write(root.join("src/later.astro"), "person\n").unwrap();
        let out = turn.finish("Agent").unwrap();
        assert_eq!(out.files, ["src/index.astro", "src/old.astro"]);
        repo.revert_turn(&out.prev, Some(&out.commit), false, &[]).unwrap();
        assert_eq!(read(&root, "src/old.astro").unwrap(), "old\n");
        assert!(read(&root, "src/person.astro").is_some() && read(&root, "src/later.astro").is_some());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn a_command_that_waited_for_approval_is_not_credited_with_the_wait() {
        let (base, root, repo) = site("turn-approval");
        let turn = Turn::start(repo, "Agent").unwrap();
        turn.touch(Touch::start("sh", Reach::Anything));
        fs::write(root.join("src/person.astro"), "person\n").unwrap();
        turn.answered();
        fs::write(root.join("src/index.astro"), "agent\n").unwrap();
        // Stopped before the command said it was done.
        let out = turn.finish("Agent").unwrap();
        assert_eq!((out.files, out.kept), (vec!["src/index.astro".to_string()], vec!["src/person.astro".to_string()]));
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn undo_returns_to_the_persons_version_when_the_agent_wrote_over_it() {
        let (base, root, repo) = site("turn-over");
        let turn = Turn::start(repo.clone(), "Agent").unwrap();
        turn.touch(Touch::start("1", files("src/index.astro")));
        fs::write(root.join("src/index.astro"), "agent\n").unwrap();
        turn.touch(Touch::done("1"));
        fs::write(root.join("src/index.astro"), "person\n").unwrap();
        a_while();
        turn.touch(Touch::start("2", files("src/index.astro")));
        fs::write(root.join("src/index.astro"), "agent again\n").unwrap();
        turn.touch(Touch::done("2"));
        let out = turn.finish("Agent").unwrap();
        assert!(out.kept.is_empty());
        repo.revert_turn(&out.prev, Some(&out.commit), false, &out.kept).unwrap();
        assert_eq!(read(&root, "src/index.astro").unwrap(), "person\n");
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn two_agents_at_once_never_claim_each_others_files() {
        let (base, root, repo) = site("turn-two");
        let (a, b) = (Turn::start(repo.clone(), "A").unwrap(), Turn::start(repo.clone(), "B").unwrap());
        // B edits a file while a command of A's runs.
        a.touch(Touch::start("sh", Reach::Anything));
        b.touch(Touch::start("e", files("src/b.astro")));
        fs::write(root.join("src/b.astro"), "b\n").unwrap();
        fs::write(root.join("src/a.astro"), "a\n").unwrap();
        a.touch(Touch::done("sh"));
        b.touch(Touch::done("e"));
        // Commands of both: nobody can tell, so neither may undo it.
        a.touch(Touch::start("sh2", Reach::Anything));
        b.touch(Touch::start("sh2", Reach::Anything));
        fs::write(root.join("src/both.astro"), "?\n").unwrap();
        a.touch(Touch::done("sh2"));
        b.touch(Touch::done("sh2"));
        // B writes over what A left.
        a.touch(Touch::start("i", files("src/index.astro")));
        fs::write(root.join("src/index.astro"), "a\n").unwrap();
        a.touch(Touch::done("i"));
        b.touch(Touch::start("i", files("src/index.astro")));
        fs::write(root.join("src/index.astro"), "b\n").unwrap();
        b.touch(Touch::done("i"));

        // A ends first: B's unfinished work does not become the person's.
        let out_a = a.finish("A").unwrap();
        assert_eq!(out_a.files, ["src/a.astro"]);
        let out_b = b.finish("B").unwrap();
        assert_eq!(out_b.files, ["src/b.astro", "src/index.astro"]);

        repo.revert_turn(&out_b.prev, Some(&out_b.commit), false, &out_b.kept).unwrap();
        assert_eq!((read(&root, "src/index.astro").unwrap(), read(&root, "src/b.astro")), ("a\n".into(), None));
        repo.revert_turn(&out_a.prev, Some(&out_a.commit), false, &out_a.kept).unwrap();
        assert_eq!((read(&root, "src/a.astro"), read(&root, "src/both.astro").unwrap()), (None, "?\n".into()));
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn a_write_through_studio_during_a_turn_is_a_step_of_its_own() {
        let (base, root, repo) = site("turn-studio");
        let turn = Turn::start(repo.clone(), "Agent").unwrap();
        for f in ["src/index.astro", "src/agent.astro"] {
            turn.touch(Touch::start(f, files(f)));
            fs::write(root.join(f), "agent\n").unwrap();
            turn.touch(Touch::done(f));
        }
        let file = root.join("src/index.astro");
        let (_, prev, next) = repo
            .change(&["src/index.astro".into()], Owner::Agent, "before", "write", || {
                fs::write(&file, "another chat\n").unwrap();
                Ok(())
            })
            .unwrap();
        assert_eq!(repo.diff_paths(&prev, &next).unwrap(), ["src/index.astro"]);
        let out = turn.finish("Agent").unwrap();
        assert_eq!((out.files, out.kept), (vec!["src/agent.astro".to_string()], vec!["src/index.astro".to_string()]));
        repo.revert_turn(&prev, Some(&next), false, &[]).unwrap();
        assert_eq!(read(&root, "src/index.astro").unwrap(), "agent\n");
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn a_turn_that_only_read_leaves_no_undo_and_one_that_cannot_be_saved_says_so() {
        let (base, root, repo) = site("turn-none");
        let turn = Turn::start(repo.clone(), "Agent").unwrap();
        fs::write(root.join("src/person.astro"), "person\n").unwrap();
        let out = turn.finish("Agent").unwrap();
        assert!(out.files.is_empty() && out.commit.is_empty());
        assert_eq!(out.kept, ["src/person.astro"]);

        let turn = Turn::start(repo.clone(), "Agent").unwrap();
        turn.touch(Touch::start("1", files("src/index.astro")));
        fs::write(root.join("src/index.astro"), "agent\n").unwrap();
        break_store(&repo);
        turn.touch(Touch::done("1"));
        assert!(turn.finish("Agent").is_err());
        // Neither turn is followed any more.
        assert!(repo.turns.lock().is_empty());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn tools_say_what_they_may_change() {
        assert_eq!(reach_of("Write", &json!({ "file_path": "a.astro", "content": "x" })), Some(files("a.astro")));
        assert_eq!(reach_of("notebook_edit", &json!({})), Some(Reach::Anything));
        assert_eq!(reach_of("run_command", &Value::Null), Some(Reach::Anything));
        for name in ["Read", "Grep", "mcp__studio__studio_build_preview", "cms_create_entry", "Task"] {
            assert_eq!(reach_of(name, &json!({ "path": "a" })), None, "{name}");
        }
        let patch = "*** Begin Patch\n*** Update File: src/a.astro\n*** Move to: src/b.astro\n@@\n-x\n+y\n*** Add File: src/c.astro\n+z\n*** End Patch";
        assert_eq!(reach_of("apply_patch", &json!({ "patchText": patch })), Some(Reach::Files(vec!["src/a.astro".into(), "src/b.astro".into(), "src/c.astro".into()])));
        let moved = json!({ "changes": [{ "path": "/s/a", "kind": { "type": "update", "move_path": "/s/b" } }] });
        assert_eq!(reach_of("fileChange", &moved), Some(Reach::Files(vec!["/s/a".into(), "/s/b".into()])));
    }

    #[test]
    fn deleting_a_folder_covers_what_was_in_it_and_nothing_beside_it() {
        let tool = Tool { started: SystemTime::now(), anything: false, paths: BTreeSet::from(["src/über".to_string()]) };
        assert!(tool.names("src/über/a.astro") && tool.names("src/über") && tool.names("SRC/über/a"));
        assert!(!tool.names("src/überall.astro") && !tool.names("src/ü"));
    }

    #[test]
    fn a_turn_whose_first_snapshot_is_gone_has_no_undo() {
        for forgotten in [true, false] {
            let (base, root, repo) = site("turn-lost");
            let turn = Turn::start(repo.clone(), "Agent").unwrap();
            turn.touch(Touch::start("1", files("src/index.astro")));
            fs::write(root.join("src/index.astro"), "agent\n").unwrap();
            turn.touch(Touch::done("1"));
            if forgotten {
                super::super::snapshots::forget(&base, &root).unwrap();
            } else {
                fs::write(base.join("snapshots").join(fs::read_dir(base.join("snapshots")).unwrap().next().unwrap().unwrap().file_name()).join("HEAD"), "").unwrap();
            }
            repo.ensure();
            assert!(turn.finish("Agent").unwrap_err().contains("no longer in the site's undo history"));
            assert_eq!(read(&root, "src/index.astro").unwrap(), "agent\n");
            // The next turn can be undone again, back to what is there now.
            let turn = Turn::start(repo.clone(), "Agent").unwrap();
            turn.touch(Touch::start("1", files("src/index.astro")));
            fs::write(root.join("src/index.astro"), "agent again\n").unwrap();
            turn.touch(Touch::done("1"));
            let out = turn.finish("Agent").unwrap();
            repo.revert_turn(&out.prev, Some(&out.commit), false, &out.kept).unwrap();
            assert_eq!(read(&root, "src/index.astro").unwrap(), "agent\n");
            let _ = fs::remove_dir_all(&base);
        }
    }

    #[test]
    fn rewinding_a_chat_leaves_another_chats_turns() {
        let (base, root, repo) = site("turn-chats");
        let (a, b) = (repo.by(Some("a".into())), repo.by(Some("b".into())));
        let start = repo.head();
        let work = |repo: &Snapshots, f: &str, text: &str| {
            let turn = Turn::start(repo.clone(), "Agent").unwrap();
            turn.touch(Touch::start("1", files(f)));
            fs::write(root.join(f), text).unwrap();
            turn.touch(Touch::done("1"));
            turn
        };
        work(&a, "src/a.astro", "a\n").finish("Agent").unwrap();
        // Still at work, then done: another chat's either way.
        let other = work(&b, "src/b.astro", "b\n");
        assert!(a.revert_turn(&start, None, false, &[]).unwrap_err().2.contains("Another chat changed these files since then: src/b.astro."));
        other.finish("Agent").unwrap();
        assert!(a.revert_turn(&start, None, false, &[]).unwrap_err().2.contains("Another chat changed these files since then: src/b.astro."));
        assert_eq!((read(&root, "src/a.astro"), read(&root, "src/b.astro")), (Some("a\n".into()), Some("b\n".into())));

        // An unfinished file another chat writes over is still noted as the first one's.
        let before = repo.head();
        let unfinished = work(&b, "src/index.astro", "b\n");
        let file = root.join("src/index.astro");
        a.change(&["src/index.astro".into()], Owner::Agent, "before", "write", || Ok(fs::write(&file, "a\n").unwrap())).unwrap();
        assert!(a.revert_turn(&before, None, false, &[]).unwrap_err().2.contains("Another chat changed these files since then: src/index.astro."));
        drop(unfinished);
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn turn_relative_resolves_existing_and_non_existing_paths_portably() {
        let (base, root, repo) = site("turn-relative");
        let turn = Turn::start(repo, "Agent").unwrap();

        // Existing child file (relative, absolute, and file:// URI).
        assert_eq!(turn.relative("src/index.astro").as_deref(), Some("src/index.astro"));
        let abs = root.join("src/index.astro");
        assert_eq!(turn.relative(abs.to_str().unwrap()).as_deref(), Some("src/index.astro"));
        let uri = if cfg!(windows) {
            format!("file:///{}", abs.to_string_lossy().replace('\\', "/"))
        } else {
            format!("file://{}", abs.to_string_lossy())
        };
        assert_eq!(turn.relative(&uri).as_deref(), Some("src/index.astro"));

        // Non-existing nested child file whose parent directories do not exist yet.
        assert_eq!(turn.relative("src/new/nested/page.astro").as_deref(), Some("src/new/nested/page.astro"));
        let missing_abs = root.join("src/future/deep/part.astro");
        assert_eq!(turn.relative(missing_abs.to_str().unwrap()).as_deref(), Some("src/future/deep/part.astro"));

        // Workspace root itself and escaping paths return None.
        assert_eq!(turn.relative(""), None);
        assert_eq!(turn.relative("."), None);
        assert_eq!(turn.relative("../outside.astro"), None);

        #[cfg(windows)]
        {
            let s = root.to_string_lossy();
            let swapped_drive = if let Some(first) = s.chars().next() {
                let flipped = if first.is_ascii_lowercase() {
                    first.to_ascii_uppercase()
                } else {
                    first.to_ascii_lowercase()
                };
                format!("{flipped}{}", &s[first.len_utf8()..])
            } else {
                s.to_string()
            };
            assert_eq!(turn.relative(&format!(r"{swapped_drive}\src/new\Card.astro")).as_deref(), Some("src/new/Card.astro"));
            assert_eq!(turn.relative(&format!(r"\\?\{swapped_drive}\src\index.astro")).as_deref(), Some("src/index.astro"));
            assert_eq!(turn.relative(r"src\sub\draft.astro").as_deref(), Some("src/sub/draft.astro"));
        }

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn turn_claim_matches_sibling_turns_across_equivalent_root_spellings() {
        let (base, root, repo_a) = site("turn-claim-root");
        let alt_root = {
            #[cfg(windows)]
            {
                let s = root.to_string_lossy();
                let swapped = if let Some(first) = s.chars().next() {
                    let flipped = if first.is_ascii_lowercase() {
                        first.to_ascii_uppercase()
                    } else {
                        first.to_ascii_lowercase()
                    };
                    format!(r"\\?\{flipped}{}", &s[first.len_utf8()..])
                } else {
                    s.to_string()
                };
                PathBuf::from(swapped)
            }
            #[cfg(not(windows))]
            {
                root.clone()
            }
        };
        let repo_b = Snapshots::at(&base, &alt_root, repo_a.turns.clone());
        let a = Turn::start(repo_a.by(Some("chat-a".into())), "A").unwrap();
        let b = Turn::start(repo_b.by(Some("chat-b".into())), "B").unwrap();

        a.touch(Touch::start("1", files("src/index.astro")));
        fs::write(root.join("src/index.astro"), "from a\n").unwrap();
        a.touch(Touch::done("1"));

        // B overwrites what A claimed; Turn::claim must recognize A as the same workspace root.
        b.touch(Touch::start("2", files("src/index.astro")));
        fs::write(root.join("src/index.astro"), "from b\n").unwrap();
        b.touch(Touch::done("2"));

        {
            let running = repo_a.turns.lock();
            let a_state = running.iter().find(|t| t.id == a.0.id).unwrap();
            assert!(!a_state.agent.contains_key("src/index.astro"), "Turn::claim must remove overwritten file from sibling turn");
            assert!(a_state.others.contains("src/index.astro"), "Turn::claim must mark overwritten file as others' on sibling turn");
        }

        let out_a = a.finish("A").unwrap();
        let out_b = b.finish("B").unwrap();
        assert!(out_a.files.is_empty());
        assert_eq!(out_a.kept, ["src/index.astro"]);
        assert_eq!(out_b.files, ["src/index.astro"]);

        let _ = fs::remove_dir_all(&base);
    }
}
