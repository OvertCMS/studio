/**
 * Settings › AI models › Skills: what the assistant can read before it works.
 *
 * - Studio's own playbooks, then the open site's template skill when its canvas manifest carries
 *   one (the store keeps the last manifest per site). Read only.
 * - Your skills: ones added in this browser, in the open Agent Skills format (a SKILL.md with
 *   `name` and `description` frontmatter, then markdown), from the public skills library, a GitHub
 *   link, a .md file or pasted text. Each is previewed before it is added, and can be viewed,
 *   turned on or off, updated from its source and removed. They are kept in this browser
 *   (lib/customSkills.ts), shared by every site; Core has no store for them.
 *
 * Each row: the title, the line the index shows, where it comes from and how long its full text
 * is. The text itself reaches the model only through load_skill.
 *
 * Loaded on its own (Settings imports it lazily), so the skills' text never weighs on Studio's first
 * load.
 */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import {
  CUSTOM_BODY_LIMIT,
  CUSTOM_ENABLED_LIMIT,
  addCustomSkill,
  customSkillFrom,
  parseSkillText,
  readCustomSkills,
  removeCustomSkill,
  replaceCustomSkill,
  setCustomSkillEnabled,
  subscribeCustomSkills,
  type CustomSkill,
  type CustomSkillSource,
  type ParsedSkill,
} from "../../lib/customSkills";
import { isDesktop } from "../../desktop/desktop";
import { useStore } from "../../lib/store";
import { CodeViewer } from "../../ui/CodeViewer";
import { Badge, Button, Empty, HelpTip, MenuButton, Modal, Switch, TextInput, cx } from "../../ui/controls";
import { Icon } from "../../ui/Icon";
import { Confirm, Row } from "../../pages/settings/kit";
import { GithubLimitError, LIBRARY, LIBRARY_URL, browseLibrary, filterSkillCandidates, refetchSkill, skillsAt, type Candidate } from "../skills/github";
import { listSkills } from "../skills/tool";
import "../../styles/skills.css";

/** "3.2k characters": the length of a skill's full text. */
export const skillSize = (chars: number) => (chars < 1000 ? `${chars} characters` : `${(chars / 1000).toFixed(1)}k characters`);

export default function SkillsSettings() {
  const s = useStore();
  const skills = listSkills(s.manifest).filter((k) => k.source !== "custom");
  const fromTemplate = skills.some((k) => k.source === "template");
  return (
    <>
      <section className="set-section skills-section" data-set-section="skills" data-skills={skills.length}>
        <header className="set-head">
          <h3>Skills</h3>
          <span className="set-meta num">{skills.length}</span>
          <HelpTip label="About skills">
            Playbooks the assistant reads before design, copy, search or publishing work. They guide how it works; they never change what needs your approval.
          </HelpTip>
        </header>
        <p className="set-row-desc skills-intro">
          {fromTemplate ? "Studio's own, then the one this site's template adds about its design." : "Studio's own. A site's template can add one about its design; this site's has none."}
        </p>
        {skills.map((k) => (
          <Row key={k.id} id={`skill-${k.id}`} label={k.title} desc={k.summary}>
            <span className="skill-meta" data-skill-source={k.source}>
              <Badge tone={k.source === "template" ? "info" : "neutral"}>{k.source === "template" ? "Template" : "Studio"}</Badge>
              <span className="set-meta num">{skillSize(k.chars)}</span>
            </span>
          </Row>
        ))}
      </section>
      <CustomSkills />
    </>
  );
}

// Your skills ---------------------------------------------------------------------------------------

type Mode = "library" | "link" | "upload" | "paste";

const ORIGIN: Record<CustomSkillSource["kind"], string> = { library: "Library", github: "GitHub", upload: "File", paste: "Pasted" };

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

