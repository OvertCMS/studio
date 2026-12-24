/**
 * Skills from GitHub, read in the browser without signing in: the curated OvertCMS skills library
 * (github.com/OvertCMS/skills) and any public repository, folder or markdown file.
 *
 * - The library's skill folders come from the contents API (api.github.com, one request); a
 *   repository's from its tree (one request). GitHub allows 60 such requests an hour per network
 *   without a token: past that, GithubLimitError says when to try again.
 * - Each SKILL.md is read from raw.githubusercontent.com, which those limits do not count.
 *
 * Only SKILL.md files (or the one .md file a link names) are read. Nothing a skill refers to is
 * fetched. No cookie, token or referrer is sent.
 */
import { parseSkillText, SkillImportError, type CustomSkillOrigin, type CustomSkillSource, type ParsedSkill } from "../../lib/customSkills";

export const LIBRARY = { owner: "OvertCMS", repo: "skills", path: "skills" } as const;
export const LIBRARY_URL = `https://github.com/${LIBRARY.owner}/${LIBRARY.repo}`;
const API = "https://api.github.com";
const RAW = "https://raw.githubusercontent.com";

/** Skills read from one repository or folder at most. */
export const MAX_FOUND = 50;
/** A SKILL.md larger than this is not read. */
const MAX_BYTES = 1_000_000;

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;
const INIT: RequestInit = { credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store" };

/** GitHub's limit for requests without a token is reached; `resetAt` is when it lifts. */
export class GithubLimitError extends SkillImportError {
  constructor(readonly resetAt: Date | null) {
    const at = resetAt ? ` after ${resetAt.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}` : " in a while";
    super(`GitHub allows 60 requests an hour without signing in, and they are used up for now. Try again${at}, or add a skill from a link to its SKILL.md, a file or pasted text.`);
  }
}

/** A skill found on GitHub, read and ready to preview. */
export interface Candidate {
  /** Its path in the repository ("skills/pdf/SKILL.md"). */
  path: string;
  parsed: ParsedSkill;
  source: CustomSkillSource;
}

/** What a GitHub link points at. */
export type GithubTarget =
  | { kind: "repo"; owner: string; repo: string; ref?: string }
  | { kind: "folder"; owner: string; repo: string; ref: string; path: string }
  | { kind: "file"; owner: string; repo: string; ref: string; path: string };

const NAME = /^[A-Za-z0-9_.-]+$/;
const isMarkdown = (path: string) => /\.(md|markdown)$/i.test(path);

/**
 * Reads a GitHub address: a repository (github.com/o/r), a folder (…/tree/ref/path), a file
 * (…/blob/ref/path.md or …/raw/ref/path.md) or a raw file (raw.githubusercontent.com/o/r/ref/path.md,
 * refs/heads/… included). Throws SkillImportError for anything else.
 */
export function parseGithubUrl(input: string): GithubTarget {
  let text = input.trim();
  if (/^(www\.)?github\.com\/|^raw\.githubusercontent\.com\//i.test(text)) text = `https://${text}`;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new SkillImportError("That is not a web address. Paste a link to a GitHub repository, folder or .md file.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new SkillImportError("Only https links to GitHub can be read.");
  const host = url.hostname.toLowerCase();
  let parts: string[];
  try {
    parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  } catch {
    throw new SkillImportError("That link is not a valid GitHub address.");
  }
  const [owner, repoRaw, ...rest] = parts;
  const repo = repoRaw?.replace(/\.git$/i, "");
  if (host !== "github.com" && host !== "www.github.com" && host !== "raw.githubusercontent.com") throw new SkillImportError("Only links to github.com or raw.githubusercontent.com can be read.");
  if (!owner || !repo || !NAME.test(owner) || !NAME.test(repo)) throw new SkillImportError("That link does not name a GitHub repository (github.com/owner/repository).");
  if (rest.some((p) => p === ".." || p === ".")) throw new SkillImportError("That link is not a valid GitHub address.");

  if (host === "raw.githubusercontent.com") {
    const heads = rest[0] === "refs" && (rest[1] === "heads" || rest[1] === "tags");
    const ref = heads ? rest[2] : rest[0];
    const path = (heads ? rest.slice(3) : rest.slice(1)).join("/");
    if (!ref || !path) throw new SkillImportError("That raw link does not name a file.");
    if (!isMarkdown(path)) throw new SkillImportError("Only markdown files (.md) can be added as skills.");
    return { kind: "file", owner, repo, ref, path };
  }
  if (!rest.length) return { kind: "repo", owner, repo };
  const [mode, ref, ...path] = rest;
  if ((mode === "tree" || mode === "blob" || mode === "raw") && ref) {
    const p = path.join("/");
    if (mode === "tree") return p ? { kind: "folder", owner, repo, ref, path: p } : { kind: "repo", owner, repo, ref };
    if (!p) throw new SkillImportError("That link does not name a file.");
    if (!isMarkdown(p)) throw new SkillImportError("Only markdown files (.md) can be added as skills. For a skill's folder, link to the folder.");
    return { kind: "file", owner, repo, ref, path: p };
  }
  throw new SkillImportError("That GitHub link is not a repository, a folder or a file.");
}

// Requests ------------------------------------------------------------------------------------------

function limited(res: Response): boolean {
  return res.status === 429 || (res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0");
}

function resetOf(res: Response): Date | null {
  const s = Number(res.headers.get("x-ratelimit-reset"));
  if (Number.isFinite(s) && s > 0) return new Date(s * 1000);
  const after = Number(res.headers.get("retry-after"));
  return Number.isFinite(after) && after > 0 ? new Date(Date.now() + after * 1000) : null;
}

async function send(f: Fetch, url: string, init: RequestInit): Promise<Response> {
  try {
    return await f(url, init);
  } catch {
    throw new SkillImportError("GitHub could not be reached. Check the connection and try again.");
  }
}

/** api.github.com, JSON. `missing` is said on a 404. */
async function getJson(f: Fetch, path: string, missing: string): Promise<unknown> {
  const res = await send(f, `${API}${path}`, { ...INIT, headers: { Accept: "application/vnd.github+json" } });
  if (limited(res)) throw new GithubLimitError(resetOf(res));
  if (res.status === 404 || res.status === 403 || res.status === 451) throw new SkillImportError(missing);
  if (!res.ok) throw new SkillImportError(`GitHub answered ${res.status}. Try again in a moment.`);
  return res.json();
}

/** A raw file's text, or null when there is none at that address. */
async function getText(f: Fetch, url: string): Promise<string | null> {
  const res = await send(f, url, INIT);
  if (limited(res)) throw new GithubLimitError(resetOf(res));
  if (res.status === 404) return null;
  if (!res.ok) throw new SkillImportError(`GitHub answered ${res.status} for that file. Try again in a moment.`);
  if (Number(res.headers.get("content-length")) > MAX_BYTES) throw new SkillImportError("That file is too large to be a skill (over 1 MB).");
  const text = await res.text();
  if (text.length > MAX_BYTES) throw new SkillImportError("That file is too large to be a skill (over 1 MB).");
  return text;
}

const enc = (path: string) => path.split("/").map(encodeURIComponent).join("/");
const rawUrl = (owner: string, repo: string, ref: string, path: string) => `${RAW}/${owner}/${repo}/${enc(ref)}/${enc(path)}`;

/** Runs `fn` over `items`, `limit` at a time, keeping the order. */
async function pool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!);
      }
    }),
  );
  return out;
}

