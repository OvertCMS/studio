/**
 * Studio's addresses, on the History API (no dependency). Every view is a real URL: refreshing or
 * going back and forward lands where it was. nginx (and the Vite servers) answer every path with
 * index.html, so deep links load the app.
 *
 *   /                  a new chat with the active site
 *   /sites             every site (Cloud projects, or this Core's sites): open one, export its code
 *   /chat/:threadId    a chat and the site's live preview
 *   /media             the active site's media
 *   /settings/:tab?    the site's and the workspace's settings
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

function changed() {
  const next = location.pathname + location.search;
  if (next === current) return;
  current = next;
  for (const l of listeners) l();
}

if (typeof window !== "undefined") window.addEventListener("popstate", changed);

/** Goes to an address (pushing a history entry, or replacing the current one). */
export function navigate(to: string | Route, { replace = false }: { replace?: boolean } = {}) {
  const url = typeof to === "string" ? to : href(to);
  if (url === location.pathname + location.search) return;
  if (replace) history.replaceState(history.state, "", url);
  else history.pushState(null, "", url);
  changed();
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