function CustomSkills() {
  const s = useStore();
  const list = useSyncExternalStore(subscribeCustomSkills, readCustomSkills, readCustomSkills);
  const [adding, setAdding] = useState<Mode | null>(null);
  const [viewing, setViewing] = useState<CustomSkill | null>(null);
  const [removing, setRemoving] = useState<CustomSkill | null>(null);
  const [updating, setUpdating] = useState<string | null>(null);
  const on = list.filter((k) => k.enabled).length;

  const toggle = (k: CustomSkill, enabled: boolean) => {
    try {
      setCustomSkillEnabled(k.id, enabled);
    } catch (err) {
      s.toast(message(err), "error");
    }
  };
  const update = async (k: CustomSkill) => {
    if (!k.source.raw) return;
    setUpdating(k.id);
    try {
      const next = await refetchSkill(k.source.raw);
      if (next.body === k.body && next.name === k.name && next.description === k.description) s.toast(`“${k.name}” is up to date.`);
      else {
        replaceCustomSkill(k.id, next);
        s.toast(`Updated “${next.name}” from its source.`, "success");
      }
    } catch (err) {
      s.toast(message(err), "error");
    } finally {
      setUpdating(null);
    }
  };

  const addMenu = (
    <MenuButton
      title="Add skill"
      label="Add skill"
      icon="plus"
      kind="outline"
      placement="bottom-end"
      items={[
        { label: "Browse library", icon: "search", onSelect: () => setAdding("library") },
        { label: "From a GitHub link", icon: "link", onSelect: () => setAdding("link") },
        { label: "Upload a .md file", icon: "upload", onSelect: () => setAdding("upload") },
        { label: "Paste text", icon: "text", onSelect: () => setAdding("paste") },
      ]}
    />
  );

  return (
    <section className="set-section" data-set-section="custom-skills" data-custom-skills={list.length}>
      <header className="set-head">
        <h3>Your skills</h3>
        <span className="set-meta">Saved {isDesktop() ? "on this computer" : "in this browser"}</span>
        <HelpTip label="About your skills">
          Skills in the open Agent Skills format: a SKILL.md with a name and a description, then markdown. On desktop they stay on this device; in OvertCMS Cloud web they sync with your account across sessions. The assistant reads one only when a task matches it; only its text is added, never the scripts or files it mentions. They never change the assistant's rules or what needs your approval.
        </HelpTip>
        <div className="set-actions" data-skill-add="">
          {addMenu}
        </div>
      </header>
      {list.length ? (
        <>
          <p className="set-row-desc uskill-intro">
            <span className="num">
              {on} of {CUSTOM_ENABLED_LIMIT}
            </span>{" "}
            on. Each one that is on adds a line to what the assistant always reads.
          </p>
          {list.map((k) => (
            <div key={k.id} data-set-section={`skill-${k.id}`} data-custom-skill={k.id}>
              <Row
                id={`skill-${k.id}`}
                label={
                  <span className="uskill-name">
                    {k.name}
                    <span className="uskill-id mono">{k.id}</span>
                  </span>
                }
                desc={
                  <span className="uskill-desc" data-tip={k.description || undefined} data-tip-overflow="">
                    {k.description || "No description"}
                  </span>
                }
              >
                <span className="uskill-controls">
                  <Badge tone="info">{ORIGIN[k.source.kind]}</Badge>
                  <span className="set-meta num">{skillSize(k.size)}</span>
                  <Switch checked={k.enabled} onChange={(v) => toggle(k, v)} label={`Use ${k.name}`} />
                  <MenuButton
                    title={`More for ${k.name}`}
                    items={[
                      { label: "View", icon: "eye", onSelect: () => setViewing(k) },
                      { label: updating === k.id ? "Updating…" : "Update from source", icon: "refresh", disabled: !k.source.raw || updating === k.id, onSelect: () => void update(k) },
                      ...(k.source.url ? [{ label: "Open source", icon: "external", onSelect: () => window.open(k.source.url, "_blank", "noopener,noreferrer") }] : []),
                      "-",
                      { label: "Remove", icon: "trash", danger: true, onSelect: () => setRemoving(k) },
                    ]}
                  />
                </span>
              </Row>
            </div>
          ))}
        </>
      ) : (
        <div className="uskill-empty">
          <Empty icon="sparkle" title="No skills of your own yet">
            Add one from the skills library, a GitHub link, a .md file or pasted text.
          </Empty>
        </div>
      )}
      {adding && <AddSkill mode={adding} onClose={() => setAdding(null)} />}
      {viewing && <ViewSkill skill={viewing} onClose={() => setViewing(null)} />}
      {removing && (
        <Confirm
          title={`Remove “${removing.name}”?`}
          action="Remove"
          onClose={() => setRemoving(null)}
          onConfirm={() => {
            removeCustomSkill(removing.id);
            s.toast(`Removed “${removing.name}”.`);
            setRemoving(null);
          }}
        >
          It is removed from this {isDesktop() ? "computer" : "browser"}, and the assistant can no longer read it.
        </Confirm>
      )}
    </section>
  );
}