/** One SKILL.md (or .md file), read and parsed; null when the file is not there. */
async function candidate(f: Fetch, kind: CustomSkillOrigin, owner: string, repo: string, ref: string, path: string): Promise<Candidate | null> {
  const raw = rawUrl(owner, repo, ref, path);
  const text = await getText(f, raw);
  if (text === null) return null;
  const folder = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
  const isSkillFile = /(^|\/)SKILL\.md$/i.test(path);
  const page = isSkillFile ? `https://github.com/${owner}/${repo}/tree/${enc(ref)}${folder ? `/${enc(folder)}` : ""}` : `https://github.com/${owner}/${repo}/blob/${enc(ref)}/${enc(path)}`;
  return { path, parsed: parseSkillText(text, isSkillFile ? `${folder || repo}/SKILL.md` : path), source: { kind, url: page, raw } };
}

/** Candidates for several paths: the ones that read, in order (a broken one is left out; if all fail on network, surface the error: P2-26). */
async function candidates(f: Fetch, kind: CustomSkillOrigin, owner: string, repo: string, ref: string, paths: string[]): Promise<Candidate[]> {
  let networkFailure: SkillImportError | null = null;
  const found = await pool(paths.slice(0, MAX_FOUND), 6, async (p) => {
    try {
      return await candidate(f, kind, owner, repo, ref, p);
    } catch (err) {
      if (err instanceof GithubLimitError) throw err;
      if (err instanceof SkillImportError && /could not be reached|GitHub answered/i.test(err.message)) {
        networkFailure ??= err;
      }
      return null;
    }
  });
  const ok = found.filter((c): c is Candidate => c !== null);
  if (!ok.length && networkFailure) throw networkFailure;
  return ok;
}

