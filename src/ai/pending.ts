/**
 * A prompt sent from a new chat (`/`), handed to its thread's page (which loads the AI runtime) to
 * run. Kept in memory only: it never outlives the page.
 */
import type { Attachment } from "./types";

export interface PendingPrompt {
  thread: string;
  text: string;
  attachments: Attachment[];
}

let pending: PendingPrompt | null = null;

export function setPending(p: PendingPrompt) {
  pending = p;
}

/** The prompt waiting to run in this thread, once (taking it clears it). */
export function takePending(thread: string): PendingPrompt | null {
  if (pending?.thread !== thread) return null;
  const p = pending;
  pending = null;
  return p;
}

// Attachments handed to the next composer of a site (Media's "Use in chat") ---------------------

let queued: { site: string; items: Attachment[] } | null = null;

/** Attaches `a` to the next composer that opens for `site` (a chat's, or a new chat's). */
export function queueAttachment(site: string, a: Attachment) {
  const items = queued?.site === site ? queued.items.filter((x) => !(x.kind === a.kind && x.id === a.id)) : [];
  queued = { site, items: [...items, a] };
}

/** The attachments waiting for `site`'s composer, once (taking them clears them). */
export function takeAttachments(site: string | null): Attachment[] {
  if (!site || queued?.site !== site) return [];
  const items = queued.items;
  queued = null;
  return items;
}

// The chat last open for each site, so "Use in chat" goes back to it --------------------------

const LAST = "studio:last-chat:";

export function rememberChat(site: string, thread: string) {
  try {
    sessionStorage.setItem(LAST + site, thread);
  } catch {
    // Storage refused: "Use in chat" starts a new chat instead.
  }
}

export function lastChat(site: string): string | null {
  try {
    return sessionStorage.getItem(LAST + site);
  } catch {
    return null;
  }
}
