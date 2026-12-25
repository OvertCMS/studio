/**
 * Studio's addresses, on the History API (no dependency). Every view is a real URL: refreshing or
 * going back and forward lands where it was. nginx (and the Vite servers) answer every path with
 * index.html, so deep links load the app.
 *
 *   /                  a new chat with the active site
 *   /sites             every site (Cloud projects, or this Core's sites): open one, export its code
 *   /chat/:threadId    a chat and the site's live preview
 *   /media             the active site's media
 *   /forms/:slug?      the active site's forms, or one form's submissions
 *   /settings/:tab?    the site's and the workspace's settings, a dialog over the page it was opened on
 *
 * Addresses of earlier versions (`/sites/:site/...`, `/publish`, `/chat`) go to `/`,
 * with the site they name made the active one, so old bookmarks never land on nothing.
 */
import { useSyncExternalStore } from "react";

export type Route =
  | { name: "home" }
  | { name: "sites" }
  | { name: "chat"; threadId: string }
  | { name: "media" }
  | { name: "forms"; slug: string | null }
  | { name: "settings"; tab: string | null }
  | { name: "redirect"; to: string; site?: string }
  | { name: "notFound"; path: string };

const seg = (s: string | undefined) => {
  if (s === undefined || s === "") return undefined;
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/** The route an address names. */
export function parse(pathname: string): Route {
  const parts = pathname.replace(/\/+$/, "").split("/").slice(1);
  const [head, ...rest] = parts;
  if (!head) return { name: "home" };
  if (head === "chat" && rest.length === 1 && rest[0]) return { name: "chat", threadId: seg(rest[0])! };
  if (head === "sites" && rest.length === 0) return { name: "sites" };
  if (head === "media" && rest.length === 0) return { name: "media" };
  if (head === "forms" && rest.length <= 1) return { name: "forms", slug: seg(rest[0]) ?? null };
  if (head === "settings" && rest.length <= 1) return { name: "settings", tab: seg(rest[0]) ?? null };
  // Earlier versions' addresses.
  if (head === "chat" && rest.length === 0) return { name: "redirect", to: "/" };
  if (head === "publish") return { name: "redirect", to: "/" };
  if (head === "sites") {
    const site = seg(rest[0]);
    return site ? { name: "redirect", to: "/", site } : { name: "redirect", to: "/" };
  }
  return { name: "notFound", path: pathname };
}

const enc = encodeURIComponent;

/** The address of a route. */
export function href(route: Route): string {
  switch (route.name) {
    case "home":
      return "/";
    case "sites":
      return "/sites";
    case "chat":
      return `/chat/${enc(route.threadId)}`;
    case "media":
      return "/media";
    case "forms":
      return route.slug ? `/forms/${enc(route.slug)}` : "/forms";
    case "settings":
      return route.tab ? `/settings/${enc(route.tab)}` : "/settings";
    case "redirect":
      return route.to;
    case "notFound":
      return route.path;
  }
}

// The current address, as a subscribable value -------------------------------------------------

const listeners = new Set<() => void>();
let current = typeof location !== "undefined" ? location.pathname + location.search : "/";

const isSettings = (url: string) => /^\/settings(\/|\?|$)/.test(url);

/** The last address that was not Settings: the page Settings shows over when its entry does not say. */
let lastPage: string | null = current && !isSettings(current) ? current : null;

function changed() {
  const next = location.pathname + location.search;
  if (next === current) return;
  current = next;
  if (!isSettings(next)) lastPage = next;
  for (const l of listeners) l();
}

/** Back from Settings with something unsaved: Settings stays (its entry is put back) until the person agrees. */
function popped() {
  if (leaveGuard && isSettings(current) && !leaveGuard(closeSettings)) {
    history.pushState({ over: location.pathname + location.search }, "", current);
    return;
  }
  changed();
}

if (typeof window !== "undefined") window.addEventListener("popstate", popped);

/**
 * Settings is a dialog over the page it was opened on. Its history entry remembers that page
 * (`over`), and moving between its tabs replaces the entry rather than adding one, so closing it,
 * or Back, returns to the page as it was.
 */
type SettingsEntry = { over?: string; replaced?: boolean } | null;
const settingsEntry = (): SettingsEntry => (typeof history !== "undefined" && history.state && typeof history.state === "object" ? (history.state as SettingsEntry) : null);

/**
 * Asked before the open Settings tab is left. Returns true to go on, or false to stay; it then calls
 * `proceed` if the person agrees. Null: nothing to lose.
 */
type LeaveGuard = (proceed: () => void) => boolean;
let leaveGuard: LeaveGuard | null = null;
export function setLeaveGuard(fn: LeaveGuard | null) {
  leaveGuard = fn;
}
/** Goes on now, or once the person agrees to lose what they typed. */
function leaving(go: () => void) {
  if (!leaveGuard || leaveGuard(() => (setLeaveGuard(null), go()))) go();
}

/** Goes to an address (pushing a history entry, or replacing the current one). */
export function navigate(to: string | Route, { replace = false }: { replace?: boolean } = {}) {
  const url = typeof to === "string" ? to : href(to);
  const here = location.pathname + location.search;
  if (url === here) return;
  leaving(() => go(url, here, replace));
}

function go(url: string, here: string, replace: boolean) {
  if (isSettings(url)) {
    if (isSettings(here)) history.replaceState(history.state, "", url);
    else if (replace) history.replaceState({ over: here, replaced: true }, "", url);
    else history.pushState({ over: here }, "", url);
  } else if (replace) history.replaceState(isSettings(here) ? null : history.state, "", url);
  else history.pushState(null, "", url);
  changed();
}

/** The address of the page under Settings: the one it was opened on, else the last page shown, else a new chat. */
export function settingsBackground(): string {
  const over = settingsEntry()?.over;
  const page = over && !isSettings(over) ? over : lastPage;
  return page ?? "/";
}

/** Closes Settings: back to the page it was opened on (or, opened from an address, a new chat). */
export function closeSettings() {
  if (!isSettings(location.pathname)) return;
  leaving(() => {
    // Agreed already: Back's own popstate must not ask a second time.
    setLeaveGuard(null);
    const entry = settingsEntry();
    if (entry?.over && !entry.replaced) history.back();
    else navigate(settingsBackground(), { replace: true });
  });
}

/** Re-renders with the current route. */
export function useRoute(): Route {
  const path = useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => current,
  );
  return parse(path.split("?")[0]!);
}

/** For `<a href onClick={follow}>`: in-app navigation for plain clicks, the browser's otherwise. */
export function follow(e: { defaultPrevented: boolean; button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; preventDefault: () => void; currentTarget: EventTarget }) {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const a = e.currentTarget as HTMLAnchorElement;
  if (a.target && a.target !== "_self") return;
  const url = new URL(a.href, location.href);
  if (url.origin !== location.origin) return;
  e.preventDefault();
  navigate(url.pathname + url.search);
}
