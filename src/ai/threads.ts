/**
 * Chats, kept locally on this computer only (a database on desktop, localStorage in a browser);
 * chats never leave the device and are never synced to Core or OvertCMS Cloud. Light on purpose:
 * the sidebar lists, renames and deletes threads without loading the AI runtime, which saves them
 * as a conversation runs.
 */
import { useRef, useSyncExternalStore } from "react";
import { activeCloudProject, isCloudMode } from "../lib/cloud";
import { desktopInfo, isDesktop } from "../desktop/desktop";
import { redact } from "./keys";
import type { ArtifactTab, Thread, ToolImage } from "./types";

export const THREADS_PREFIX = "overtcms.studio.ai.threads.";
/** Characters of threads kept per site in browser fallback storage; the oldest go first. */
export const SITE_CAP = 1_000_000;
const MAX_OUTPUT = 4000;

export interface ThreadMeta {
  id: string;
  site: string;
  title: string;
  updatedAt: number;
  pinned?: boolean;
}

export interface ChatSearchHit extends ThreadMeta {
  snippet?: string;
}

/** Whose chats are open: a Cloud project's, another Core's the app is connected to, or this computer's. */
export function activeScopeId(): string {
  const projectId = isCloudMode() ? activeCloudProject()?.id : null;
  if (projectId) return `cloud:${projectId}`;
  // Two Cores can each have a site of the same name: their chats are never mixed, nor deleted together.
  const conn = desktopInfo()?.connection;
  return conn?.kind === "core" && !conn.builtin ? `core:${conn.id}` : "local";
}

// Desktop SQLite cache (synchronized asynchronously with `/desktop-api/v1/chats`) ---------------------
const desktopChats = new Map<string, Map<string, Thread>>();
const hydratedScopes = new Set<string>();
const hydrating = new Map<string, Promise<void>>();
/** Scopes whose chats could not be read, and when to try again. */
const retryAt = new Map<string, number>();
const RETRY_MS = 5000;
/** Deleted here: a save still on its way, or a list read a moment earlier, must not bring them back. */
const deletedIds = new Set<string>();
/** Characters of one chat sent to the database; past it the oldest exchanges go. */
const DESKTOP_CHAT_CAP = 10_000_000;

function scopeMap(scope = activeScopeId()): Map<string, Thread> {
  let m = desktopChats.get(scope);
  if (!m) {
    m = new Map();
    desktopChats.set(scope, m);
  }
  return m;
}

/** Whether every saved chat of the active scope is known, so one not found does not exist. */
export function chatsReady(scope = activeScopeId()): boolean {
  return !isDesktop() || hydratedScopes.has(scope) || retryAt.has(scope);
}

/** Reads the scope's chats from the database, with any that only localStorage holds. */
export function hydrateDesktopChats(scope = activeScopeId()): Promise<void> {
  if (!isDesktop() || hydratedScopes.has(scope) || (retryAt.get(scope) ?? 0) > Date.now()) return Promise.resolve();
  let run = hydrating.get(scope);
  if (!run) {
    run = readDesktopChats(scope).finally(() => hydrating.delete(scope));
    hydrating.set(scope, run);
  }
  return run;
}

