/** Views, site addresses and canvas render requests, from the site model. */
import type { RenderRequest } from "../../canvas/bridge";
import { matchPath } from "./model";
import type { Entry, Store, View } from "./store";

/** The view for an address on the site (a link clicked in preview mode). */
export function viewForPath(s: Store, href: string): View {
  let path = href;
  try {
    const url = new URL(href, s.site?.baseUrl || location.origin);
    path = url.pathname;
  } catch {
    path = href.split(/[?#]/)[0] ?? "/";
  }
  const full = path.replace(/\/+$/, "").replace(/\.html$/, "") || "/";
  const m = s.model;
  // Another language's pages live under `/{locale}`, with the same shapes inside it.
  const { locale, path: inner } = s.splitPath(full);
  path = inner;
  if (path === "/") {
    const home = s.homeId(locale);
    return home ? { kind: "page", id: home } : { kind: "route", path: full };
  }
  const builtIn = m.builtIn.find((r) => r.path.replace(/\/+$/, "") === path);
  if (builtIn) return { kind: "route", path: s.localePath(locale, builtIn.path) };
  for (const r of m.itemRoutes) {
    const params = matchPath(r.path, path);
    if (!params) continue;
    const found = s.list(r.postType, locale).find((e) => Object.entries(params).every(([k, v]) => (k === "slug" ? e.slug === v || e.data.slug === v : String(e.data[k] ?? "") === v)));
    if (found) return { kind: "entry", postType: found.postType, id: found.id };
  }
  if (m.pages) {
    const params = matchPath(m.pages.path, path);
    if (params?.slug) {
      const page = s.list(m.pages.postType, locale).find((e) => s.pageSlug(e) === params.slug);
      if (page) return { kind: "page", id: page.id };
    }
  }
  return { kind: "route", path: full };
}

/** The language a view shows: its entry's, or its path's on a multilingual site. */
export function localeOfView(s: Store, view: View | null): string {
  if (!view) return s.defaultLocale;
  if (view.kind === "route") return s.splitPath(view.path).locale;
  const e = s.get(view.id);
  return e ? s.localeOf(e) : s.defaultLocale;
}

export function renderRequest(s: Store, view: View): RenderRequest {
  if (view.kind === "route") return { route: view.path };
  const e = s.get(view.id);
  return { entry: { postType: e?.postType ?? (view.kind === "entry" ? view.postType : s.model.pages?.postType ?? ""), id: view.id } };
}

export function viewKey(view: View | null): string {
  if (!view) return "none";
  return view.kind === "route" ? `route:${view.path}` : `${view.kind}:${view.id}`;
}

/**
 * A URL as the site means it: sample content refers to files of the site ("/samples/a.webp"),
 * which live on the site's own origin (or the canvas's), not Studio's.
 */
export function siteHref(s: Store, url: string): string | undefined {
  if (/^(https?:|data:|blob:)/i.test(url)) return url;
  if (!url.startsWith("/") || url.startsWith("//")) return undefined;
  // Without the site's address a site file cannot be found: Studio's own origin would answer with itself.
  const base = s.config.canvasUrl || s.site?.baseUrl || "";
  try {
    return base && /^https?:/i.test(base) ? new URL(url, base).href : undefined;
  } catch {
    return undefined;
  }
}

/** The address an entry has on the live site now (from its published data), when it has one. */
export function publishedPathOf(s: Store, e: Entry): string | null {
  if (e.status !== "published" || !e.published) return null;
  const m = s.model;
  const slug = e.publishedSlug ?? e.slug;
  const locale = s.localeOf(e);
  if (m.pages && e.postType === m.pages.postType) {
    if (e.id === s.homeId(locale)) return s.localePath(locale, "/");
    const f = m.pages.slugField;
    const v = f ? e.published[f] : undefined;
    return s.localePath(locale, m.pages.path.replace("{slug}", (typeof v === "string" && v) || slug));
  }
  const r = m.itemRoutes.find((x) => x.postType === e.postType && (!x.when || Boolean(e.published![x.when])));
  if (!r) return null;
  return s.localePath(locale, r.path.replace(/\{([a-z0-9_]+)\}/gi, (_, k: string) => (k === "slug" ? slug : String(e.published![k] ?? ""))));
}

export interface RouteOption {
  key: string;
  label: string;
  path: string;
  view: View;
  group: string;
  draft: boolean;
}

/**
 * Every page of the site the browser can show, in one language (by default the one it shows):
 * pages, entries with an address, and the site's own routes.
 */
export function siteRoutes(s: Store, locale: string = s.viewLocale): RouteOption[] {
  const out: RouteOption[] = [];
  const pending = new Set(s.pending.map((p) => p.entry.id));
  const pages = s.model.pages;
  const home = s.localePath(locale, "/");
  if (pages)
    for (const e of s.list(pages.postType, s.multilingual ? locale : undefined)) {
      const path = s.pathOf(e);
      if (path) out.push({ key: `page:${e.id}`, label: s.label(e) || path, path, view: { kind: "page", id: e.id }, group: "Pages", draft: pending.has(e.id) });
    }
  if (!out.some((o) => o.path === home)) out.unshift({ key: `route:${home}`, label: "Home", path: home, view: viewForPath(s, home), group: "Pages", draft: false });
  for (const r of s.model.itemRoutes) {
    const group = s.postType(r.postType)?.pluralName ?? r.label;
    for (const e of s.list(r.postType, s.multilingual ? locale : undefined).slice(0, 50)) {
      const path = s.pathOf(e);
      if (path && !out.some((o) => o.path === path)) out.push({ key: `entry:${e.id}`, label: s.label(e) || path, path, view: { kind: "entry", postType: e.postType, id: e.id }, group, draft: pending.has(e.id) });
    }
  }
  for (const b of s.model.builtIn) {
    const path = s.localePath(locale, b.path);
    if (out.some((o) => o.path === path)) continue;
    const single = b.fields ? (s.singleton(b.fields.singleton, s.multilingual ? locale : undefined) ?? s.singleton(b.fields.singleton)) : undefined;
    out.push({ key: `route:${path}`, label: b.label, path, view: { kind: "route", path }, group: "Site", draft: Boolean(single && pending.has(single.id)) });
  }
  return out;
}

/** A page as people name it ("Home", "Pricing", a post's title) and its address, for pills and tooltips. */
export function pageOf(s: Store, view: View): { name: string; path: string } {
  if (view.kind === "route") {
    const known = siteRoutes(s, s.splitPath(view.path).locale).find((r) => r.path === view.path);
    return { name: known?.label ?? (s.splitPath(view.path).path === "/" ? "Home" : view.path), path: view.path };
  }
  const e = s.get(view.id);
  if (!e) return { name: "Page", path: "" };
  const path = s.pathOf(e) ?? "";
  return { name: s.label(e) || (path === s.localePath(s.localeOf(e), "/") ? "Home" : path) || "Page", path };
}
