/**
 * Skills people add themselves (Settings › AI models › Skills), in the open Agent Skills format: a
 * SKILL.md with YAML frontmatter (`name`, `description`), then markdown. They are kept in this
 * browser (localStorage), shared by every site, like the AI keys: Core has no store for them.
 *
 * Only the markdown is kept. Nothing a skill refers to (scripts, other files, links) is fetched or
 * run, here or anywhere: its text reaches the model only as a load_skill result, which is data.
 * What reaches the always-present skills index is a cleaned, capped name and a shortened
 * description (ai/skills/index.ts), never the text itself.
 *
 * Everything read back from storage is cleaned and capped again, so an edited localStorage cannot
 * slip anything longer or stranger into the prompt than an import could.
 */

import { isDesktop } from "../desktop/desktop";
import { cloudUpdatePrefs, isCloudMode } from "./cloud";

/** Custom skills turned on at once: each adds one line to the always-present index. */
export const CUSTOM_ENABLED_LIMIT = 20;
/** Custom skills kept in this browser, on or off. */
export const CUSTOM_SAVED_LIMIT = 40;
/** Characters of a custom skill's text that load_skill returns; the rest is left out, with a note. */
export const CUSTOM_BODY_LIMIT = 20_000;
/** Characters of a custom skill's name. */
export const CUSTOM_NAME_LIMIT = 48;
/** Characters of the slug in its id (`custom-<slug>`). */
export const CUSTOM_SLUG_LIMIT = 32;
/** Characters of a description as it is kept (the index shows at most CUSTOM_INDEX_DESCRIPTION). */
export const CUSTOM_DESCRIPTION_LIMIT = 1000;
/** Characters of a description in the index line. */
export const CUSTOM_INDEX_DESCRIPTION = 120;
/** The largest file or text read at all (before the body is capped). */
export const CUSTOM_INPUT_LIMIT = 1_000_000;
export const CUSTOM_ID_PREFIX = "custom-";

export const TRUNCATED_NOTE = "\n\n[Truncated: this skill's text was longer than 20,000 characters, so the rest was left out.]";

const STORAGE_KEY = "studio:custom-skills";

export type CustomSkillOrigin = "library" | "github" | "upload" | "paste";

export interface CustomSkillSource {
  kind: CustomSkillOrigin;
  /** The page it came from (github.com), for people to open. */
  url?: string;
  /** The raw SKILL.md it is fetched from again on Update (raw.githubusercontent.com). */
  raw?: string;
  /** The file it was uploaded from. */
  filename?: string;
}

export interface CustomSkill {
  /** `custom-<slug>`: what load_skill is called with. */
  id: string;
  name: string;
  description: string;
  /** The markdown load_skill returns (after the frontmatter), cleaned and capped. */
  body: string;
  /** Characters of the text as it was read, before it was capped. */
  size: number;
  truncated: boolean;
  source: CustomSkillSource;
  enabled: boolean;
  addedAt: string;
  updatedAt: string;
}

/** A skill read from markdown, before it is added. */
export interface ParsedSkill {
  name: string;
  description: string;
  body: string;
  size: number;
  truncated: boolean;
  /** Other files its markdown links to (they are not added). */
  references: number;
}

/** Why a skill could not be read or added, said plainly. */
export class SkillImportError extends Error {}

// Cleaning ------------------------------------------------------------------------------------------

/** Control characters (not tab or newline), and invisible or direction-changing ones. */
const HIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f​-‏‪-‮⁠-⁤⁦-⁩﻿]/g;

/** Text with Unix line ends, without a byte-order mark or hidden characters. */
function plain(text: string): string {
  return text.replace(/^﻿/, "").replace(/\r\n?/g, "\n").replace(HIDDEN, "");
}

/** At most `limit` characters, cut at a word and marked "…". */
function shorten(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const cut = text.slice(0, limit - 1).replace(/\s+\S*$/, "").replace(/[\s,;:.—-]+$/, "");
  return `${cut || text.slice(0, limit - 1)}…`;
}

