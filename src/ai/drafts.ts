/**
 * Persists unsent composer text and lightweight attachments per (site, thread) so switching chats
 * or restarting Studio never loses an unfinished prompt.
 */
import { activeScopeId } from "./threads";
import type { Attachment } from "./types";

const DRAFTS_KEY = "overtcms.studio.drafts.v1";
const MAX_DRAFTS = 40;
const MAX_STORED_IMAGE_CHARS = 120_000;
const MAX_STORED_TEXT_CHARS = 64_000;

export interface ComposerDraft {
  text: string;
  attachments: Attachment[];
  updatedAt: number;
}

type DraftMap = Record<string, ComposerDraft>;

/** What each draft has attached, whole: storage keeps no large image, so only a restart loses one. */
const whole = new Map<string, { updatedAt: number; attachments: Attachment[] }>();

const draftKey = (site: string, threadId: string, scope = activeScopeId()) => `${scope}:${site || "default"}:${threadId || "new"}`;

function readMap(): DraftMap {
  try {
    const raw = globalThis.localStorage?.getItem(DRAFTS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as DraftMap) : {};
  } catch {
    return {};
  }
}

function writeMap(map: DraftMap) {
  try {
    const entries = Object.entries(map);
    if (!entries.length) {
      whole.clear();
      globalThis.localStorage?.removeItem(DRAFTS_KEY);
      return;
    }
    if (entries.length > MAX_DRAFTS) {
      entries.sort((a, b) => (b[1]?.updatedAt ?? 0) - (a[1]?.updatedAt ?? 0));
      const kept = entries.slice(0, MAX_DRAFTS);
      for (const [k] of entries.slice(MAX_DRAFTS)) whole.delete(k);
      const trimmed = Object.fromEntries(kept);
      globalThis.localStorage?.setItem(DRAFTS_KEY, JSON.stringify(trimmed));
      return;
    }
    globalThis.localStorage?.setItem(DRAFTS_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota errors cleanly.
  }
}

function slimAttachment(a: Attachment): Attachment {
  const out: Attachment = { ...a };
  if (out.image && out.image.data.length > MAX_STORED_IMAGE_CHARS) {
    delete out.image;
  }
  if (out.textContent && out.textContent.length > MAX_STORED_TEXT_CHARS) {
    out.textContent = out.textContent.slice(0, MAX_STORED_TEXT_CHARS);
  }
  return out;
}

function saveDraftForScope(scope: string, site: string, threadId: string, text: string, attachments: Attachment[]) {
  const key = draftKey(site, threadId, scope);
  const map = readMap();
  if (!text.trim() && attachments.length === 0) {
    whole.delete(key);
    if (key in map) {
      delete map[key];
      writeMap(map);
    }
    return;
  }
  const updatedAt = Date.now();
  map[key] = { text, attachments: attachments.map(slimAttachment), updatedAt };
  whole.set(key, { updatedAt, attachments });
  writeMap(map);
}

export interface DraftSaver {
  schedule: (site: string, threadId: string, text: string, attachments: Attachment[]) => void;
  flush: () => void;
  cancel: () => void;
}

const activePending = new Map<string, DraftSaver>();

/**
 * Debounces draft writes while keeping the latest pending draft ready to flush synchronously on
 * unmount or chat/site switch, and cancellable on send/clear so cleared text is never resurrected.
 */
export function createDraftSaver(delayMs = 200): DraftSaver {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pending: { key: string; scope: string; site: string; threadId: string; text: string; attachments: Attachment[] } | null = null;
  const stopTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const detach = (key: string) => {
    if (activePending.get(key) === saver) activePending.delete(key);
  };
  const flush = () => {
    stopTimer();
    const item = pending;
    pending = null;
    if (!item) return;
    detach(item.key);
    saveDraftForScope(item.scope, item.site, item.threadId, item.text, item.attachments);
  };
  const cancel = () => {
    stopTimer();
    const item = pending;
    pending = null;
    if (item) detach(item.key);
  };
  const schedule = (site: string, threadId: string, text: string, attachments: Attachment[]) => {
    stopTimer();
    const scope = activeScopeId();
    const key = draftKey(site, threadId, scope);
    if (pending && pending.key !== key) detach(pending.key);
    const prev = activePending.get(key);
    if (prev && prev !== saver) prev.cancel();
    pending = { key, scope, site, threadId, text, attachments };
    activePending.set(key, saver);
    timer = setTimeout(flush, delayMs);
  };
  const saver: DraftSaver = { schedule, flush, cancel };
  return saver;
}

export function loadDraft(site: string, threadId: string): ComposerDraft {
  const key = draftKey(site, threadId);
  activePending.get(key)?.flush();
  const map = readMap();
  const entry = map[key];
  if (!entry) {
    whole.delete(key);
    return { text: "", attachments: [], updatedAt: 0 };
  }
  const kept = whole.get(key);
  return {
    text: typeof entry.text === "string" ? entry.text : "",
    attachments: kept && kept.updatedAt === entry.updatedAt ? kept.attachments : Array.isArray(entry.attachments) ? entry.attachments : [],
    updatedAt: typeof entry.updatedAt === "number" ? entry.updatedAt : 0,
  };
}

export function saveDraft(site: string, threadId: string, text: string, attachments: Attachment[]) {
  const scope = activeScopeId();
  const key = draftKey(site, threadId, scope);
  activePending.get(key)?.cancel();
  saveDraftForScope(scope, site, threadId, text, attachments);
}

export function clearDraft(site: string, threadId: string) {
  const key = draftKey(site, threadId);
  activePending.get(key)?.cancel();
  whole.delete(key);
  const map = readMap();
  if (key in map) {
    delete map[key];
    writeMap(map);
  }
}