/** Every SKILL.md in a repository (under `under`, when given), from its tree: one API request. */
async function skillPaths(f: Fetch, owner: string, repo: string, ref: string, under = ""): Promise<string[]> {
  const tree = (await getJson(f, `/repos/${owner}/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`, "There is no public repository at that address (private repositories cannot be read).")) as { tree?: { path?: string; type?: string }[] };
  const prefix = under ? `${under.replace(/\/+$/, "")}/` : "";
  return (tree.tree ?? [])
    .filter((x) => x.type === "blob" && typeof x.path === "string" && x.path.startsWith(prefix) && /(^|\/)SKILL\.md$/i.test(x.path))
    .map((x) => x.path!)
    .sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
}

/** Filters candidate skills by case-insensitive multi-word match across name, description, and folder slug (excluding `SKILL.md` filename: P3). */
export function filterSkillCandidates(list: Candidate[], query: string): Candidate[] {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (!tokens.length) return list;
  return list.filter((c) => {
    const slugPath = c.path.replace(/(^|\/)SKILL\.md$/i, "").replace(/^skills\//i, "");
    const haystack = `${c.parsed.name} ${c.parsed.description} ${slugPath}`.toLowerCase();
    return tokens.every((t) => haystack.includes(t));
  });
}

/** The curated OvertCMS skills library: each skill folder's SKILL.md, read for its name and description. */
export async function browseLibrary(f: Fetch = fetch): Promise<Candidate[]> {
  const { owner, repo, path } = LIBRARY;
  const missingMsg = `The OvertCMS skills library at github.com/${owner}/${repo} is not available yet. You can still add skills from a GitHub link, file, or pasted text.`;
  let list: { name?: string; type?: string; path?: string }[];
  try {
    list = (await getJson(f, `/repos/${owner}/${repo}/contents/${path}`, "__missing__")) as { name?: string; type?: string; path?: string }[];
  } catch (err) {
    if (err instanceof SkillImportError && err.message === "__missing__") {
      // Fallback: if skills live at repo root instead of under `skills/`, read root dirs cleanly.
      list = (await getJson(f, `/repos/${owner}/${repo}/contents`, missingMsg)) as { name?: string; type?: string; path?: string }[];
    } else {
      throw err;
    }
  }
  const dirs = (Array.isArray(list) ? list : [])
    .filter((x) => x.type === "dir" && typeof x.path === "string" && !x.path.startsWith("."))
    .map((x) => `${x.path}/SKILL.md`);
  if (!dirs.length) return [];
  return candidates(f, "library", owner, repo, "HEAD", dirs);
}

/**
 * The skills a GitHub link holds: the file it names; a folder's SKILL.md (or, without one, the
 * SKILL.md files under it); a repository's SKILL.md files.
 */
export async function skillsAt(link: string, f: Fetch = fetch): Promise<Candidate[]> {
  const t = parseGithubUrl(link);
  if (t.kind === "file") {
    const c = await candidate(f, "github", t.owner, t.repo, t.ref, t.path);
    if (!c) throw new SkillImportError("There is no file at that address (only public repositories can be read).");
    return [c];
  }
  const ref = t.ref ?? "HEAD";
  if (t.kind === "folder") {
    const own = await candidate(f, "github", t.owner, t.repo, ref, `${t.path.replace(/\/+$/, "")}/SKILL.md`);
    if (own) return [own];
  }
  const paths = await skillPaths(f, t.owner, t.repo, ref, t.kind === "folder" ? t.path : "");
  if (!paths.length) throw new SkillImportError(t.kind === "folder" ? "There is no SKILL.md in that folder." : "There is no SKILL.md in that repository.");
  const found = await candidates(f, "github", t.owner, t.repo, ref, paths);
  if (!found.length) throw new SkillImportError("The SKILL.md files there could not be read.");
  return found;
}

/** A skill's text again, from the raw address it was added from (Update). */
export async function refetchSkill(raw: string, f: Fetch = fetch): Promise<ParsedSkill> {
  const t = parseGithubUrl(raw);
  if (t.kind !== "file") throw new SkillImportError("This skill has no file address to fetch again.");
  const c = await candidate(f, "github", t.owner, t.repo, t.ref, t.path);
  if (!c) throw new SkillImportError("Its file is no longer at that address.");
  return c.parsed;
}
