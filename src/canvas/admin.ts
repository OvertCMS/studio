/**
 * The site's Admin in the Canvas is signed in as the person, so an AI that reads, clicks or types
 * there acts with their account. It asks first, in Full access too, as publishing and deleting do.
 * (The CLI agents' tools hold the same line in src-tauri/src/server/agent_mcp.rs.)
 */
import type { Approval } from "../ai/types";
import { call, isDesktop } from "../desktop/desktop";
import { currentSite } from "../lib/api";
import { activeCloudProject, isCloudMode } from "../lib/cloud";

const parse = (u: string | null | undefined): URL | null => {
  try {
    return u ? new URL(u) : null;
  } catch {
    return null;
  }
};
const hostOf = (u: URL) => u.host.replace(/^127\.0\.0\.1(?=:|$)/, "localhost");

/** Whether an address is on one of these admins: its whole site, or its folder for an admin at `/admin`. */
export function isAdminAddress(url: string, admins: readonly string[]): boolean {
  const u = parse(url);
  if (!u) return false;
  return admins.some((a) => {
    const b = parse(a);
    if (!b || b.protocol !== u.protocol || hostOf(b) !== hostOf(u)) return false;
    const folder = /^\/admin(?=\/|$)/.exec(b.pathname)?.[0];
    return !folder || u.pathname === folder || u.pathname.startsWith(`${folder}/`);
  });
}

/** Admins opened from Studio since it started. */
const opened = new Set<string>();
/** Remembers an admin's address, without its query (it may carry a sign-in token). */
export function noteAdmin(url: string) {
  const u = parse(url);
  if (u) opened.add(`${u.origin}${u.pathname}`);
}

/** The admins known without asking: those opened, and the Cloud project's. */
export function knownAdmins(): string[] {
  const cloud = isCloudMode() ? activeCloudProject()?.adminUrl : null;
  return [...opened, ...(cloud ? [cloud] : [])];
}

/** Sites whose admin was looked up, and when: finding there is none takes the app a few seconds. */
const looked = new Map<string, number>();

/** The addresses of the admins the person may be signed in to here. */
export async function adminAddresses(): Promise<string[]> {
  const slug = currentSite() ?? "";
  if (!isCloudMode() && isDesktop() && Date.now() - (looked.get(slug) ?? 0) > 60_000) {
    const r = await call<{ url: string | null }>(`/admin${slug ? `?site=${encodeURIComponent(slug)}` : ""}`);
    looked.set(slug, Date.now());
    if (r.url) noteAdmin(r.url);
  }
  return knownAdmins();
}

export interface CanvasAsk {
  /** Who asks ("Claude Code"); the chat's own AI when absent. */
  who?: string;
  /** The page, without its query. */
  page: string;
  /** What it would do there: "click “Delete”", "read the page". */
  does: string;
  /** What it would type or run, in full. */
  detail?: string;
  /** It only reads: the person may allow that for the rest of the chat. */
  reads: boolean;
  admin: boolean;
}

/** The card for an AI's action on a page that may be signed in as the person. */
export function canvasApproval(a: CanvasAsk): Approval {
  const origin = parse(a.page)?.origin ?? a.page;
  const place = a.admin ? "the signed-in Admin" : "another website";
  return {
    title: `Let ${a.who ?? "the AI"} ${a.does} in ${place}`,
    rows: [{ label: "Page", mono: a.page }, ...(a.detail ? [{ label: "With", mono: a.detail.length > 600 ? `${a.detail.slice(0, 599)}…` : a.detail }] : [])],
    facts: [["Access", a.reads ? "Read-only" : "Acts as you"]],
    action: "Allow once",
    danger: !a.reads,
    ...(a.reads ? { allowSession: true, sessionLabel: "Allow reading for this chat", sessionKey: `canvas-read:${origin}` } : {}),
  };
}
