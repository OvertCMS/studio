/**
 * How the chat words its tool steps, the way Claude Code does: a run of calls reads as one line
 * built from the receipts ("Listed 5 pages, read Home, updated Home"), a running call as its verb
 * in -ing ("Updating Home · Hero…"), a failed one as "Could not update Home · Hero". And the words
 * a turn added and removed, counted over the text of the entries it changed ("+4 −1").
 *
 * Pure: the runtime and the chat both use it, and the tests read it directly.
 */
import type { TranscriptItem } from "./types";

export type StepItem = Extract<TranscriptItem, { kind: "tool" }>;
export type Words = { added: number; removed: number };

// Receipts --------------------------------------------------------------------------------------

/** A receipt's verb ("Updated Home · Hero") as a running step says it, and as a failed one does. */
const VERBS: Record<string, [running: string, plain: string]> = {
  Added: ["Adding", "Add"],
  Applied: ["Applying", "Apply"],
  Archived: ["Archiving", "Archive"],
  Built: ["Building", "Build"],
  Compared: ["Comparing", "Compare"],
  Created: ["Creating", "Create"],
  Deleted: ["Deleting", "Delete"],
  Edited: ["Editing", "Edit"],
  Fetched: ["Fetching", "Fetch"],
  Found: ["Finding", "Find"],
  Imported: ["Importing", "Import"],
  Listed: ["Listing", "List"],
  Moved: ["Moving", "Move"],
  Paused: ["Pausing", "Pause"],
  Published: ["Publishing", "Publish"],
  Read: ["Reading", "Read"],
  Redirected: ["Redirecting", "Redirect"],
  Removed: ["Removing", "Remove"],
  Resent: ["Resending", "Resend"],
  Restored: ["Restoring", "Restore"],
  Resumed: ["Resuming", "Resume"],
  Scheduled: ["Scheduling", "Schedule"],
  Searched: ["Searching", "Search"],
  Tested: ["Testing", "Test"],
  Translated: ["Translating", "Translate"],
  Trashed: ["Trashing", "Trash"],
  Unpublished: ["Unpublishing", "Unpublish"],
  Unscheduled: ["Unscheduling", "Unschedule"],
  Updated: ["Updating", "Update"],
  Uploaded: ["Uploading", "Upload"],
  Wrote: ["Writing", "Write"],
};

export function verbed(label: string, form: 0 | 1): string {
  const m = /^(\S+)(.*)$/s.exec(label);
  const v = m && VERBS[m[1]!];
  return v ? `${v[form]}${m![2]}` : label;
}

/** One step as its row says it. */
export function stepLabel(item: Pick<StepItem, "status" | "label">): string {
  if (item.status === "running") return `${verbed(item.label, 0)}…`;
  if (item.status === "awaiting") return "Waiting for your approval…";
  if (item.status === "cancelled") return `Cancelled · ${verbed(item.label, 1)}`;
  if (item.status === "error") return `Could not ${verbed(item.label, 1).replace(/^./, (c) => c.toLowerCase())}`;
  return item.label;
}

const head = (label: string) => label.split(" · ")[0]!.trim();
const verbOf = (label: string) => /^\S+/.exec(label)?.[0] ?? label;
const objectOf = (label: string) => head(label).slice(verbOf(label).length).trim();

/** Where a block step put the block, by verb: "Added 2 sections to Home". */
const PLACE: Record<string, string> = { Added: "to", Removed: "from", Moved: "on" };