/**
 * A name as the index shows it: one line of letters, digits and simple punctuation, within
 * CUSTOM_NAME_LIMIT characters, without a final full stop (the index line adds one).
 */
export function cleanName(raw: unknown): string {
  const t = typeof raw === "string" ? plain(raw).replace(/[^\p{L}\p{N} .,'&()+_-]+/gu, " ").replace(/\s+/g, " ").trim() : "";
  return shorten(t, CUSTOM_NAME_LIMIT).replace(/[.\s]+$/, "");
}

/** A description: one line of words and ordinary punctuation, nothing that reads as markup. */
export function cleanDescription(raw: unknown, limit = CUSTOM_DESCRIPTION_LIMIT): string {
  const t = typeof raw === "string" ? plain(raw).replace(/<[^>]*>/g, " ").replace(/[^\p{L}\p{N}\p{Zs} .,;:'"’!?()&+%/_-]+/gu, " ").replace(/\s+/g, " ").trim() : "";
  return shorten(t, limit);
}

/** The text load_skill returns: no hidden characters, within CUSTOM_BODY_LIMIT, with a note when cut. */
export function cleanBody(raw: string): { body: string; truncated: boolean } {
  const t = plain(raw).replace(/\n{4,}/g, "\n\n\n").trim();
  if (t.length <= CUSTOM_BODY_LIMIT) return { body: t, truncated: false };
  const room = CUSTOM_BODY_LIMIT - TRUNCATED_NOTE.length;
  const head = t.slice(0, room);
  const at = Math.max(head.lastIndexOf("\n"), head.lastIndexOf(" "));
  return { body: `${(at > room * 0.8 ? head.slice(0, at) : head).trimEnd()}${TRUNCATED_NOTE}`, truncated: true };
}

/** "Frontend design!" → "frontend-design": the part of the id after `custom-`. */
export function customSlug(name: string): string {
  const s = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, CUSTOM_SLUG_LIMIT)
    .replace(/-+$/, "");
  return s || "skill";
}

/** Only https addresses on GitHub are kept as a source. */
function cleanUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && /^(github\.com|raw\.githubusercontent\.com)$/.test(u.hostname) ? u.href : undefined;
  } catch {
    return undefined;
  }
}

// Reading markdown ------------------------------------------------------------------------------------

/** The frontmatter's top-level scalars (enough of YAML for `name` and `description`), and the rest. */
export function readFrontmatter(text: string): { fields: Record<string, string>; rest: string } | null {
  const m = /^---[ \t]*\n(?:([\s\S]*?)\n)?(?:---|\.\.\.)[ \t]*(?:\n|$)/.exec(text);
  if (!m) return null;
  const lines = (m[1] ?? "").split("\n");
  const fields: Record<string, string> = {};
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z_][\w-]*)[ \t]*:(?:[ \t]+(.*)|[ \t]*)$/.exec(lines[i]!);
    if (!kv) continue;
    const key = kv[1]!.toLowerCase();
    let value = (kv[2] ?? "").trim();
    // The lines that belong to this key: indented ones (and blank lines between them).
    const more: string[] = [];
    while (i + 1 < lines.length && (/^[ \t]+\S/.test(lines[i + 1]!) || (lines[i + 1]!.trim() === "" && /^[ \t]+\S/.test(lines.slice(i + 2).find((l) => l.trim()) ?? "")))) more.push(lines[++i]!);
    const block = /^([|>])([+-]?)\d*[+-]?$/.exec(value);
    if (block) {
      const indent = Math.min(...more.filter((l) => l.trim()).map((l) => /^[ \t]*/.exec(l)![0].length));
      const body = more.map((l) => l.slice(Number.isFinite(indent) ? indent : 0));
      // Folded (>): a single line break is a space, a blank line a line break.
      value = block[1] === "|" ? body.join("\n") : body.join("\n").replace(/\n(\n*)/g, (_, more: string) => more || " ");
    } else if (value.startsWith('"')) {
      const all = [value, ...more.map((l) => l.trim())].join(" ");
      try {
        value = JSON.parse(/^"(?:[^"\\]|\\.)*"/.exec(all)?.[0] ?? `"${all.slice(1)}"`) as string;
      } catch {
        value = all.replace(/^"|"$/g, "");
      }
    } else if (value.startsWith("'")) {
      const all = [value, ...more.map((l) => l.trim())].join(" ");
      value = (/^'((?:[^']|'')*)'/.exec(all)?.[1] ?? all.slice(1)).replace(/''/g, "'");
    } else {
      value = [value, ...more.map((l) => l.trim())].filter(Boolean).join(" ").replace(/\s+#.*$/, "");
    }
    if (!(key in fields)) fields[key] = value.trim();
  }
  return { fields, rest: text.slice(m[0].length) };
}

