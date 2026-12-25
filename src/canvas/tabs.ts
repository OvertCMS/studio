/**
 * The Canvas's tabs, kept outside the Canvas pane: hiding the Canvas (or opening Settings) takes the
 * pane away, and showing it again finds the same tabs. One site's tabs are kept, the last one shown.
 */
import { useSyncExternalStore } from "react";
import type { View } from "../lib/store";

/** The first tab: the one the chat and the AI's tools show pages in. */
export const MAIN = "canvas";

/**
 * A canvas tab: the page it shows. `blank` until it goes somewhere; `markdownPath`, a rendered
 * workspace `.md` file; `url`, an address the page alone does not say: a path of the site with its
 * query ("/shop?sort=new"), or another site's whole address.
 */
export interface CanvasTab {
  id: string;
  view: View;
  reload: number;
  blank?: boolean;
  url?: string;
  markdownPath?: string;
}

export interface CanvasTabs {
  tabs: CanvasTab[];
  active: string;
  mainOpen: boolean;
}

const FRESH: CanvasTabs = { tabs: [], active: MAIN, mainOpen: true };
let kept: { site: string } & CanvasTabs = { site: "", ...FRESH };
const subs = new Set<() => void>();

export const canvasTabsOf = (site: string): CanvasTabs => (kept.site === site ? kept : FRESH);

export function updateCanvasTabs(site: string, change: (t: CanvasTabs) => Partial<CanvasTabs>) {
  const now = canvasTabsOf(site);
  kept = { site, tabs: now.tabs, active: now.active, mainOpen: now.mainOpen, ...change(now) };
  for (const fn of subs) fn();
}

export function useCanvasTabs(site: string): CanvasTabs {
  return useSyncExternalStore(
    (fn) => {
      subs.add(fn);
      return () => void subs.delete(fn);
    },
    () => canvasTabsOf(site),
  );
}

/** A tab's native view: its site (and Cloud project) and the tab, in the 40 characters canvas.rs keeps of it. */
export function viewIdFor(siteKey: string, tab: string): string {
  let h = 5381;
  for (let i = 0; i < siteKey.length; i++) h = ((h * 33) ^ siteKey.charCodeAt(i)) >>> 0;
  const name = siteKey.slice(siteKey.indexOf(":") + 1).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 10) || "site";
  return `${name}-${h.toString(36)}-${tab}`;
}

const hostOf = (u: URL) => u.host.replace(/^127\.0\.0\.1(?=:|$)/, "localhost");

/** An address's path on the site served at `base` (null for another site). */
export function pathOnSite(url: string, base: string | null | undefined): string | null {
  if (!base) return null;
  let u: URL;
  let b: URL;
  try {
    u = new URL(url);
    b = new URL(base);
  } catch {
    return null;
  }
  if (u.protocol !== b.protocol || hostOf(u) !== hostOf(b)) return null;
  const prefix = b.pathname.replace(/\/+$/, "");
  let p = u.pathname;
  if (prefix) {
    if (p !== prefix && !p.startsWith(`${prefix}/`)) return null;
    p = p.slice(prefix.length) || "/";
  }
  return p.replace(/\/+$/, "") || "/";
}

/**
 * What a tab keeps of an address: nothing for a page of the site (its view says it), the path with
 * its query or hash when it has one, the whole address for another site. A page of the site never
 * keeps the server's address, so it follows the dev server to another port.
 */
export function tabUrl(full: string, base: string | null | undefined): string | undefined {
  const path = pathOnSite(full, base);
  if (path === null) return full;
  const rest = /[?#].*$/.exec(full)?.[0];
  return rest ? `${path}${rest}` : undefined;
}

/** The address a tab loads: its own (`url`, on `base` when it is a path), else its page's path on `base`. */
export function tabHref(t: Pick<CanvasTab, "url">, path: string, base: string | null): string | null {
  if (t.url && !t.url.startsWith("/")) return t.url;
  return base ? `${base.replace(/\/+$/, "")}${t.url ?? path}` : null;
}

/** Whether a tab's kept address is over, now that its page went to `url` by itself. */
export function leftItsUrl(t: Pick<CanvasTab, "url">, url: string, base: string | null): boolean {
  const now = pathOnSite(url, base);
  if (!t.url || now === null) return false;
  return !t.url.startsWith("/") || (t.url.replace(/[?#].*$/, "").replace(/\/+$/, "") || "/") !== now;
}