// Viewing -------------------------------------------------------------------------------------------

function sourceText(src: CustomSkillSource): string {
  return src.url ?? (src.filename ? `File ${src.filename}` : "Pasted text");
}

function ViewSkill({ skill, onClose }: { skill: CustomSkill; onClose: () => void }) {
  return (
    <Modal title={skill.name} onClose={onClose} width={720}>
      <div className="uskill-view" data-skill-view={skill.id}>
        <Facts name={skill.name} description={skill.description} source={skill.source} size={skill.size} truncated={skill.truncated} />
        <CodeViewer text={skill.body} label="SKILL.md" wrap maxHeight={420} />
      </div>
    </Modal>
  );
}

function Facts({ name, description, source, size, truncated, references = 0 }: { name: string; description: string; source: CustomSkillSource; size: number; truncated: boolean; references?: number }) {
  return (
    <dl className="uskill-facts">
      <dt>Name</dt>
      <dd data-skill-fact="name">{name}</dd>
      <dt>Description</dt>
      <dd data-skill-fact="description">{description || <span className="muted">None</span>}</dd>
      <dt>Source</dt>
      <dd data-skill-fact="source">
        {source.url ? (
          <a href={source.url} target="_blank" rel="noreferrer noopener" className="uskill-link">
            {source.url}
          </a>
        ) : (
          sourceText(source)
        )}
      </dd>
      <dt>Size</dt>
      <dd data-skill-fact="size">
        <span className="num">{skillSize(size)}</span>
        {truncated && <span className="uskill-note"> · cut to {CUSTOM_BODY_LIMIT.toLocaleString("en")} characters, with a note saying so</span>}
        {references > 0 && (
          <span className="uskill-note">
            {" "}
            · mentions {references} other {references === 1 ? "file" : "files"}, which {references === 1 ? "is" : "are"} not added
          </span>
        )}
      </dd>
    </dl>
  );
}

// Adding --------------------------------------------------------------------------------------------

interface Picked {
  parsed: ParsedSkill;
  source: CustomSkillSource;
}

const TITLES: Record<Mode, string> = { library: "Skills library", link: "Add from GitHub", upload: "Upload a skill", paste: "Paste a skill" };

