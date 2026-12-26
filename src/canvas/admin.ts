/**
 * The site's Admin in the Canvas is signed in as the person, so an AI that reads, clicks or types
 * there acts with their account. It asks first, in Full access too, as publishing and deleting do.
 * (The CLI agents' tools hold the same line in src-tauri/src/server/agent_mcp.rs.)
 */
import type { Approval } from "../ai/types";
import { call, desktopInfo, isDesktop } from "../desktop/desktop";
import { currentSite } from "../lib/api";
import { activeCloudProject, cloudState, isCloudMode, loadProjectDomains } from "../lib/cloud";

const parse = (u: string | null | undefined): URL | null => {
  try {
    return u ? new URL(u) : null;
  } catch {
    return null;
  }
};
const hostOf = (u: URL) => u.host.replace(/^127\.0\.0\.1(?=:|$)/, "localhost");

const inAdminFolder = (u: URL) => {
  let path = u.pathname;
  try {
    path = decodeURIComponent(path);
  } catch {
    // Not an encoding: the path as it is.
  }
  return /^\/+admin(?:\/|$)/i.test(path);
};

/**
 * Whether an address is the signed-in Admin's: anywhere on the origin of a known admin (a page beside
 * `/admin` holds the same sign-in), or any site's `/admin`. Never the site's own dev server or
 * preview on this computer; online, a site and its admin can share one address.
 */
export function isAdminAddress(url: string, admins: readonly string[], own: readonly (string | null | undefined)[] = []): boolean {
  const u = parse(url);
  if (!u || !/^https?:$/.test(u.protocol)) return false;
  const sameHost = (a: string | null | undefined) => {
    const b = parse(a);
    return b && hostOf(b) === hostOf(u) ? b : null;
  };
  // An admin saved as `http://` usually sends the browser on to `https://`: it is the same one.
  const mine = /^(?:localhost|127\.0\.0\.1)$/.test(u.hostname) && own.some((a) => sameHost(a)?.protocol === u.protocol);
  return !mine && (admins.some(sameHost) || inAdminFolder(u));
}

/** Where the admins opened from Studio are, kept: their sign-in outlives a restart. */
const OPENED_KEY = "overtcms.studio.adminOrigins";
const opened = new Set<string>();
try {
  const saved: unknown = JSON.parse(localStorage.getItem(OPENED_KEY) ?? "[]");
  if (Array.isArray(saved)) for (const a of saved) if (typeof a === "string" && parse(a)) opened.add(a);
} catch {
  // Nothing readable was kept.
}
/** Remembers an admin's origin: never its path or query (it may carry a sign-in token). */
export function noteAdmin(url: string) {
  const u = parse(url);
  if (!u || opened.has(u.origin)) return;
  opened.add(u.origin);
  try {
    localStorage.setItem(OPENED_KEY, JSON.stringify([...opened]));
  } catch {
    // Not kept, but known until Studio quits.
  }
}

const cloudCustomAdmins = new Map<string, string[]>();

/** The admins known without asking: those opened, and the Cloud project's. */
export function knownAdmins(): string[] {
  const out = new Set(opened);
  if (isCloudMode()) {
    const p = activeCloudProject();
    if (p) {
      const add = (raw: string | null | undefined) => {
        const u = parse(raw);
        if (u && /^https?:$/.test(u.protocol)) out.add(u.origin);
      };
      add(p.adminUrl);
      if (p.primaryDomain && p.primaryDomainTarget !== "client") {
        add(`https://${p.primaryDomain}`);
      }
      const slug = currentSite() ?? "";
      const site = cloudState().studioSites.find((s) => s.projectId === p.id && s.siteSlug === slug);
      if (site) {
        add(site.adminUrl);
        if (site.primaryDomain && p.primaryDomainTarget !== "client") {
          add(`https://${site.primaryDomain}`);
        }
      }
      for (const origin of cloudCustomAdmins.get(p.id) ?? []) {
        out.add(origin);
      }
    }
  }
  return [...out];
}

/** Sites whose admin was looked up, and when: finding there is none takes the app a few seconds. */
const looked = new Map<string, number>();

/** The addresses of the admins the person may be signed in to here. */
export async function adminAddresses(): Promise<string[]> {
  const slug = currentSite() ?? "";
  if (isCloudMode()) {
    const p = activeCloudProject();
    const key = p ? `cloud:${p.id}:${slug}` : "";
    if (p && Date.now() - (looked.get(key) ?? 0) > 60_000) {
      looked.set(key, Date.now());
      const overview = await loadProjectDomains(p.id, slug || undefined).catch(() => null);
      if (overview) {
        const origins = new Set<string>();
        const addOrigin = (raw: string | null | undefined) => {
          const u = parse(raw);
          if (u && /^https?:$/.test(u.protocol)) origins.add(u.origin);
        };
        addOrigin(overview.adminUrl);
        if (overview.primaryDomain && overview.primaryDomainTarget !== "client") {
          addOrigin(`https://${overview.primaryDomain}`);
        }
        for (const d of overview.domains ?? []) {
          if (d.target !== "client" && d.hostname) {
            addOrigin(`https://${d.hostname}`);
          }
        }
        cloudCustomAdmins.set(p.id, [...origins]);
      }
    }
    return knownAdmins();
  }
  const connId = desktopInfo()?.connection?.id ?? "";
  const key = `${connId}:${slug}`;
  if (isDesktop() && Date.now() - (looked.get(key) ?? 0) > 60_000) {
    const r = await call<{ url: string | null }>(`/admin${slug ? `?site=${encodeURIComponent(slug)}` : ""}`);
    looked.set(key, Date.now());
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