/** Markdown inline marks taken off: [text](url) → text, `code` → code, **b** → b. */
function unmark(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/(\*\*|__|\*|_|~~)(\S(?:.*?\S)?)\1/g, "$2")
    .replace(/\s+/g, " ")
    .trim();
}

/** The first H1 of markdown ("# Title", or a title underlined with "="). */
function firstHeading(md: string): string {
  const atx = /^#[ \t]+(.+?)[ \t#]*$/m.exec(md);
  const setext = /^(\S[^\n]*)\n=+[ \t]*$/m.exec(md);
  const pick = atx && setext ? (atx.index < setext.index ? atx[1] : setext[1]) : (atx?.[1] ?? setext?.[1]);
  return pick ? unmark(pick) : "";
}

/** The first paragraph of prose: not a heading, code, list, table, quote marker, rule or comment. */
function firstParagraph(md: string): string {
  const text = md.replace(/^(```|~~~)[\s\S]*?^\1[^\n]*$/gm, "").replace(/<!--[\s\S]*?-->/g, "");
  for (const block of text.split(/\n[ \t]*\n/)) {
    const lines = block.split("\n").filter((l) => l.trim());
    if (!lines.length) continue;
    const first = lines[0]!.trim();
    if (/^(#{1,6}\s|[-*_]{3,}\s*$|\||=+\s*$|!\[|[-*+]\s|\d+[.)]\s|<)/.test(first) || (lines[1] && /^[=-]+\s*$/.test(lines[1].trim()))) continue;
    const prose = lines.map((l) => l.trim().replace(/^>\s?/, "")).join(" ");
    const out = unmark(prose);
    if (out) return out;
  }
  return "";
}

/** A file name as a skill's name: its folder for SKILL.md or README.md, else the name without ".md". */
function nameFromHint(hint: string | undefined): string {
  if (!hint) return "";
  const parts = hint.split(/[\\/]/).filter(Boolean);
  const file = parts.at(-1) ?? "";
  const base = file.replace(/\.(md|markdown|txt)$/i, "");
  if (/^(skill|readme|index)$/i.test(base)) return parts.at(-2) ?? "";
  return base;
}

/**
 * Reads a skill from markdown. With frontmatter, its `name` and `description`; without (or where
 * either is missing), the name from the first H1 or else the file name (`hint`, its folder for a
 * SKILL.md), and the description from the first paragraph. A byte-order mark and Windows line
 * ends are fine. Throws SkillImportError when the text is not a usable skill.
 */
export function parseSkillText(raw: string, hint?: string): ParsedSkill {
  if (raw.length > CUSTOM_INPUT_LIMIT) throw new SkillImportError("That file is too large to be a skill (over 1 MB).");
  if (raw.includes("\u0000")) throw new SkillImportError("That is not a text file. A skill is markdown: a SKILL.md or another .md file.");
  const text = plain(raw);
  if (/^\s*<(!doctype html|html[\s>])/i.test(text)) throw new SkillImportError("That address sent a web page, not markdown. Link to the SKILL.md itself, or to its folder.");
  const fm = readFrontmatter(text);
  const rest = fm ? fm.rest : text;
  const name = cleanName(fm?.fields.name || fm?.fields.title || firstHeading(rest) || nameFromHint(hint)) || "Untitled skill";
  const description = cleanDescription(fm?.fields.description || firstParagraph(rest));
  const { body, truncated } = cleanBody(rest);
  if (!body) throw new SkillImportError("This skill has no text after its name and description, so there is nothing for the assistant to read.");
  const references = new Set([...body.matchAll(/\]\(\s*<?(?!https?:|mailto:|#)([^)\s>]+)>?/g)].map((m) => m[1]!)).size;
  return { name, description, body, size: raw.length, truncated, references };
}

// Storage -------------------------------------------------------------------------------------------

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** A stored record, cleaned and capped again; null when it is not one. */
function revive(x: unknown): CustomSkill | null {
  if (!x || typeof x !== "object") return null;
  const r = x as Record<string, unknown>;
  const name = cleanName(r.name);
  const body = typeof r.body === "string" ? cleanBody(r.body) : null;
  if (!name || !body?.body) return null;
  const slug = typeof r.id === "string" && r.id.startsWith(CUSTOM_ID_PREFIX) ? customSlug(r.id.slice(CUSTOM_ID_PREFIX.length)) : customSlug(name);
  const src = (r.source && typeof r.source === "object" ? r.source : {}) as Record<string, unknown>;
  const kind: CustomSkillOrigin = ["library", "github", "upload", "paste"].includes(src.kind as string) ? (src.kind as CustomSkillOrigin) : "paste";
  const url = cleanUrl(src.url);
  const rawUrl = cleanUrl(src.raw);
  const filename = typeof src.filename === "string" ? cleanName(src.filename) : "";
  return {
    id: `${CUSTOM_ID_PREFIX}${slug}`,
    name,
    description: cleanDescription(r.description),
    body: body.body,
    size: typeof r.size === "number" && Number.isFinite(r.size) ? Math.max(0, Math.round(r.size)) : body.body.length,
    truncated: r.truncated === true || body.truncated,
    source: { kind, ...(url ? { url } : {}), ...(rawUrl ? { raw: rawUrl } : {}), ...(filename ? { filename } : {}) },
    enabled: r.enabled === true,
    addedAt: typeof r.addedAt === "string" ? r.addedAt : "",
    updatedAt: typeof r.updatedAt === "string" ? r.updatedAt : "",
  };
}

let cache: readonly CustomSkill[] | null = null;
const listeners = new Set<() => void>();

/** The skills added in this browser, oldest first (on or off). */
export function readCustomSkills(): readonly CustomSkill[] {
  if (cache) return cache;
  let list: CustomSkill[] = [];
  try {
    const raw = storage()?.getItem(STORAGE_KEY);
    const parsed = raw ? (JSON.parse(raw) as { skills?: unknown }) : null;
    const seen = new Set<string>();
    let on = 0;
    for (const x of Array.isArray(parsed?.skills) ? parsed.skills : []) {
      const k = revive(x);
      if (!k || seen.has(k.id) || seen.size >= CUSTOM_SAVED_LIMIT) continue;
      seen.add(k.id);
      // Never more than the limit on, whatever storage says.
      if (k.enabled && ++on > CUSTOM_ENABLED_LIMIT) k.enabled = false;
      list.push(k);
    }
  } catch {
    list = [];
  }
  cache = list;
  return cache;
}

/** The custom skills that are on: the ones the index lists and load_skill returns. */
export function enabledCustomSkills(): readonly CustomSkill[] {
  return readCustomSkills().filter((k) => k.enabled);
}

function write(list: readonly CustomSkill[]) {
  const s = storage();
  if (!s) throw new SkillImportError("This browser does not let Studio save anything (private mode?), so skills cannot be added here.");
  try {
    s.setItem(STORAGE_KEY, JSON.stringify({ v: 1, skills: list }));
  } catch {
    throw new SkillImportError("This browser's storage for Studio is full. Remove a skill or two and try again.");
  }
  cache = null;
  for (const l of listeners) l();
  if (isCloudMode() && !isDesktop()) {
    void cloudUpdatePrefs({ customSkills: list }).catch(() => undefined);
  }
}

/** Replaces the local custom skills list with the synced OvertCMS Cloud skills (re-sanitized via revive). */
export function hydrateCloudCustomSkills(raw: unknown) {
  if (!Array.isArray(raw)) return;
  const seen = new Set<string>();
  const list: CustomSkill[] = [];
  let on = 0;
  for (const item of raw) {
    const k = revive(item);
    if (!k || seen.has(k.id) || seen.size >= CUSTOM_SAVED_LIMIT) continue;
    seen.add(k.id);
    if (k.enabled && ++on > CUSTOM_ENABLED_LIMIT) k.enabled = false;
    list.push(k);
  }
  const s = storage();
  try {
    s?.setItem(STORAGE_KEY, JSON.stringify({ v: 1, skills: list }));
  } catch {
    // Keep in-memory cache even if localStorage is full.
  }
  cache = list;
  for (const l of listeners) l();
}

/** Told when the list changes, here or in another tab. */
export function subscribeCustomSkills(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => {
    if (e.key !== STORAGE_KEY && e.key !== null) return;
    cache = null;
    for (const l of listeners) l();
  });
}

const now = () => new Date().toISOString();

/** The custom skill that came from this address, if one did. */
export function customSkillFrom(url: string | undefined): CustomSkill | undefined {
  const u = cleanUrl(url);
  return u ? readCustomSkills().find((k) => k.source.url === u || k.source.raw === u) : undefined;
}

/** Adds a skill: on when fewer than CUSTOM_ENABLED_LIMIT are; a slug already taken gets a number. */
export function addCustomSkill(p: ParsedSkill, source: CustomSkillSource): CustomSkill {
  const list = [...readCustomSkills()];
  if (list.length >= CUSTOM_SAVED_LIMIT) throw new SkillImportError(`This browser keeps at most ${CUSTOM_SAVED_LIMIT} skills. Remove one first.`);
  const same = customSkillFrom(source.raw ?? source.url);
  if (same) throw new SkillImportError(`“${same.name}” is already added from that address. Use Update to fetch it again.`);
  const base = customSlug(p.name);
  let slug = base;
  for (let n = 2; list.some((k) => k.id === `${CUSTOM_ID_PREFIX}${slug}`); n++) slug = `${base.slice(0, CUSTOM_SLUG_LIMIT - String(n).length - 1)}-${n}`;
  const skill = revive({ ...p, id: `${CUSTOM_ID_PREFIX}${slug}`, source, enabled: list.filter((k) => k.enabled).length < CUSTOM_ENABLED_LIMIT, addedAt: now(), updatedAt: now() });
  if (!skill) throw new SkillImportError("This skill has no name or text.");
  write([...list, skill]);
  return skill;
}

/** Replaces a skill's text (Update): its id, source and on/off stay. */
export function replaceCustomSkill(id: string, p: ParsedSkill): CustomSkill {
  const list = [...readCustomSkills()];
  const i = list.findIndex((k) => k.id === id);
  if (i < 0) throw new SkillImportError("That skill is no longer here.");
  const cur = list[i]!;
  const next = revive({ ...cur, name: p.name, description: p.description, body: p.body, size: p.size, truncated: p.truncated, updatedAt: now() });
  if (!next) throw new SkillImportError("The new text has no name or body.");
  list[i] = { ...next, id: cur.id };
  write(list);
  return list[i]!;
}

/** Turns a skill on or off; never more than CUSTOM_ENABLED_LIMIT on. */
export function setCustomSkillEnabled(id: string, enabled: boolean) {
  const list = [...readCustomSkills()];
  const i = list.findIndex((k) => k.id === id);
  if (i < 0) return;
  if (enabled && !list[i]!.enabled && list.filter((k) => k.enabled).length >= CUSTOM_ENABLED_LIMIT) throw new SkillImportError(`At most ${CUSTOM_ENABLED_LIMIT} of your skills can be on at once. Turn one off first.`);
  list[i] = { ...list[i]!, enabled };
  write(list);
}

export function removeCustomSkill(id: string) {
  write(readCustomSkills().filter((k) => k.id !== id));
}

/** Forgets the cached list (tests, after changing storage behind its back). */
export function forgetCustomSkillsCache() {
  cache = null;
}