function AddSkill({ mode, onClose }: { mode: Mode; onClose: () => void }) {
  const s = useStore();
  const [found, setFound] = useState<Candidate[] | null>(null);
  const [picked, setPicked] = useState<Picked | null>(null);
  const [error, setError] = useState<{ text: string; quiet: boolean } | null>(null);
  const [loading, setLoading] = useState(false);
  const [link, setLink] = useState<string | undefined>();
  const [query, setQuery] = useState("");
  const [paste, setPaste] = useState("");
  const [over, setOver] = useState(false);
  const [reloadSeq, setReloadSeq] = useState(0);
  const file = useRef<HTMLInputElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const alive = useRef(true);
  // Re-render when the list changes, so "Added" shows on what was just added.
  useSyncExternalStore(subscribeCustomSkills, readCustomSkills, readCustomSkills);

  const fail = (err: unknown) => setError({ text: message(err), quiet: err instanceof GithubLimitError });

  useEffect(() => {
    alive.current = true;
    setQuery("");
    if (mode === "library") {
      setError(null);
      setLoading(true);
      browseLibrary().then(
        (list) => alive.current && setFound(list),
        (err: unknown) => alive.current && fail(err),
      ).finally(() => alive.current && setLoading(false));
    }
    return () => {
      alive.current = false;
    };
  }, [mode, reloadSeq]);

  const filtered = useMemo(() => (found ? filterSkillCandidates(found, query) : []), [found, query]);

  const find = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!link?.trim()) return;
    setError(null);
    setFound(null);
    setQuery("");
    setLoading(true);
    try {
      const list = await skillsAt(link);
      if (!alive.current) return;
      if (list.length === 1) setPicked({ parsed: list[0]!.parsed, source: list[0]!.source });
      else setFound(list);
    } catch (err) {
      if (alive.current) fail(err);
    } finally {
      if (alive.current) setLoading(false);
    }
  };

  const readFile = async (f: File | undefined) => {
    if (!f) return;
    setError(null);
    if (!/\.(md|markdown)$/i.test(f.name)) return setError({ text: "Choose a markdown file (.md), such as a SKILL.md.", quiet: false });
    if (f.size > 1_000_000) return setError({ text: "That file is too large to be a skill (over 1 MB).", quiet: false });
    try {
      const text = await f.text();
      setPicked({ parsed: parseSkillText(text, f.name), source: { kind: "upload", filename: f.name } });
    } catch (err) {
      fail(err);
    }
  };

  const previewPaste = () => {
    setError(null);
    try {
      setPicked({ parsed: parseSkillText(paste), source: { kind: "paste" } });
    } catch (err) {
      fail(err);
    }
  };

  const add = () => {
    if (!picked) return;
    try {
      const k = addCustomSkill(picked.parsed, picked.source);
      s.toast(k.enabled ? `Added “${k.name}”. The assistant reads it when a task matches.` : `Added “${k.name}”, turned off: ${CUSTOM_ENABLED_LIMIT} of your skills are on already.`, "success");
      onClose();
    } catch (err) {
      fail(err);
    }
  };

  const back = found && picked ? () => setPicked(null) : null;
  const errorLine = error && (
    <div className={error.quiet ? "uskill-quiet" : "uskill-no-match"} role={error.quiet ? "status" : "alert"} data-skill-error={error.quiet ? "limit" : "error"}>
      <span className={error.quiet ? undefined : "field-error"}>{error.text}</span>
      {mode === "library" && !error.quiet && (
        <Button size="sm" kind="outline" onClick={() => setReloadSeq((n) => n + 1)} data-skill-retry="">
          Retry
        </Button>
      )}
    </div>
  );

  return (
    <Modal
      title={picked ? `Add “${picked.parsed.name}”` : TITLES[mode]}
      onClose={onClose}
      width={picked ? 620 : 640}
      footer={
        picked ? (
          <>
            {back && (
              <Button kind="ghost" onClick={back} data-skill-back="">
                Back
              </Button>
            )}
            <Button kind="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button kind="primary" onClick={add} data-skill-confirm="">
              Add skill
            </Button>
          </>
        ) : mode === "paste" ? (
          <>
            <Button kind="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button kind="primary" onClick={previewPaste} disabled={!paste.trim()} data-skill-preview-paste="">
              Preview
            </Button>
          </>
        ) : undefined
      }
    >
      <div className="uskill-dialog" data-skill-mode={mode}>
        {picked ? (
          <div className="uskill-preview" data-skill-preview="">
            <Facts name={picked.parsed.name} description={picked.parsed.description} source={picked.source} size={picked.parsed.size} truncated={picked.parsed.truncated} references={picked.parsed.references} />
            <CodeViewer label="Skill instructions" text={picked.parsed.body} maxHeight={260} wrap />
            <p className="uskill-saved">
              <Icon name="lock" size={13} />
              Only this text is added; the assistant reads it when a task matches, and it never changes what needs your approval.
            </p>
            {errorLine}
          </div>
        ) : (
          <>
            {mode === "library" && (
              <p className="set-row-desc">
                The curated OvertCMS skills library at{" "}
                <a href={LIBRARY_URL} target="_blank" rel="noreferrer noopener" className="uskill-link">
                  github.com/{LIBRARY.owner}/{LIBRARY.repo}
                </a>
                , read live. Only each skill's SKILL.md is added.
              </p>
            )}
            {mode === "link" && (
              <form className="uskill-link-form" onSubmit={(e) => void find(e)}>
                <TextInput value={link} onChange={setLink} placeholder="https://github.com/owner/repo/tree/main/skills/name" autoFocus type="url" className="uskill-url" />
                <Button kind="outline" type="submit" disabled={!link?.trim() || loading} data-skill-find="">
                  Find
                </Button>
              </form>
            )}
            {mode === "link" && !found && !error && !loading && <p className="uskill-hint">A repository lists the skills it holds; a folder means its SKILL.md; a link to one .md file adds that file.</p>}
            {mode === "upload" && (
              <div
                className={cx("uskill-drop", over && "over")}
                onDragOver={(e) => {
                  if (!e.dataTransfer.types.includes("Files")) return;
                  e.preventDefault();
                  setOver(true);
                }}
                onDragLeave={() => setOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setOver(false);
                  void readFile(e.dataTransfer.files[0]);
                }}
                data-skill-drop=""
              >
                <Icon name="upload" size={18} />
                <p>Drop a .md file here</p>
                <Button kind="outline" size="sm" onClick={() => file.current?.click()}>
                  Choose a file
                </Button>
                <input
                  ref={file}
                  type="file"
                  accept=".md,.markdown,text/markdown"
                  hidden
                  onChange={(e) => {
                    void readFile(e.target.files?.[0]);
                    e.target.value = "";
                  }}
                  data-skill-file=""
                />
              </div>
            )}
            {mode === "paste" && (
              <textarea
                className="input uskill-paste mono"
                value={paste}
                onChange={(e) => setPaste(e.target.value)}
                placeholder={"---\nname: brand-voice\ndescription: Use when writing anything in our voice.\n---\n\n# Brand voice\n…"}
                rows={12}
                spellCheck={false}
                autoFocus
                aria-label="Skill text"
                data-skill-paste=""
              />
            )}
            {loading && (
              <div className="uskill-loading" role="status">
                <span className="spinner" /> {mode === "library" ? "Reading the library…" : "Reading GitHub…"}
              </div>
            )}
            {errorLine}
            {found && found.length === 0 && !loading && !error && (
              <p className="uskill-no-match" data-skill-empty="">
                No skills are published in{" "}
                <a href={LIBRARY_URL} target="_blank" rel="noreferrer noopener" className="uskill-link">
                  github.com/{LIBRARY.owner}/{LIBRARY.repo}
                </a>{" "}
                yet. You can contribute skills there, or add one from a GitHub link, file, or pasted text.
              </p>
            )}
            {found && found.length > 0 && (
              <>
                <div className="uskill-search">
                  <div className="uskill-search-wrap">
                    <Icon name="search" size={14} />
                    <input
                      ref={searchRef}
                      type="search"
                      className="uskill-search-input"
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      placeholder="Search skills by name or description…"
                      aria-label="Search skills"
                      autoFocus={mode === "library"}
                      data-skill-search=""
                    />
                    {query && (
                      <button
                        type="button"
                        className="uskill-search-clear"
                        onClick={() => {
                          setQuery("");
                          searchRef.current?.focus();
                        }}
                        aria-label="Clear search"
                      >
                        <Icon name="x" size={12} />
                      </button>
                    )}
                  </div>
                  <span className="uskill-search-count" aria-live="polite">
                    {query.trim() ? `${filtered.length} of ${found.length}` : `${found.length} ${found.length === 1 ? "skill" : "skills"}`}
                  </span>
                </div>
                {filtered.length === 0 ? (
                  <div className="uskill-no-match" data-skill-no-match="">
                    <span>No skills match “{query.trim()}”.</span>
                    <Button size="sm" kind="ghost" onClick={() => setQuery("")}>
                      Clear search
                    </Button>
                  </div>
                ) : (
                  <ul className="uskill-list" data-skill-candidates={filtered.length}>
                    {filtered.map((c) => {
                      const added = customSkillFrom(c.source.raw);
                      return (
                        <li key={c.path} className="uskill-item" data-skill-candidate={c.parsed.name}>
                          <div className="uskill-item-text">
                            <span className="uskill-item-name">{c.parsed.name}</span>
                            <span className="uskill-item-desc">{c.parsed.description || "No description"}</span>
                          </div>
                          {added ? (
                            <Badge tone="live">Added</Badge>
                          ) : (
                            <Button size="sm" kind="outline" aria-label={`Add ${c.parsed.name}`} onClick={() => setPicked({ parsed: c.parsed, source: c.source })} data-skill-pick={c.parsed.name}>
                              Add
                            </Button>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