/** The words for several steps that share a verb (and an outcome). */
function segment(verb: string, list: StepItem[]): string {
  const first = list[0]!;
  if (first.status === "cancelled") return list.length === 1 ? stepLabel(first) : `Cancelled ${list.length} steps`;
  if (first.status === "error") {
    if (list.length === 1) return head(stepLabel(first));
    const nouns = new Set(list.map((i) => i.subject?.nouns ?? "steps"));
    return `Could not ${(VERBS[verb]?.[1] ?? verb).toLowerCase()} ${list.length} ${nouns.size === 1 ? [...nouns][0] : "steps"}`;
  }
  if (list.length === 1) return head(first.label);
  // The same step again with other figures ("Built preview in 1.6s", then "in 2.1s"): the latest.
  if (list.every((i) => !i.subject) && new Set(list.map((i) => objectOf(i.label).replace(/\d+(?:\.\d+)?/g, "#"))).size === 1 && list.some((i) => /\d/.test(i.label))) return head(list.at(-1)!.label);
  if (verb === "Listed") {
    // The same look twice ("Listed translations" before and after a change) reads once.
    const objects = [...new Set(list.map((i) => objectOf(i.label)))];
    if (objects.length === 1) return head(first.label);
    return objects.every((o) => /^\d/.test(o)) ? `Listed ${list.length} collections` : `Listed ${objects.join(" and ")}`;
  }
  const names = new Set(list.map((i) => i.subject?.name ?? objectOf(i.label)));
  if (names.size === 1) return `${verb} ${[...names][0]}`;
  // Steps on areas of the site's code ("site layout", "site styles") name two or three of them.
  if (names.size <= 3 && list.every((i) => !i.subject)) {
    const all = [...names];
    return `${verb} ${all.slice(0, -1).join(", ")} and ${all.at(-1)}`;
  }
  const pages = new Set(list.map((i) => i.subject?.page ?? ""));
  const nouns = new Set(list.map((i) => i.subject?.nouns ?? "items"));
  const noun = nouns.size === 1 ? [...nouns][0]! : "items";
  if (pages.size === 1 && [...pages][0]) return `${verb} ${list.length} ${noun} ${PLACE[verb] ?? "on"} ${[...pages][0]}`;
  return `${verb} ${list.length} ${noun}`;
}

/**
 * A finished run of steps as one line. One step is its receipt; more are grouped by verb, in the
 * order the verbs first came: "Listed 5 pages, read Home, updated Home".
 */
export function summarize(items: StepItem[]): string {
  if (items.length === 0) return "";
  // One step: its receipt, short of the words a block's heading is quoted in (the row and its detail keep them).
  if (items.length === 1) return stepLabel(items[0]!).replace(/^(.* · .*?) “[^”]*”$/, "$1");
  const byVerb = new Map<string, StepItem[]>();
  for (const i of items) {
    const outcome = i.status === "error" || i.status === "cancelled" ? i.status : "done";
    const key = `${outcome} ${verbOf(i.label)}`;
    byVerb.set(key, [...(byVerb.get(key) ?? []), i]);
  }
  const parts = [...byVerb].map(([key, list]) => segment(key.slice(key.indexOf(" ") + 1), list));
  return parts.map((p, k) => (k === 0 ? p.replace(/^./, (c) => c.toUpperCase()) : p.replace(/^./, (c) => c.toLowerCase()))).join(", ");
}