async function readDesktopChats(scope: string): Promise<void> {
  try {
    const res = await fetch(`/desktop-api/v1/chats?scope=${encodeURIComponent(scope)}&full=1`, { credentials: "same-origin" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as { chats?: Thread[]; deleted?: string[] };
    const map = scopeMap(scope);
    const gone = new Set([...deletedIds, ...(data.deleted ?? [])]);
    const saved = new Set<string>();
    for (const raw of data.chats ?? []) {
      if (!raw || typeof raw.id !== "string") continue;
      saved.add(raw.id);
      if (gone.has(raw.id)) continue;
      const norm = normalizeThread(raw, raw.site);
      const cur = map.get(norm.id);
      // Already changed in this window: its words are newer, but it did not know the saved name and pin.
      map.set(norm.id, cur && cur.updatedAt >= norm.updatedAt ? { ...cur, ...keptMarks(norm) } : norm);
    }
    hydratedScopes.add(scope);
    retryAt.delete(scope);
    for (const site of localSites(scope)) {
      for (const legacy of readSiteLocal(site, scope)) {
        if (saved.has(legacy.id) || gone.has(legacy.id) || map.has(legacy.id)) continue;
        const norm = normalizeThread(legacy, site);
        map.set(norm.id, norm);
        persistDesktopChat(scope, norm.id);
      }
    }
  } catch {
    // localStorage stands in while the local server does not answer.
    retryAt.set(scope, Date.now() + RETRY_MS);
  }
  changed();
}

/** What the person set on a chat by hand, which a save of its words never undoes. */
const keptMarks = (t?: Thread) => ({ ...(t?.renamed ? { title: t.title, renamed: true } : {}), ...(t?.pinned ? { pinned: true } : {}) });

/** Writes of one chat go one after the other, so a rename never overtakes the save it belongs to. */
const writes = new Map<string, Promise<void>>();
function enqueueWrite(scope: string, id: string, run: () => Promise<Response | null>) {
  if (!isDesktop()) return;
  const next = (writes.get(id) ?? Promise.resolve())
    .then(() => hydrateDesktopChats(scope))
    .then(run)
    .then((res) => {
      if (res && !res.ok && res.status !== 404) throw new Error(`HTTP ${res.status}`);
    })
    .catch(() => saveFailed())
    .finally(() => {
      if (writes.get(id) === next) writes.delete(id);
    });
  writes.set(id, next);
}

let toldSaveFailed = false;
function saveFailed() {
  if (toldSaveFailed) return;
  toldSaveFailed = true;
  void import("../lib/store").then(({ store }) => store.toast("A chat could not be saved on this computer. Studio will try again with your next message.", "error"));
}

const chatUrl = (id: string) => `/desktop-api/v1/chats/${encodeURIComponent(id)}`;
const sendJson = (url: string, method: string, body: unknown) =>
  fetch(url, { method, credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

function persistDesktopChat(scope: string, id: string, restore = false) {
  enqueueWrite(scope, id, async () => {
    // The newest state, once every earlier write is through.
    const chat = desktopChats.get(scope)?.get(id);
    if (!chat || deletedIds.has(id)) return null;
    const safe = JSON.parse(redact(JSON.stringify(trimThread(chat, DESKTOP_CHAT_CAP)), [], { patterns: false })) as Thread;
    return sendJson(chatUrl(id), "PUT", { scope, chat: safe, ...(restore ? { restore: true } : {}) });
  });
}

/** Changes a chat's marks in the cache (once it is read) and in the database. */
function markDesktopChat(id: string, patch: { title?: string; pinned?: boolean; renamed?: boolean }, scope = activeScopeId()) {
  if (!isDesktop()) return;
  const apply = () => {
    const cur = scopeMap(scope).get(id);
    if (!cur) return;
    const { pinned: _was, ...rest } = { ...cur, ...patch };
    scopeMap(scope).set(id, { ...rest, ...((patch.pinned ?? cur.pinned) ? { pinned: true } : {}) });
  };
  apply();
  if (!hydratedScopes.has(scope))
    void hydrateDesktopChats(scope).then(() => {
      apply();
      changed();
    });
  enqueueWrite(scope, id, () => sendJson(chatUrl(id), "PATCH", patch));
}

function deleteDesktopChat(scope: string, id: string) {
  enqueueWrite(scope, id, () => fetch(chatUrl(id), { method: "DELETE", credentials: "same-origin" }));
}

/** Saves an image attachment to disk on desktop and returns its local URL (null on web). */
export async function saveChatAttachment(chatId: string, image: ToolImage): Promise<string | null> {
  if (!isDesktop()) return null;
  try {
    const res = await fetch(`/desktop-api/v1/attachments/${encodeURIComponent(chatId)}`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mediaType: image.mediaType, data: image.data }),
    });
    if (!res.ok) return null;
    const data = (await res.json().catch(() => null)) as { url?: string } | null;
    return typeof data?.url === "string" ? data.url : null;
  } catch {
    return null;
  }
}

/** Full-text search across saved chats (SQLite FTS5 on desktop; substring search in browser). */
export async function searchChats(query: string, site?: string): Promise<ChatSearchHit[]> {
  const q = query.trim();
  if (!q) return [];
  if (isDesktop()) {
    try {
      const qs = new URLSearchParams({ scope: activeScopeId(), q });
      if (site) qs.set("site", site);
      const res = await fetch(`/desktop-api/v1/chats/search?${qs}`, { credentials: "same-origin" });
      if (res.ok) {
        const data = (await res.json().catch(() => null)) as { results?: ChatSearchHit[] } | null;
        if (Array.isArray(data?.results)) return data.results;
      }
    } catch {
      // Fall through to local search.
    }
  }
  const low = q.toLowerCase();
  const hits: ChatSearchHit[] = [];
  for (const meta of listThreads(site)) {
    const full = loadThread(meta.id);
    if (!full) continue;
    if (full.title.toLowerCase().includes(low)) {
      hits.push(meta);
      continue;
    }
    for (const it of full.items) {
      if ((it.kind === "user" || it.kind === "assistant") && it.text.toLowerCase().includes(low)) {
        const idx = it.text.toLowerCase().indexOf(low);
        const start = Math.max(0, idx - 32);
        const end = Math.min(it.text.length, idx + q.length + 64);
        const snippet = `${start > 0 ? "…" : ""}${it.text.slice(start, end).replace(/\s+/g, " ")}${end < it.text.length ? "…" : ""}`;
        hits.push({ ...meta, snippet });
        break;
      }
    }
  }
  return hits.slice(0, 25);
}

const local = (): Storage | null => {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
};

/** Isolates local chats per Cloud project when in Cloud mode without syncing anything to Cloud. */
function scopePrefix(scope = activeScopeId()): string {
  if (scope === "local") return THREADS_PREFIX;
  return `${THREADS_PREFIX}${scope.replace(/^cloud:/, "")}:`;
}
const storageKey = (site: string, scope = activeScopeId()) => `${scopePrefix(scope)}${site}`;

// Changes, for the lists that show threads -----------------------------------------------------------

let version = 0;
const listeners = new Set<() => void>();
const deleteListeners = new Set<(id: string) => void>();
function changed() {
  version++;
  for (const l of listeners) l();
}
export function subscribeThreads(fn: () => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
export function onThreadDeleted(fn: (id: string) => void) {
  deleteListeners.add(fn);
  return () => void deleteListeners.delete(fn);
}
export const threadsVersion = () => version;
export const notifyThreadsChanged = () => changed();

// Another tab saved or deleted a thread.
if (typeof window !== "undefined")
  window.addEventListener("storage", (e) => {
    if (e.key === null || e.key.startsWith(THREADS_PREFIX)) changed();
  });

// Reading --------------------------------------------------------------------------------------------

function readKey(key: string): Thread[] {
  try {
    const raw = local()?.getItem(key);
    const list = raw ? (JSON.parse(raw) as Thread[]) : [];
    return Array.isArray(list) ? list.filter((t) => t && typeof t.id === "string") : [];
  } catch {
    return [];
  }
}

function readSiteLocal(site: string, scope = activeScopeId()): Thread[] {
  return readKey(storageKey(site, scope));
}

function readSite(site: string, scope = activeScopeId()): Thread[] {
  if (!isDesktop()) return readSiteLocal(site, scope);
  if (!hydratedScopes.has(scope)) void hydrateDesktopChats(scope);
  const known = [...(desktopChats.get(scope)?.values() ?? [])].filter((t) => t.site === site);
  // Until the database answers, what localStorage remembers stands in for the rest.
  const rest = hydratedScopes.has(scope) ? [] : readSiteLocal(site, scope).filter((t) => !known.some((k) => k.id === t.id));
  return [...known, ...rest].sort((a, b) => b.updatedAt - a.updatedAt);
}

/** The sites localStorage holds chats of. */
function localSites(scope: string): string[] {
  const s = local();
  if (!s) return [];
  const prefix = scopePrefix(scope);
  const sites: string[] = [];
  for (let i = 0; i < s.length; i++) {
    const k = s.key(i);
    if (!k?.startsWith(prefix)) continue;
    const rest = k.slice(prefix.length);
    // A Cloud project's and another Core's chats carry an id before the site.
    if (prefix === THREADS_PREFIX && rest.includes(":")) continue;
    sites.push(rest);
  }
  return sites;
}

function sitesWithThreads(scope = activeScopeId()): string[] {
  const known = isDesktop() ? [...(desktopChats.get(scope)?.values() ?? [])].map((t) => t.site) : [];
  return [...new Set([...known, ...localSites(scope)])];
}

/** Recent threads, newest first (of one site, or of all). */
export function listThreads(site?: string): ThreadMeta[] {
  return (site ? [site] : sitesWithThreads())
    .flatMap((s) => readSite(s))
    .map(({ id, site: s, title, updatedAt, pinned }) => ({ id, site: s, title, updatedAt, ...(pinned ? { pinned: true } : {}) }))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

/** The threads of a site, live. */
export function useThreads(site: string | null): ThreadMeta[] {
  const v = useSyncExternalStore(subscribeThreads, threadsVersion);
  const cache = useCache();
  if (!site) return [];
  if (cache.site !== site || cache.v !== v) Object.assign(cache, { site, v, list: listThreads(site) });
  return cache.list;
}
/** One small cache per component, so a re-render without a change does not read storage again. */
function useCache() {
  return useRef<{ site: string | null; v: number; list: ThreadMeta[] }>({ site: null, v: -1, list: [] }).current;
}

export function loadThread(id: string, scope = activeScopeId()): Thread | null {
  if (isDesktop()) {
    const hit = desktopChats.get(scope)?.get(id);
    if (hit) return normalizeThread(hit, hit.site);
    // A chat's address may be the first thing opened: nothing else has asked for the list yet.
    if (!hydratedScopes.has(scope)) void hydrateDesktopChats(scope);
  }
  for (const site of sitesWithThreads(scope)) {
    const t = readSite(site, scope).find((x) => x.id === id);
    if (t) return normalizeThread(t, site);
  }
  return null;
}

const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/** A tab as this version of Studio can follow it; anything else an older version saved is dropped. */
function usableTab(t: unknown): t is ArtifactTab {
  if (!isObj(t) || typeof t.id !== "string" || typeof t.title !== "string") return false;
  switch (t.kind) {
    case "preview":
      return isObj(t.view) && (t.view.kind === "route" ? typeof t.view.path === "string" : typeof t.view.id === "string");
    case "diff":
      return Array.isArray(t.entryIds);
    case "schema":
      return typeof t.slug === "string";
    case "visibility":
      return typeof t.artifact === "string";
    case "document":
      return typeof t.path === "string";
    case "publish":
      return true;
    case "import":
      return isObj(t.summary);
    default:
      return false;
  }
}

/**
 * A stored thread, whatever version of Studio saved it: missing lists become empty, tabs and
 * transcript lines it cannot show are dropped, so an old chat always opens.
 */
export function normalizeThread(t: Thread, site = t.site): Thread {
  const tabs = Array.isArray(t.tabs) ? t.tabs.filter(usableTab) : [];
  const items = (Array.isArray(t.items) ? t.items : []).flatMap((i): Thread["items"] => {
    if (!isObj(i) || typeof i.id !== "string") return [];
    const x = i as Record<string, unknown>;
    switch (x.kind) {
      case "user":
      case "assistant":
      case "notice":
        return [{ ...i, text: typeof x.text === "string" ? x.text : "" } as Thread["items"][number]];
      case "divider":
        return [{ ...i, label: typeof x.label === "string" ? x.label : "Fresh context" } as Thread["items"][number]];
      case "diff":
        return isObj(x.summary) ? [i as Thread["items"][number]] : [];
      case "tool": {
        const name = typeof x.name === "string" ? x.name : "tool";
        const label = typeof x.label === "string" && x.label ? x.label : typeof x.summary === "string" && x.summary ? x.summary : name;
        const status = ["running", "awaiting", "done", "error", "cancelled"].includes(String(x.status)) ? x.status : "done";
        return [{ ...i, name, label, status, tier: typeof x.tier === "string" ? x.tier : "read" } as Thread["items"][number]];
      }
      case "edits": {
        const entries = Array.isArray(x.entries) ? x.entries.filter((e) => isObj(e) && typeof e.id === "string" && typeof e.label === "string") : [];
        return entries.length ? [{ ...i, entries } as Thread["items"][number]] : [];
      }
      default:
        return [];
    }
  });
  return {
    ...t,
    site: typeof t.site === "string" && t.site ? t.site : site,
    title: typeof t.title === "string" && t.title ? t.title : "Chat",
    createdAt: Number(t.createdAt) || Date.now(),
    updatedAt: Number(t.updatedAt) || Date.now(),
    messages: Array.isArray(t.messages) ? t.messages : [],
    items,
    tabs,
    activeTab: typeof t.activeTab === "string" && tabs.some((x) => x.id === t.activeTab) ? t.activeTab : null,
  };
}

export function newThread(site: string): Thread {
  const id = `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  return { id, site, title: "New chat", createdAt: Date.now(), updatedAt: Date.now(), messages: [], items: [], tabs: [], activeTab: null };
}

// Writing --------------------------------------------------------------------------------------------

/** A thread as stored: long tool outputs shortened, pictures left out, and no saved key in it, ever. */
function storable(t: Thread): Thread {
  return {
    ...t,
    messages: t.messages.map((m) => {
      if (m.role === "tool" && m.results.some((r) => r.images)) {
        return { ...m, results: m.results.map(({ images: _images, ...r }) => r) };
      }
      if (m.role === "user" && m.images?.length) {
        const { images: _images, ...rest } = m;
        return rest;
      }
      return m;
    }),
    items: t.items.map((i) => {
      if (i.kind === "tool" && i.output && i.output.length > MAX_OUTPUT) return { ...i, output: `${i.output.slice(0, MAX_OUTPUT)}…` };
      if (i.kind === "user" && i.images?.some((im) => im.url.startsWith("data:"))) {
        // Pixels that never reached the disk would fill the storage; a picture saved to a file keeps its address.
        const { images, ...rest } = i;
        const saved = images.filter((im) => !im.url.startsWith("data:"));
        return saved.length ? { ...rest, images: saved } : rest;
      }
      return i;
    }),
  };
}

const size = (v: unknown) => JSON.stringify(v).length;

/** Drops the oldest exchanges of a thread (at a prompt's start, so tool calls keep their results). */
function trimThread(t: Thread, cap: number): Thread {
  let cur = t;
  while (size(cur) > cap && cur.messages.length > 2) {
    const nextUser = cur.messages.findIndex((m, i) => i > 0 && m.role === "user");
    if (nextUser < 0) break;
    const firstItem = cur.items.findIndex((it, i) => i > 0 && it.kind === "user");
    cur = { ...cur, messages: cur.messages.slice(nextUser), items: firstItem > 0 ? cur.items.slice(firstItem) : cur.items };
  }
  return cur;
}

function stripHeavyOutputs(t: Thread): Thread {
  return {
    ...t,
    items: t.items.map((i) => (i.kind === "tool" && i.output && i.output.length > 400 ? { ...i, output: `${i.output.slice(0, 400)}…` } : i)),
  };
}

function writeSite(site: string, list: Thread[], scope = activeScopeId()) {
  const s = local();
  if (!s) return;
  const key = storageKey(site, scope);
  if (!list.length) {
    s.removeItem(key);
    return;
  }
  const tryWrite = (items: Thread[]): boolean => {
    try {
      // Keys never reach storage: any saved key in a message (pasted by mistake) is replaced.
      s.setItem(key, redact(JSON.stringify(items), [], { patterns: false }));
      return true;
    } catch {
      return false;
    }
  };
  if (tryWrite(list)) return;
  // Storage full: first compact heavy tool outputs in older threads, then drop oldest one-by-one.
  const compacted = list.map((t, i) => (i === 0 ? t : stripHeavyOutputs(t)));
  if (tryWrite(compacted)) return;
  let trimmed = compacted;
  while (trimmed.length > 1) {
    trimmed = trimmed.slice(0, -1);
    if (tryWrite(trimmed)) return;
  }
  tryWrite([stripHeavyOutputs(list[0]!)]);
}

/** Saves a chat where it belongs: `scope` is the project it was started in, whichever is open now. */
export function saveThread(t: Thread, scope = activeScopeId()) {
  if (deletedIds.has(t.id)) return;
  const prev = readSite(t.site, scope).find((x) => x.id === t.id);
  const merged = storable({ ...t, ...keptMarks(prev) });
  if (isDesktop()) {
    scopeMap(scope).set(merged.id, merged);
    persistDesktopChat(scope, merged.id);
  }
  if (local()) {
    let list = [merged, ...readSiteLocal(t.site, scope).filter((x) => x.id !== t.id)].sort((a, b) => b.updatedAt - a.updatedAt);
    list[0] = trimThread(list[0]!, SITE_CAP);
    while (list.length > 1 && size(list) > SITE_CAP) list = list.slice(0, -1);
    writeSite(t.site, list, scope);
  }
  changed();
}

/** Cleans an AI-generated chat title to a short, plain, single-line label. */
export function cleanAutoTitle(raw: string): string {
  const firstLine =
    raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean) ?? "";
  let cleaned = firstLine
    .replace(/\*\*|`/g, "")
    .replace(/^title\s*:\s*/i, "")
    .replace(/^[\s"'“”‘’`*#\-–—•]+/, "")
    .replace(/[\s"'“”‘’`*.!?:;]+$/, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  if (cleaned.length > 60) {
    cleaned = cleaned.slice(0, 60).replace(/\s+\S*$/, "").trim() || cleaned.slice(0, 60).trim();
  }
  return cleaned;
}

/** Updates a thread's title automatically: over a name given by hand only with `replace` (the person asked for a new one). */
export function autoTitleThread(id: string, title: string, scope = activeScopeId(), replace = false): boolean {
  const name = cleanAutoTitle(title);
  if (!name) return false;
  const t = loadThread(id, scope);
  if (!t || (!replace && (t.renamed || name === t.title))) return false;
  const marks = { title: name, ...(replace ? { renamed: false } : {}) };
  markDesktopChat(id, marks, scope);
  if (local()) {
    writeSite(
      t.site,
      readSiteLocal(t.site, scope).map((x) => (x.id === id ? { ...x, ...marks } : x)),
      scope,
    );
  }
  changed();
  return true;
}

/** Renames a thread (its title only: the order stays). */
export function renameThread(id: string, title: string) {
  const name = title.replace(/\s+/g, " ").trim().slice(0, 120);
  if (!name) return;
  const t = loadThread(id);
  if (!t || name === t.title) return;
  markDesktopChat(id, { title: name, renamed: true });
  if (local()) {
    writeSite(
      t.site,
      readSiteLocal(t.site).map((x) => (x.id === id ? { ...x, title: name, renamed: true } : x)),
    );
  }
  changed();
}

/** Pins a thread to the top of the list, or unpins it (the order stays). */
export function pinThread(id: string, pinned: boolean) {
  const t = loadThread(id);
  if (!t || Boolean(t.pinned) === pinned) return;
  markDesktopChat(id, { pinned });
  if (local()) {
    writeSite(
      t.site,
      readSiteLocal(t.site).map((x) => {
        if (x.id !== id) return x;
        const { pinned: _was, ...rest } = x;
        return pinned ? { ...rest, pinned: true } : rest;
      }),
    );
  }
  changed();
}

export function deleteThread(id: string) {
  const t = loadThread(id);
  if (!t) return;
  if (isDesktop()) {
    const scope = activeScopeId();
    deletedIds.add(id);
    scopeMap(scope).delete(id);
    deleteDesktopChat(scope, id);
  }
  if (local()) {
    writeSite(
      t.site,
      readSiteLocal(t.site).filter((x) => x.id !== id),
    );
  }
  for (const fn of deleteListeners) fn(id);
  changed();
}

/** Restores a deleted chat immediately (used by the sidebar undo strip). */
export function restoreThread(t: Thread) {
  deletedIds.delete(t.id);
  if (isDesktop()) {
    const scope = activeScopeId();
    scopeMap(scope).set(t.id, t);
    persistDesktopChat(scope, t.id, true);
  }
  saveThread(t);
}

// Grouping, for the sidebar ------------------------------------------------------------------------------

export type ThreadGroup = "Pinned" | "Today" | "Yesterday" | "Previous 7 days" | "Older";
export const THREAD_GROUPS: ThreadGroup[] = ["Pinned", "Today", "Yesterday", "Previous 7 days", "Older"];

/** Today, Yesterday, the 7 days before, and the rest, by the local calendar day of the last change. */
export function groupOf(updatedAt: number, now = Date.now()): ThreadGroup {
  const day = (t: number) => {
    const d = new Date(t);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  };
  // Whole days between the two calendar days (rounded: a daylight-saving day is 23 or 25 hours).
  const days = Math.round((day(now) - day(updatedAt)) / 86_400_000);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days <= 7) return "Previous 7 days";
  return "Older";
}

/** Threads in their groups (pinned ones first), newest first in each; empty groups are left out. */
export function groupThreads<T extends { updatedAt: number; pinned?: boolean }>(list: T[], now = Date.now()): { group: ThreadGroup; threads: T[] }[] {
  const by = new Map<ThreadGroup, T[]>();
  for (const t of [...list].sort((a, b) => b.updatedAt - a.updatedAt)) {
    const g = t.pinned ? "Pinned" : groupOf(t.updatedAt, now);
    by.set(g, [...(by.get(g) ?? []), t]);
  }
  return THREAD_GROUPS.filter((g) => by.has(g)).map((group) => ({ group, threads: by.get(group)! }));
}
