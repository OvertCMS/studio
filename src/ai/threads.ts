/**
 * Chat threads, kept in this browser only (localStorage, per site, with a size cap); they never go
 * to Core. Light on purpose: the sidebar lists, renames and deletes threads without loading the AI
 * runtime, which saves them as a conversation runs.
 */
import { useRef, useSyncExternalStore } from "react";
import { activeCloudProject, cloudDeleteThread, cloudGetThread, cloudListThreads, cloudPatchThread, cloudSaveThread, isCloudMode, type CloudRetention } from "../lib/cloud";
import { redact } from "./keys";
import type { ArtifactTab, Thread } from "./types";

export const THREADS_PREFIX = "overtcms.studio.ai.threads.";
/** Characters of threads kept per site; the oldest go first. */
export const SITE_CAP = 1_000_000;
const MAX_OUTPUT = 4000;

export interface ThreadMeta {
  id: string;
  site: string;
  title: string;
  updatedAt: number;
  pinned?: boolean;
}

const local = (): Storage | null => {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
};

// Changes, for the lists that show threads -----------------------------------------------------------

let version = 0;
const listeners = new Set<() => void>();
function changed() {
  version++;
  for (const l of listeners) l();
}
export function subscribeThreads(fn: () => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
export const threadsVersion = () => version;

// Cloud-backed thread cache (used when isCloudMode() is true) ----------------------------------------

const CLOUD_THREAD_CAP = 460_000;
let cloudProjectId: string | null = null;
let cloudMetas: ThreadMeta[] = [];
const cloudThreads = new Map<string, Thread>();
const cloudLoading = new Set<string>();
const cloudSaveTimers = new Map<string, ReturnType<typeof setTimeout>>();
let cloudRetention: CloudRetention | null = null;

export function currentCloudRetention(): CloudRetention | null {
  return cloudRetention;
}

export function resetCloudThreads() {
  for (const t of cloudSaveTimers.values()) clearTimeout(t);
  cloudSaveTimers.clear();
  cloudProjectId = null;
  cloudMetas = [];
  cloudThreads.clear();
  cloudLoading.clear();
  cloudRetention = null;
  changed();
}

export async function syncCloudThreads(projectId: string, site = ""): Promise<void> {
  if (!isCloudMode() || !projectId) return;
  if (cloudProjectId !== projectId) {
    for (const t of cloudSaveTimers.values()) clearTimeout(t);
    cloudSaveTimers.clear();
    cloudThreads.clear();
    cloudLoading.clear();
    cloudProjectId = projectId;
  }
  try {
    const res = await cloudListThreads(projectId, site);
    if (cloudProjectId !== projectId) return;
    cloudRetention = res.retention ?? null;
    const incoming: ThreadMeta[] = (res.threads ?? []).map((t) => ({
      id: t.id,
      site: t.site,
      title: t.title,
      updatedAt: Date.parse(t.updatedAt) || Date.now(),
      ...(t.pinned ? { pinned: true } : {}),
    }));
    if (site) {
      cloudMetas = [...cloudMetas.filter((m) => m.site !== site), ...incoming];
    } else {
      cloudMetas = incoming;
    }
    changed();
  } catch {
    // Keep any already cached threads on transient network errors.
  }
}

export function isCloudThreadLoading(id: string | null): boolean {
  return Boolean(id && isCloudMode() && cloudLoading.has(id));
}

export function ensureCloudThreadLoaded(id: string): void {
  if (!isCloudMode() || !id) return;
  if (cloudThreads.has(id) || cloudLoading.has(id)) return;
  const projectId = cloudProjectId ?? activeCloudProject()?.id;
  if (!projectId) return;
  cloudLoading.add(id);
  changed();
  void cloudGetThread<Thread>(projectId, id)
    .then((res) => {
      if (res?.payload) {
        const normalized = normalizeThread({
          ...res.payload,
          id: res.thread.id,
          site: res.thread.site || res.payload.site,
          title: res.thread.title || res.payload.title,
          pinned: res.thread.pinned || undefined,
          updatedAt: Date.parse(res.thread.updatedAt) || res.payload.updatedAt || Date.now(),
        });
        cloudThreads.set(id, normalized);
      }
    })
    .catch(() => undefined)
    .finally(() => {
      cloudLoading.delete(id);
      changed();
    });
}

// Another tab saved or deleted a thread.
if (typeof window !== "undefined")
  window.addEventListener("storage", (e) => {
    if (e.key === null || e.key.startsWith(THREADS_PREFIX)) changed();
  });

// Reading --------------------------------------------------------------------------------------------

function readSite(site: string): Thread[] {
  try {
    const raw = local()?.getItem(THREADS_PREFIX + site);
    const list = raw ? (JSON.parse(raw) as Thread[]) : [];
    return Array.isArray(list) ? list.filter((t) => t && typeof t.id === "string") : [];
  } catch {
    return [];
  }
}

function sitesWithThreads(): string[] {
  const s = local();
  if (!s) return [];
  const out: string[] = [];
  for (let i = 0; i < s.length; i++) {
    const k = s.key(i);
    if (k?.startsWith(THREADS_PREFIX)) out.push(k.slice(THREADS_PREFIX.length));
  }
  return out;
}

/** Recent threads, newest first (of one site, or of all). */
export function listThreads(site?: string): ThreadMeta[] {
  if (isCloudMode()) {
    return (site ? cloudMetas.filter((m) => m.site === site) : [...cloudMetas]).sort((a, b) => b.updatedAt - a.updatedAt);
  }
  return (site ? [site] : sitesWithThreads())
    .flatMap(readSite)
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

export function loadThread(id: string): Thread | null {
  if (isCloudMode()) {
    return cloudThreads.get(id) ?? null;
  }
  for (const site of sitesWithThreads()) {
    const t = readSite(site).find((x) => x.id === id);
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
    messages: t.messages.map((m) => (m.role === "tool" && m.results.some((r) => r.images) ? { ...m, results: m.results.map(({ images: _images, ...r }) => r) } : m)),
    items: t.items.map((i) => (i.kind === "tool" && i.output && i.output.length > MAX_OUTPUT ? { ...i, output: `${i.output.slice(0, MAX_OUTPUT)}…` } : i)),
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

function writeSite(site: string, list: Thread[]) {
  const s = local();
  if (!s) return;
  if (!list.length) {
    s.removeItem(THREADS_PREFIX + site);
    return;
  }
  // Keys never reach storage: any saved key in a message (pasted by mistake) is replaced.
  const text = redact(JSON.stringify(list), [], { patterns: false });
  try {
    s.setItem(THREADS_PREFIX + site, text);
  } catch {
    // Storage full: keep the newest thread only.
    try {
      s.setItem(THREADS_PREFIX + site, redact(JSON.stringify([list[0]]), [], { patterns: false }));
    } catch {
      // Not kept.
    }
  }
}

export function saveThread(t: Thread) {
  if (isCloudMode()) {
    const projectId = cloudProjectId ?? activeCloudProject()?.id;
    const prev = cloudThreads.get(t.id);
    const prevMeta = cloudMetas.find((x) => x.id === t.id);
    const kept = {
      ...(prev?.renamed ? { title: prev.title, renamed: true } : {}),
      ...(prev?.pinned || prevMeta?.pinned ? { pinned: true } : {}),
    };
    const next = trimThread(storable({ ...t, ...kept }), CLOUD_THREAD_CAP);
    cloudThreads.set(next.id, next);
    const meta: ThreadMeta = {
      id: next.id,
      site: next.site,
      title: next.title,
      updatedAt: next.updatedAt,
      ...(next.pinned ? { pinned: true } : {}),
    };
    cloudMetas = [meta, ...cloudMetas.filter((x) => x.id !== next.id)].sort((a, b) => b.updatedAt - a.updatedAt);
    changed();
    if (projectId) {
      const prevTimer = cloudSaveTimers.get(next.id);
      if (prevTimer) clearTimeout(prevTimer);
      const send = () => {
        cloudSaveTimers.delete(next.id);
        const latest = cloudThreads.get(next.id);
        if (!latest) return;
        const redactedPayload = JSON.parse(redact(JSON.stringify(latest), [], { patterns: false }));
        void cloudSaveThread(projectId, latest.id, {
          site: latest.site,
          title: latest.title,
          pinned: Boolean(latest.pinned),
          payload: redactedPayload,
        }).catch(() => undefined);
      };
      if (!prev) send();
      else cloudSaveTimers.set(next.id, setTimeout(send, 400));
    }
    return;
  }
  if (!local()) return;
  // A name given by hand and a pin are kept: the chat's own copy of the thread may not know them.
  const prev = readSite(t.site).find((x) => x.id === t.id);
  const kept = { ...(prev?.renamed ? { title: prev.title, renamed: true } : {}), ...(prev?.pinned ? { pinned: true } : {}) };
  let list = [storable({ ...t, ...kept }), ...readSite(t.site).filter((x) => x.id !== t.id)].sort((a, b) => b.updatedAt - a.updatedAt);
  list[0] = trimThread(list[0]!, SITE_CAP);
  while (list.length > 1 && size(list) > SITE_CAP) list = list.slice(0, -1);
  writeSite(t.site, list);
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

/** Updates a thread's title automatically (only if the user has not manually renamed it). */
export function autoTitleThread(id: string, title: string): boolean {
  const name = cleanAutoTitle(title);
  if (!name) return false;
  if (isCloudMode()) {
    const projectId = cloudProjectId ?? activeCloudProject()?.id;
    const loaded = cloudThreads.get(id);
    if (loaded?.renamed) return false;
    const meta = cloudMetas.find((x) => x.id === id);
    if (!meta && !loaded) return false;
    if (meta?.title === name && loaded?.title === name) return false;
    cloudMetas = cloudMetas.map((x) => (x.id === id ? { ...x, title: name } : x));
    if (loaded) cloudThreads.set(id, { ...loaded, title: name });
    changed();
    if (projectId) void cloudPatchThread(projectId, id, { title: name }).catch(() => undefined);
    return true;
  }
  const t = loadThread(id);
  if (!t || t.renamed || name === t.title) return false;
  writeSite(
    t.site,
    readSite(t.site).map((x) => (x.id === id ? { ...x, title: name } : x)),
  );
  changed();
  return true;
}

/** Renames a thread (its title only: the order stays). */
export function renameThread(id: string, title: string) {
  const name = title.replace(/\s+/g, " ").trim().slice(0, 120);
  if (!name) return;
  if (isCloudMode()) {
    const projectId = cloudProjectId ?? activeCloudProject()?.id;
    const meta = cloudMetas.find((x) => x.id === id);
    if (!meta || meta.title === name) return;
    cloudMetas = cloudMetas.map((x) => (x.id === id ? { ...x, title: name } : x));
    const loaded = cloudThreads.get(id);
    if (loaded) cloudThreads.set(id, { ...loaded, title: name, renamed: true });
    changed();
    if (projectId) void cloudPatchThread(projectId, id, { title: name }).catch(() => undefined);
    return;
  }
  const t = loadThread(id);
  if (!t || name === t.title) return;
  writeSite(
    t.site,
    readSite(t.site).map((x) => (x.id === id ? { ...x, title: name, renamed: true } : x)),
  );
  changed();
}

/** Pins a thread to the top of the list, or unpins it (the order stays). */
export function pinThread(id: string, pinned: boolean) {
  if (isCloudMode()) {
    const projectId = cloudProjectId ?? activeCloudProject()?.id;
    const meta = cloudMetas.find((x) => x.id === id);
    if (!meta || Boolean(meta.pinned) === pinned) return;
    cloudMetas = cloudMetas.map((x) => {
      if (x.id !== id) return x;
      const { pinned: _was, ...rest } = x;
      return pinned ? { ...rest, pinned: true } : rest;
    });
    const loaded = cloudThreads.get(id);
    if (loaded) {
      const { pinned: _was, ...rest } = loaded;
      cloudThreads.set(id, pinned ? { ...rest, pinned: true } : rest);
    }
    changed();
    if (projectId) void cloudPatchThread(projectId, id, { pinned }).catch(() => undefined);
    return;
  }
  const t = loadThread(id);
  if (!t || Boolean(t.pinned) === pinned) return;
  writeSite(
    t.site,
    readSite(t.site).map((x) => {
      if (x.id !== id) return x;
      const { pinned: _was, ...rest } = x;
      return pinned ? { ...rest, pinned: true } : rest;
    }),
  );
  changed();
}

export function deleteThread(id: string) {
  if (isCloudMode()) {
    const projectId = cloudProjectId ?? activeCloudProject()?.id;
    const timer = cloudSaveTimers.get(id);
    if (timer) clearTimeout(timer);
    cloudSaveTimers.delete(id);
    cloudMetas = cloudMetas.filter((x) => x.id !== id);
    cloudThreads.delete(id);
    changed();
    if (projectId) void cloudDeleteThread(projectId, id).catch(() => undefined);
    return;
  }
  const t = loadThread(id);
  if (!t) return;
  writeSite(
    t.site,
    readSite(t.site).filter((x) => x.id !== id),
  );
  changed();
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