/** Formats a duration in milliseconds as "8s" or "1m 14s". */
export function formatWorkedDuration(ms: number): string {
  const secs = Math.max(1, Math.round(ms / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

/**
 * Concise collapsed label for a finished run of tool calls: "Worked for 8s · 6 steps"
 * (or "Worked · 6 steps" for older threads saved without timestamps). Click opens the step list.
 */
export function workedLabel(items: StepItem[]): string {
  if (items.length === 0) return "";
  const starts = items.map((i) => i.startedAt).filter((n): n is number => typeof n === "number" && Number.isFinite(n));
  const ends = items.map((i) => i.endedAt).filter((n): n is number => typeof n === "number" && Number.isFinite(n));
  const failedCount = items.filter((i) => i.status === "error").length;
  const stepWord = `${items.length} ${items.length === 1 ? "step" : "steps"}`;
  let base: string;
  if (starts.length > 0 && ends.length > 0) {
    const span = Math.max(0, Math.max(...ends) - Math.min(...starts));
    base = `Worked for ${formatWorkedDuration(span)} · ${stepWord}`;
  } else {
    base = `Worked · ${stepWord}`;
  }
  if (failedCount > 0) {
    return `${base} · ${failedCount} ${failedCount === 1 ? "issue" : "issues"}`;
  }
  return base;
}

/** The run's line while it works: the step at work, or a wait for the person. */
export function activeLabel(items: StepItem[]): string | null {
  const waiting = items.find((i) => i.status === "awaiting");
  if (waiting) return stepLabel(waiting);
  const running = [...items].reverse().find((i) => i.status === "running");
  return running ? stepLabel(running) : null;
}

/** The words a run of steps added and removed. */
export function wordsOf(items: { words?: Words }[]): Words {
  return items.reduce((n, i) => ({ added: n.added + (i.words?.added ?? 0), removed: n.removed + (i.words?.removed ?? 0) }), { added: 0, removed: 0 });
}

/** "Edited 3 pages", "Edited 1 post", "Edited 2 entries". */
export function editedTitle(entries: { noun: string; nouns: string }[]): string {
  const n = entries.length;
  const kinds = new Set(entries.map((e) => e.nouns));
  const one = kinds.size === 1 ? entries[0]! : { noun: "entry", nouns: "entries" };
  return `Edited ${n} ${n === 1 ? one.noun : one.nouns}`;
}

// Words -------------------------------------------------------------------------------------------

/** Keys that hold no prose: ids, addresses, files, types. */
const SKIP_KEY = /^(?:_?id|ids|slug|path|url|href|src|srcset|file|filename|type|_type|variant|kind|component|componentRef|mime|contentType|width|height|bytes|createdAt|updatedAt|publishedAt)$|[a-z]Ids?$|_ids?$|(?:^|_)url$|Url$/i;
/** Values that are an address, a file or an id, not words. */
const SKIP_VALUE = /^(?:[a-z][a-z0-9+.-]*:\/\/|mailto:|tel:|\/|#|\.\/)\S*$|^[0-9a-f-]{16,}$|^[0-9A-HJKMNP-TV-Z]{26}$/i;
/** A word has a letter or a digit ("—" and "👋" are not words). */
const WORD = /[\p{L}\p{N}]/u;
const EDGES = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;

/** The words of an entry's data, in reading order: every text leaf, blocks included. */
export function textWords(data: unknown): string[] {
  const out: string[] = [];
  const walk = (v: unknown, key: string) => {
    if (typeof v === "string") {
      if (SKIP_KEY.test(key) || SKIP_VALUE.test(v.trim())) return;
      // Punctuation at a word's edges does not make it another word ("there," is "there").
      for (const w of v.split(/\s+/)) if (WORD.test(w)) out.push(w.replace(EDGES, ""));
    } else if (Array.isArray(v)) {
      for (const x of v) walk(x, key);
    } else if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) if (!SKIP_KEY.test(k)) walk(x, k);
    }
  };
  walk(data, "");
  return out;
}

/** Words added and removed between two lists, by their longest common subsequence. */
export function countDiff(a: string[], b: string[]): Words {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const A = a.slice(start, endA);
  const B = b.slice(start, endB);
  if (!A.length || !B.length) return { added: B.length, removed: A.length };
  let common: number;
  if (A.length * B.length > 4_000_000) {
    // Too long to compare in order: count shared words instead.
    const bag = new Map<string, number>();
    for (const w of A) bag.set(w, (bag.get(w) ?? 0) + 1);
    common = 0;
    for (const w of B) {
      const n = bag.get(w) ?? 0;
      if (n > 0) {
        common++;
        bag.set(w, n - 1);
      }
    }
  } else {
    let prev = new Uint32Array(B.length + 1);
    let cur = new Uint32Array(B.length + 1);
    for (let i = 1; i <= A.length; i++) {
      for (let j = 1; j <= B.length; j++) cur[j] = A[i - 1] === B[j - 1] ? prev[j - 1]! + 1 : Math.max(prev[j]!, cur[j - 1]!);
      [prev, cur] = [cur, prev];
    }
    common = prev[B.length]!;
  }
  return { added: B.length - common, removed: A.length - common };
}

/** One entry's change in words; a removed entry loses all of them, a new or restored one gains them. */
export function entryWords(before: { data: unknown; removed?: boolean } | null, after: { data: unknown; removed?: boolean } | null): Words {
  const a = before && !before.removed ? textWords(before.data) : [];
  const b = after && !after.removed ? textWords(after.data) : [];
  return countDiff(a, b);
}
