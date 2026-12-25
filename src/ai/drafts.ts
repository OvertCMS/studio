/**
 * Persists unsent composer text and lightweight attachments per (site, thread) so switching chats
 * or restarting Studio never loses an unfinished prompt.
 */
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

const draftKey = (site: string, threadId: string) => `${site || "default"}:${threadId || "new"}`;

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
      globalThis.localStorage?.removeItem(DRAFTS_KEY);
      return;
    }
    if (entries.length > MAX_DRAFTS) {
      entries.sort((a, b) => (b[1]?.updatedAt ?? 0) - (a[1]?.updatedAt ?? 0));
      const trimmed = Object.fromEntries(entries.slice(0, MAX_DRAFTS));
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

export function loadDraft(site: string, threadId: string): ComposerDraft {
  const map = readMap();
  const entry = map[draftKey(site, threadId)];
  if (!entry) return { text: "", attachments: [], updatedAt: 0 };
  const kept = whole.get(draftKey(site, threadId));
  return {
    text: typeof entry.text === "string" ? entry.text : "",
    attachments: kept && kept.updatedAt === entry.updatedAt ? kept.attachments : Array.isArray(entry.attachments) ? entry.attachments : [],
    updatedAt: typeof entry.updatedAt === "number" ? entry.updatedAt : 0,
  };
}

export function saveDraft(site: string, threadId: string, text: string, attachments: Attachment[]) {
  const key = draftKey(site, threadId);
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

export function clearDraft(site: string, threadId: string) {
  const key = draftKey(site, threadId);
  whole.delete(key);
  const map = readMap();
  if (key in map) {
    delete map[key];
    writeMap(map);
  }
}
