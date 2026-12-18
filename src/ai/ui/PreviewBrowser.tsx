/**
 * The canvas: the site itself, live, beside the chat, chromed as Claude Code's browser
 * pane. Row one (40px, level with the chat's head): Canvas | Changes | Files as tabs, who else is
 * editing, Expand (the canvas takes the whole width; Esc gives the chat back) and Publish (or a
 * quiet "Live"). Row two: Back, Forward, Reload, the address (the site's domain and the page's
 * path, opening the Route Switcher, with Open live ↗ inside it), Point to ask, the viewport
 * (Desktop or Mobile, one button with a menu) and ⋯: zoom, the site's own Light or Dark, Copy
 * link, Open live, Reload.
 *
 * Desktop is a normal browser: the page as wide as the pane at 100%, and zoom (50–200%, ⌘− ⌘= ⌘0
 * with the focus in the browser or in the page, remembered per site) lays it out at the pane's
 * width ÷ zoom, so it reflows. Mobile is a 390 × 844 phone, scaled down only when the pane is smaller.
 *
 * The page is the site's own canvas (Canvas Protocol v1, unchanged); without one, or when it does
 * not answer, a clean read-only rendering of the page's content and media in the site's colours.
 * Changes (Changes.tsx) lists every draft against what is live, with Revert per item and Undo
 * changes. Files shows llms.txt, robots.txt, sitemap.xml and rss.xml as Core serves them.
 *
 * Tools drive it: a page a tool read or changed is navigated to, changes open Changes, a file
 * opens Files. Publishing and imports stay in their approval cards; the schema stays out of sight.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { frameOf, PHONE, ZOOMS, zoomStep, type LinkMenu } from "../../canvas/Canvas";
import { activeCloudProject, cloudState, isCloudMode, useCloud } from "../../lib/cloud";
import { mediaSrc } from "../../lib/api";
import { variantsOf } from "../../lib/blocks";
import { variantFields } from "../../lib/model";
import { isObject } from "../../lib/patch";
import { localeOfView, pageOf, siteHref, siteRoutes, viewForPath, viewKey, type RouteOption } from "../../lib/routes";
import { store, useStore, type Store, type View } from "../../lib/store";
import { asThemePair, parseColor, toHex } from "../../lib/theme";
import type { Data, Field, VisibilityArtifact } from "../../lib/types";
import { isWorkspaceAvailable, setWorkspaceFiles, setWorkspacePreviewStatus, useWorkspacePreview, workspaceApi, type WorkspacePreviewState } from "../../lib/workspace";
import { ARTIFACTS, ArtifactPreview } from "../../pages/settings/Visibility";
import { Button, Popover, cx } from "../../ui/controls";
import { Avatar } from "../../ui/Avatar";
import { Icon } from "../../ui/Icon";
import { languageOption } from "../../ui/languages";
import { Select } from "../../ui/Select";
import { languageLabel } from "../../shell/LocaleTag";
import type { ChatRuntime } from "../runtime";
import type { Attachment } from "../types";
import { ChangesView } from "./Changes";
import { Markdown } from "./Markdown";
import "../../styles/browser.css";
import "../../styles/languages.css";

type Mode = "browser" | "changes" | "files";
type Anchor = { x: number; y: number; w: number; h: number };

/** Zoom is remembered per site, as a browser does. */
const zoomKey = (site: string) => `studio:zoom:${site}`;
function readZoom(site: string): number {
  try {
    const v = Number(localStorage.getItem(zoomKey(site)));
    return ZOOMS.find((z) => Math.abs(z - v) < 0.001) ?? 1;
  } catch {
    return 1;
  }
}
function saveZoom(site: string, zoom: number) {
  try {
    if (zoom === 1) localStorage.removeItem(zoomKey(site));
    else localStorage.setItem(zoomKey(site), String(zoom));
  } catch {
    // Not remembered: private mode or full storage.
  }
}
export const zoomLabel = (zoom: number) => `${Math.round(zoom * 100)}%`;

function Loading() {
  return (
    <div className="loading" role="status" aria-label="Loading">
      <span className="spinner" />
    </div>
  );
}

// Where the browser is ----------------------------------------------------------------------------------

/** Where a view is, as the address bar shows it. */
function pathOfView(s: Store, view: View | null): string {
  if (!view) return "/";
  if (view.kind === "route") return view.path;
  const e = s.get(view.id);
  return (e && s.pathOf(e)) || "/";
}

function liveBaseOf(s: Store, wsPreview?: WorkspacePreviewState, expectedSiteKey?: string): string | null {
  if (isCloudMode()) {
    if (wsPreview && expectedSiteKey && wsPreview.siteKey === expectedSiteKey && wsPreview.liveUrl && /^https?:\/\//i.test(wsPreview.liveUrl)) {
      return wsPreview.liveUrl.replace(/\/+$/, "");
    }
    const p = activeCloudProject();
    const activeSlug = (s.slug || "default").trim();
    if (p) {
      const studioSite = cloudState().studioSites.find((x) => x.projectId === p.id && x.siteSlug === activeSlug);
      if (studioSite?.liveSiteUrl && /^https?:\/\//i.test(studioSite.liveSiteUrl)) {
        return studioSite.liveSiteUrl.replace(/\/+$/, "");
      }
      if (activeSlug === "default") {
        if (p.liveSiteUrl && /^https?:\/\//i.test(p.liveSiteUrl)) return p.liveSiteUrl.replace(/\/+$/, "");
        if (p.clientUrl && /^https?:\/\//i.test(p.clientUrl)) return p.clientUrl.replace(/\/+$/, "");
      }
    }
    return null;
  }
  if (s.site?.baseUrl && /^https?:\/\//i.test(s.site.baseUrl)) return s.site.baseUrl.replace(/\/+$/, "");
  return null;
}

/** Each canvas's own history: Back and Forward move through the pages that canvas showed. */
function useHistory(tab: string, view: View, go: (v: View) => void) {
  const all = useRef(new Map<string, { list: View[]; at: number }>());
  const key = viewKey(view);
  const [, bump] = useState(0);
  let h = all.current.get(tab);
  if (!h) {
    h = { list: [view], at: 0 };
    all.current.set(tab, h);
  }
  const here = h;
  useEffect(() => {
    const now = here.list[here.at];
    if (now && viewKey(now) === key) return;
    here.list = [...here.list.slice(0, here.at + 1), view].slice(-50);
    here.at = here.list.length - 1;
    bump((n) => n + 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, key]);
  const step = (d: -1 | 1) => {
    const at = here.at + d;
    if (at < 0 || at >= here.list.length) return;
    here.at = at;
    go(here.list[at]!);
    bump((n) => n + 1);
  };
  return { back: () => step(-1), forward: () => step(1), canBack: here.at > 0, canForward: here.at < here.list.length - 1, drop: (id: string) => void all.current.delete(id) };
}

// The route switcher ------------------------------------------------------------------------------------

function RouteSwitcher({ anchor, current, onClose, onPick, onNewTab, onFile }: { anchor: Anchor; current: View; onClose: () => void; onPick: (v: View) => void; onNewTab: (v: View) => void; onFile: (f: VisibilityArtifact) => void }) {
  const s = useStore();
  const [q, setQ] = useState("");
  const [index, setIndex] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const routes = useMemo(() => siteRoutes(s), [s, s.getTick()]); // eslint-disable-line react-hooks/exhaustive-deps
  const query = q.trim().toLowerCase();
  const shown: (RouteOption | { key: string; file: VisibilityArtifact; group: string; label: string; path: string })[] = [
    ...routes.filter((r) => !query || `${r.label} ${r.path}`.toLowerCase().includes(query)),
    ...ARTIFACTS.filter((f) => !query || f.includes(query)).map((f) => ({ key: `file:${f}`, file: f, group: "Files", label: f, path: `/${f}` })),
  ];
  const here = viewKey(current);
  useEffect(() => setIndex(0), [q]);
  useEffect(() => {
    list.current?.querySelector(`[data-index="${index}"]`)?.scrollIntoView({ block: "nearest" });
  }, [index]);
  /** A page, in this canvas or (⌘-click, ⌘↵, a middle click) in a new one. */
  const pick = (i: number, newTab = false) => {
    const o = shown[i];
    if (!o) return;
    if ("file" in o) onFile(o.file);
    else if (newTab) onNewTab(o.view);
    else onPick(o.view);
    onClose();
  };
  let group = "";
  // As wide as the address bar and under it, within 340–560px; centred under a wider bar.
  const width = Math.round(Math.min(560, Math.max(340, anchor.w)));
  return (
    <Popover anchor={anchor} onClose={onClose} className="menu route-switcher" width={width} placement={anchor.w > 560 ? "bottom-center" : "bottom-start"} label="Pages of the site">
      <div className="route-filter">
        <Icon name="search" size={15} className="route-filter-icon" />
        <input
          autoFocus
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Go to a page"
          aria-label="Go to a page"
          role="combobox"
          aria-expanded="true"
          aria-controls="route-list"
          aria-activedescendant={shown[index] ? `route-${index}` : undefined}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setIndex((i) => Math.min(shown.length - 1, i + 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setIndex((i) => Math.max(0, i - 1));
            } else if (e.key === "Enter") {
              e.preventDefault();
              pick(index, e.metaKey || e.ctrlKey);
            }
          }}
          data-route-filter=""
        />
      </div>
      <div className="route-list" id="route-list" role="listbox" aria-label="Pages" ref={list} data-route-switcher="">
        {shown.length === 0 && <p className="route-empty">No page matches “{q.trim()}”</p>}
        {shown.map((o, i) => {
          const head = o.group !== group ? o.group : null;
          group = o.group;
          const on = !("file" in o) && viewKey(o.view) === here;
          return (
            <div key={o.key} role="presentation">
              {head && <p className="menu-label">{head}</p>}
              <button
                type="button"
                role="option"
                id={`route-${i}`}
                aria-selected={i === index}
                data-index={i}
                className={cx("menu-item", "route-item", i === index && "on")}
                onMouseEnter={() => setIndex(i)}
                onClick={(e) => pick(i, e.metaKey || e.ctrlKey || e.shiftKey)}
                onAuxClick={(e) => {
                  if (e.button !== 1) return;
                  e.preventDefault();
                  pick(i, true);
                }}
                data-route-option={o.path}
                data-draft={"draft" in o && o.draft ? "" : undefined}
              >
                <span className="route-label">{o.label}</span>
                <span className="route-path mono" data-tip={o.path} data-tip-overflow="">
                  {o.path}
                </span>
                {"draft" in o && o.draft && <span className="draft-dot" data-tip="Unpublished changes" aria-label="Unpublished changes" />}
                {on && <Icon name="check" size={13} className="route-here" />}
              </button>
            </div>
          );
        })}
      </div>
      <p className="route-hint">
        <kbd>⌘</kbd>-click or <kbd>⌘</kbd>
        <kbd>↵</kbd> opens a page in a new canvas
      </p>
    </Popover>
  );
}

// The page without a canvas -------------------------------------------------------------------------------

const FONT = /^[\w\s,"'.-]{1,160}$/;

/** The site's own colours (STUDIO_THEME, else its manifest's) and font, for the rendered fallback. */
function siteLook(s: Store, dark: boolean): React.CSSProperties {
  const pair = asThemePair(s.config.theme) ?? asThemePair(s.manifest.theme);
  const t = (dark ? (pair?.dark ?? pair?.light) : (pair?.light ?? pair?.dark)) as Record<string, string | undefined> | undefined;
  const raw = isObject(s.config.theme) ? (s.config.theme as Record<string, unknown>) : {};
  const fontOf = (v: unknown) => (typeof v === "string" && FONT.test(v) ? v : undefined);
  const color = (v: string | undefined, fallback: string) => {
    const c = parseColor(v);
    return c ? (c[3] < 1 ? `rgb(${c[0]} ${c[1]} ${c[2]} / ${c[3]})` : toHex(c)) : fallback;
  };
  const vars: Record<string, string> = {
    "--site-bg": color(t?.background, dark ? "#111113" : "#ffffff"),
    "--site-surface": color(t?.surface ?? t?.background, dark ? "#1c1c1f" : "#ffffff"),
    "--site-text": color(t?.text, dark ? "#f4f4f5" : "#18181b"),
    "--site-muted": color(t?.muted, dark ? "#a1a1aa" : "#52525b"),
    "--site-line": color(t?.line, dark ? "rgb(255 255 255 / 0.1)" : "rgb(24 24 27 / 0.1)"),
    "--site-accent": color(t?.accent ?? t?.text, dark ? "#f4f4f5" : "#18181b"),
    "--site-accent-fg": color(t?.accentText, dark ? "#18181b" : "#ffffff"),
    "--site-font": fontOf(raw.font) ?? fontOf((raw[dark ? "dark" : "light"] as Record<string, unknown> | undefined)?.font) ?? "var(--sans)",
    "--site-heading-font": fontOf(raw.headingFont) ?? fontOf(raw.font) ?? "var(--sans)",
  };
  return vars as React.CSSProperties;
}

const strip = (html: string) => html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
const HEADING = ["heading", "title", "headline", "name", "question"];
const KICKER = ["eyebrow", "kicker", "badge", "label", "tagline"];
const NOT_TEXT = /(^|_)(slug|url|href|anchor|id|icon|color|colour|format|style|layout|variant|size|align|theme|type|hidden)$/;

/** An image value: an uploaded file, or a sample image of the site. */
function imageOf(s: Store, v: unknown): { src: string; alt: string } | null {
  if (isObject(v) && typeof v.assetId === "string") return { src: mediaSrc(v.assetId), alt: typeof v.alt === "string" ? v.alt : (s.assets.find((a) => a.id === v.assetId)?.defaultAlt ?? "") };
  const url = isObject(v) ? [v.src, v.image_url, v.url].find((x) => typeof x === "string" && /\.(png|jpe?g|webp|avif|gif|svg)(\?|$)/i.test(x)) : undefined;
  if (isObject(v) && typeof url === "string") {
    const src = siteHref(s, url);
    return src ? { src, alt: typeof v.alt === "string" ? v.alt : "" } : null;
  }
  if (typeof v === "string" && /\.(png|jpe?g|webp|avif|gif|svg)(\?|$)/i.test(v)) {
    const src = siteHref(s, v);
    return src ? { src, alt: "" } : null;
  }
  return null;
}

/** A link inside content: label and address. */
function linkOf(v: unknown): { label: string; href: string } | null {
  if (!isObject(v)) return null;
  const label = [v.label, v.text, v.title].find((x) => typeof x === "string" && x.trim()) as string | undefined;
  const href = [v.href, v.url, v.path, v.link].find((x) => typeof x === "string" && x.trim()) as string | undefined;
  return label && href ? { label, href } : null;
}

function first(data: Data, keys: string[]): string | undefined {
  for (const k of keys) if (typeof data[k] === "string" && (data[k] as string).trim()) return data[k] as string;
  return undefined;
}

/** A piece of text as the site would show it: Markdown, HTML as plain text, or a paragraph. */
function Prose({ value, field }: { value: string; field?: Field }) {
  if (field?.type === "rich_html" || /<\w/.test(value)) return <p>{strip(value)}</p>;
  if (field?.type === "text" || /[*_#\n`[]/.test(value)) return <Markdown text={value} className="sp-md" />;
  return <p>{value}</p>;
}

/** One block (or an entry) as a section of the page: its heading, text, images, items and links. */
function Section({ data, fields, lead, onLink }: { data: Data; fields: Field[]; lead: boolean; onLink: (href: string) => void }) {
  const s = useStore();
  const keys = fields.length ? fields.map((f) => f.key) : Object.keys(data);
  const field = (k: string) => fields.find((f) => f.key === k);
  const heading = first(data, HEADING);
  const kicker = first(data, KICKER.filter((k) => !HEADING.includes(k)));
  const texts: ReactNode[] = [];
  const images: { src: string; alt: string }[] = [];
  const links: { label: string; href: string }[] = [];
  const items: Data[] = [];
  const used = new Set<string>();
  // A label beside the page or address it leads to ("link_label" and "link_page") is a link.
  for (const k of keys) {
    const m = /^(.*?)_?label$/.exec(k);
    const label = data[k];
    if (!m || typeof label !== "string" || !label.trim()) continue;
    const to = ["page", "entry", "url", "href"].map((x) => data[m[1] ? `${m[1]}_${x}` : x]).find((x) => typeof x === "string" && x);
    const e = typeof to === "string" ? s.get(to) : undefined;
    const href = e ? s.pathOf(e) : typeof to === "string" && /^(\/|https?:)/.test(to) ? to : null;
    if (href) {
      links.push({ label, href });
      used.add(k);
    }
  }
  for (const k of keys) {
    if (HEADING.includes(k) || KICKER.includes(k) || NOT_TEXT.test(k) || used.has(k)) continue;
    const v = data[k];
    const f = field(k);
    if (f?.constraints?.options?.length || f?.type === "reference" || f?.type === "boolean" || f?.type === "select") continue;
    const img = imageOf(s, v);
    if (img) {
      images.push(img);
      continue;
    }
    const link = linkOf(v);
    if (link) {
      links.push(link);
      continue;
    }
    if (typeof v === "string" && v.trim() && (!f || ["string", "text", "rich_html"].includes(f.type))) {
      texts.push(<Prose key={k} value={v} field={f} />);
      continue;
    }
    if (Array.isArray(v)) {
      for (const x of v) {
        const xi = imageOf(s, x);
        const xl = linkOf(x);
        if (xi) images.push(xi);
        else if (xl && Object.keys(x as Data).length <= 4) links.push(xl);
        else if (isObject(x)) items.push(x);
        else if (typeof x === "string" && x.trim()) items.push({ text: x });
      }
    }
  }
  if (!heading && !kicker && !texts.length && !images.length && !items.length && !links.length) return null;
  const H = lead ? "h1" : "h2";
  return (
    <section className={cx("sp-section", lead && "lead")}>
      {kicker && <p className="sp-kicker">{kicker}</p>}
      {heading && <H className="sp-heading">{heading}</H>}
      {texts.length > 0 && <div className="sp-text">{texts}</div>}
      {images.length > 0 && (
        <div className={cx("sp-images", images.length > 1 && "grid")}>
          {images.slice(0, 6).map((img, i) => (
            <img key={i} src={img.src} alt={img.alt} loading="lazy" />
          ))}
        </div>
      )}
      {items.length > 0 && (
        <ul className="sp-items">
          {items.slice(0, 12).map((it, i) => {
            const img = Object.values(it)
              .map((v) => imageOf(s, v))
              .find(Boolean);
            const title = first(it, [...HEADING, "label"]);
            const body = first(it, ["text", "body", "body_markdown", "description", "summary", "answer", "quote", "value"]);
            const link = linkOf(it);
            return (
              <li key={i} className="sp-item">
                {img && <img src={img.src} alt={img.alt} loading="lazy" />}
                {title && <strong>{title}</strong>}
                {body && <Prose value={body} />}
                {link && !title && (
                  <button type="button" className="sp-link" onClick={() => onLink(link.href)}>
                    {link.label}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {links.length > 0 && (
        <div className="sp-actions">
          {links.slice(0, 3).map((l, i) => (
            <button key={i} type="button" className={cx("sp-button", i > 0 && "quiet")} onClick={() => onLink(l.href)}>
              {l.label}
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

/** The page's content and media, read-only, styled like a page of the site: never a form, never JSON. */
function SitePreview({ view, dark, onNavigate }: { view: View; dark: boolean; onNavigate: (v: View, opts?: { newTab?: boolean }) => void }) {
  const s = useStore();
  const pages = s.model.pages;
  const e = view.kind === "route" ? undefined : s.get(view.id);
  // ⌘, Ctrl or Shift held on the click (seen as it starts, before a link's own handler): a new canvas.
  const newTab = useRef(false);
  const onLink = (href: string) => {
    if (/^(https?:)?\/\//i.test(href) || /^mailto:/i.test(href)) return;
    onNavigate(viewForPath(s, href), newTab.current ? { newTab: true } : undefined);
  };
  const nav = s.model.navigation;
  const navItems = (nav ? ((s.singleton(nav.singleton)?.data[nav.field] as unknown[] | undefined) ?? []) : []).map(linkOf).filter((l): l is { label: string; href: string } => Boolean(l)).slice(0, 6);
  let body: ReactNode;
  if (e && pages && e.postType === pages.postType) {
    const variants = variantsOf(s.schema, pages.postType, pages.blocksField);
    const blocks = ((e.data[pages.blocksField] as Data[] | undefined) ?? []).filter((b) => isObject(b) && b.hidden !== true);
    body = blocks.length ? blocks.map((b, i) => <Section key={i} data={b} fields={variantFields(s.schema, variants.find((v) => v.type === b.type))} lead={i === 0} onLink={onLink} />) : <p className="sp-empty">This page has no sections yet.</p>;
  } else if (e) {
    const fields = s.postType(e.postType)?.fields ?? [];
    const title = s.label(e);
    body = <Section data={{ ...e.data, title: first(e.data, HEADING) ?? title }} fields={fields} lead onLink={onLink} />;
  } else {
    const route = view.kind === "route" ? s.model.builtIn.find((r) => r.path === view.path) : undefined;
    const single = route?.fields ? s.singleton(route.fields.singleton) : undefined;
    const data: Data = single && route?.fields ? Object.fromEntries(route.fields.keys.map((k) => [k, single.data[k]])) : {};
    body = <Section data={{ heading: first(data, HEADING) ?? route?.label ?? (view.kind === "route" ? view.path : ""), ...data }} fields={[]} lead onLink={onLink} />;
  }
  return (
    <div
      className="sp-preview"
      style={siteLook(s, dark)}
      // Links in the page's text go to the site's pages here, never Studio's own addresses.
      onClickCapture={(ev) => {
        newTab.current = ev.metaKey || ev.ctrlKey || ev.shiftKey;
        const a = (ev.target as HTMLElement).closest("a");
        if (!a) return;
        const href = a.getAttribute("href") ?? "";
        if (/^(https?:)?\/\//i.test(href) || /^mailto:/i.test(href)) return;
        ev.preventDefault();
        onLink(href);
      }}
      data-site-preview={e?.id ?? (view.kind === "route" ? view.path : "")}
    >
      <header className="sp-bar">
        <strong className="sp-name">{s.site?.name || "Site"}</strong>
        {navItems.length > 0 && (
          <nav aria-label="Site navigation">
            {navItems.map((l, i) => (
              <button key={i} type="button" onClick={() => onLink(l.href)}>
                {l.label}
              </button>
            ))}
          </nav>
        )}
      </header>
      <main className="sp-main">{body}</main>
    </div>
  );
}

// Changes: Changes.tsx (re-exported for the tests that know it from here).
export { wordDiff } from "./Changes";

// Languages ---------------------------------------------------------------------------------------------

/**
 * Where the language switch goes from a view: the page's translation in that language, or the same
 * route there (`/404` to `/fr/404`). Null when the page has no version in that language yet.
 */
export function languageTarget(s: Store, view: View, locale: string): View | null {
  if (view.kind === "route") return viewForPath(s, s.localePath(locale, s.splitPath(view.path).path));
  const e = s.get(view.id);
  if (!e) return viewForPath(s, s.localePath(locale, "/"));
  const t = s.translation(e, locale);
  if (!t) return null;
  return view.kind === "page" ? { kind: "page", id: t.id } : { kind: "entry", postType: t.postType, id: t.id };
}

/**
 * The address row's language switch: the site's languages, shown only when it has several, and not
 * for a site preview that answered without `capabilities.languages` (it renders the default language only).
 */
function LanguageSwitch({ view, onShow }: { view: View; onShow: (v: View) => void }) {
  const s = useStore();
  if (!s.multilingual || (s.canvas.state === "ready" && !s.canvas.capabilities.languages)) return null;
  const current = s.viewLocale;
  const options = s.locales.map((l) => {
    const o = languageOption(l);
    return { ...o, meta: l === s.defaultLocale ? `${l} · default` : l };
  });
  return (
    <span className="plang-switch">
      <Select
        value={current}
        options={options}
        onChange={(l) => {
          s.setViewLocale(l);
          const target = languageTarget(s, view, l);
          if (target) onShow(target);
        }}
        look="inline"
        size="sm"
        icon="globe"
        display={current.toUpperCase()}
        label={`Language: ${languageOption(current).label}`}
        placement="bottom-end"
        panelWidth={220}
        search={false}
        data-language-switch={current}
      />
    </span>
  );
}

/** Over the page when it has no version in the language the canvas shows: say so, and offer to translate it. */
function MissingTranslation({ view, onShow, onAsk }: { view: View; onShow: (v: View) => void; onAsk?: (text: string) => void }) {
  const s = useStore();
  const locale = s.viewLocale;
  const language = languageLabel(locale);
  const { name } = pageOf(s, view);
  const e = view.kind === "route" ? undefined : s.get(view.id);
  const home = s.homeId(locale);
  const fromLanguage = e ? languageLabel(s.localeOf(e)) : "";
  return (
    <div className="plang-missing" role="status" data-translation-missing={locale}>
      <Icon name="globe" size={20} />
      <p className="plang-missing-title">
        No {language} version of {name} yet
      </p>
      <p className="plang-missing-text">The assistant can translate it from {fromLanguage}. Nothing goes live until you publish.</p>
      <div className="plang-missing-actions">
        {onAsk && s.allows("entries.create") && (
          <Button kind="primary" size="sm" icon="sparkle" onClick={() => onAsk(`Translate ${name} into ${language}`)} data-translate-ask={locale}>
            Translate
          </Button>
        )}
        {home && home !== e?.id && (
          <Button kind="ghost" size="sm" onClick={() => onShow({ kind: "page", id: home })} data-translation-home={locale}>
            {language} home page
          </Button>
        )}
      </div>
    </div>
  );
}

// The browser -------------------------------------------------------------------------------------------

function PublishPill() {
  const s = useStore();
  const wsPreview = useWorkspacePreview();
  const n = s.pending.length;
  const codePending = isWorkspaceAvailable() && wsPreview.hasUnpublishedCode;
  const total = n + (codePending ? 1 : 0);
  const building = wsPreview.building || Boolean(s.build.waitingSince && s.canvas.capabilities.buildInfo);
  if (building)
    return (
      <span className="live-pill" role="status" data-publish-pill="publishing">
        <span className="spinner" /> {wsPreview.building ? "Building…" : "Publishing…"}
      </span>
    );
  if (total > 0 && s.allows("entries.publish"))
    return (
      <button type="button" className="publish-pill" onClick={() => s.setUi({ publishOpen: true })} data-tip="Review and publish" data-tip-kbd="⌘P" data-publish-pill="drafts">
        Publish {n > 0 ? <span className="num">· {total}</span> : null}
      </button>
    );
  if (total > 0)
    return (
      <span className="live-pill" data-publish-pill="drafts">
        <span className="draft-dot" aria-hidden="true" /> {total} {total === 1 ? "draft" : "drafts"}
      </span>
    );
  return (
    <span className="live-pill" data-tip="Everything is published" data-publish-pill="live">
      <span className="live-dot" aria-hidden="true" /> Live
    </span>
  );
}

/** Who else has the page open (Core's /collab WebSocket presence, with automatic fallback): small avatars. */
function Presence({ view }: { view: View }) {
  const s = useStore();
  const id = view.kind === "route" ? undefined : view.id;
  useEffect(() => {
    if (!id || !store.get(id)) return;
    const leave = store.joinPresence(id);
    const onFocus = () => void store.refreshEntry(id);
    window.addEventListener("focus", onFocus);
    return () => {
      leave();
      window.removeEventListener("focus", onFocus);
    };
  }, [id, s.ready]);
  const others = (id ? (s.presence.get(id) ?? []) : []).filter((p) => p.userId !== s.user?.id);
  if (!id || others.length === 0) return null;
  const e = s.get(id);
  const names = others.map((p) => p.name || p.email || "Someone");
  const text = `${names.length > 2 ? `${names.slice(0, 2).join(", ")} and ${names.length - 2} more` : names.join(" and ")} ${names.length === 1 ? "is" : "are"} editing ${e ? s.label(e) : "this page"}`;
  return (
    <div className="presence" role="status" aria-label={text} data-tip={text} data-presence={others.length}>
      {others.slice(0, 3).map((p, i) => (
        <Avatar key={p.userId} name={names[i]!} color={p.color} size={20} />
      ))}
    </div>
  );
}

/** Desktop or Mobile: one button showing which, and a small menu to change it. */
function DeviceMenu({ mobile, onChange }: { mobile: boolean; onChange: (mobile: boolean) => void }) {
  const [at, setAt] = useState<DOMRect | null>(null);
  const options = [
    { id: "desktop", mobile: false, label: "Desktop", meta: "Fills the pane", icon: "desktop" },
    { id: "mobile", mobile: true, label: "Mobile", meta: `${PHONE.w} × ${PHONE.h}`, icon: "phone" },
  ];
  return (
    <>
      <button type="button" className={cx("chrome-btn", at && "on")} aria-haspopup="menu" aria-expanded={Boolean(at)} aria-label={`Viewport: ${mobile ? "Mobile" : "Desktop"}`} data-tip="Viewport" onClick={(e) => setAt(e.currentTarget.getBoundingClientRect())} data-device-menu={mobile ? "mobile" : "desktop"}>
        <Icon name={mobile ? "phone" : "desktop"} size={16} />
      </button>
      {at && (
        <Popover anchor={{ x: at.left, y: at.top, w: at.width, h: at.height }} onClose={() => setAt(null)} placement="bottom-end" className="menu" width={220} label="Viewport">
          <div role="menu" aria-label="Viewport">
            {options.map((o, i) => (
              <button
                key={o.id}
                type="button"
                role="menuitemradio"
                aria-checked={mobile === o.mobile}
                className="menu-item"
                autoFocus={i === 0}
                onClick={() => {
                  setAt(null);
                  onChange(o.mobile);
                }}
                data-device={o.id}
              >
                <Icon name={o.icon} size={16} />
                <span>{o.label}</span>
                <span className="menu-meta">{o.meta}</span>
                <span className="menu-check">{mobile === o.mobile && <Icon name="check" size={16} />}</span>
              </button>
            ))}
          </div>
        </Popover>
      )}
    </>
  );
}

/** ⋯: zoom (−, the % that resets, +), the site's Light or Dark, Copy link, Open live, Reload. */
function MoreMenu({ zoom, onZoom, dark, onTheme, liveHref, onReload, onExport }: { zoom: number; onZoom: (z: number) => void; dark: boolean; onTheme: (dark: boolean) => void; liveHref: string | null; onReload: () => void; onExport?: () => void }) {
  const [at, setAt] = useState<DOMRect | null>(null);
  const close = () => setAt(null);
  return (
    <>
      <button type="button" className={cx("chrome-btn", at && "on")} aria-haspopup="menu" aria-expanded={Boolean(at)} aria-label="More" data-tip="More" onClick={(e) => setAt(e.currentTarget.getBoundingClientRect())} data-browser-more="">
        <Icon name="more" size={16} />
      </button>
      {at && (
        <Popover anchor={{ x: at.left, y: at.top, w: at.width, h: at.height }} onClose={close} placement="bottom-end" className="menu browser-menu" width={240} label="Canvas">
          <div className="menu-zoom" role="group" aria-label="Zoom" data-zoom={Math.round(zoom * 100)}>
            <Icon name="zoom" size={16} />
            <span>Zoom</span>
            <button type="button" className="zoom-btn" onClick={() => onZoom(zoomStep(zoom, -1))} disabled={zoom <= ZOOMS[0]!} aria-label="Zoom out (⌘−)" data-tip="Zoom out" data-tip-kbd="⌘−" data-zoom-out="" autoFocus>
              <Icon name="minus" size={14} />
            </button>
            <button type="button" className="zoom-pct num" onClick={() => onZoom(1)} aria-label={`Zoom ${zoomLabel(zoom)}: reset to 100% (⌘0)`} data-tip="Reset to 100%" data-tip-kbd="⌘0" data-zoom-reset="">
              {zoomLabel(zoom)}
            </button>
            <button type="button" className="zoom-btn" onClick={() => onZoom(zoomStep(zoom, 1))} disabled={zoom >= ZOOMS[ZOOMS.length - 1]!} aria-label="Zoom in (⌘=)" data-tip="Zoom in" data-tip-kbd="⌘=" data-zoom-in="">
              <Icon name="plus" size={14} />
            </button>
          </div>
          <div className="menu-sep" />
          <div role="group" aria-label="The site's theme">
            {[false, true].map((d) => (
              <button
                key={String(d)}
                type="button"
                role="menuitemradio"
                aria-checked={dark === d}
                className="menu-item"
                onClick={() => {
                  close();
                  onTheme(d);
                }}
                data-site-theme-pick={d ? "dark" : "light"}
              >
                <Icon name={d ? "moon" : "sun"} size={16} />
                <span>{d ? "Site in dark" : "Site in light"}</span>
                <span className="menu-check">{dark === d && <Icon name="check" size={16} />}</span>
              </button>
            ))}
          </div>
          <div className="menu-sep" />
          <button
            type="button"
            className="menu-item"
            disabled={!liveHref}
            onClick={() => {
              close();
              if (liveHref) void navigator.clipboard?.writeText(liveHref).then(() => store.toast("Link copied.", "success"), () => store.toast("Could not copy the link.", "error"));
            }}
            data-copy-link=""
          >
            <Icon name="link" size={16} />
            <span>Copy link</span>
          </button>
          {liveHref ? (
            <a className="menu-item" href={liveHref} target="_blank" rel="noopener" onClick={close} data-open-live-menu="">
              <Icon name="globe" size={16} />
              <span>Open live</span>
              <Icon name="external" size={14} className="menu-chevron" />
            </a>
          ) : (
            <button type="button" className="menu-item" disabled>
              <Icon name="globe" size={16} />
              <span>Open live</span>
            </button>
          )}
          <button
            type="button"
            className="menu-item"
            onClick={() => {
              close();
              onReload();
            }}
            data-reload-menu=""
          >
            <Icon name="refresh" size={16} />
            <span>Reload</span>
          </button>
          {onExport && (
            <>
              <div className="menu-sep" />
              <button
                type="button"
                className="menu-item"
                onClick={() => {
                  close();
                  onExport();
                }}
                data-export-site-code=""
              >
                <Icon name="download" size={16} />
                <span>Export site code (.zip)</span>
              </button>
            </>
          )}
        </Popover>
      )}
    </>
  );
}

/** The canvas that is always there: the chat, ⌘K and links in the chat drive it, and it cannot be closed. */
const MAIN = "canvas";
/** The most canvases open at once, the main one included: each is the whole site, live. */
const MAX_CANVASES = 6;

type CanvasTab = { id: string; view: View; reload: number };

/** A canvas's name in its tab: the page's own title, else the route's name, else its address. */
function tabTitle(s: Store, view: View): string {
  if (view.kind !== "route") {
    const e = s.get(view.id);
    if (e) return s.label(e) || s.pathOf(e) || "Page";
  }
  const key = viewKey(view);
  return siteRoutes(s).find((r) => viewKey(r.view) === key)?.label ?? pathOfView(s, view);
}

/** A right-click on a link of the page: Studio's own menu (Open in new canvas, Open, Open live, Copy link). */
function LinkMenuPopover({ menu, onClose, onOpen, onNewTab }: { menu: LinkMenu; onClose: () => void; onOpen: (v: View) => void; onNewTab: (v: View) => void }) {
  const s = useStore();
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => body.current?.focus({ preventScroll: true }), []);
  const path = menu.external ? menu.href : pathOfView(s, menu.view);
  const live = menu.external ? menu.href : s.site?.baseUrl ? `${s.site.baseUrl.replace(/\/+$/, "")}${path}` : null;
  const copy = () => {
    onClose();
    void navigator.clipboard?.writeText(live ?? menu.href).then(
      () => store.toast("Link copied.", "success"),
      () => store.toast("Could not copy the link.", "error"),
    );
  };
  return (
    <Popover anchor={{ x: menu.x, y: menu.y, w: 0, h: 0 }} onClose={onClose} placement="bottom-start" className="menu link-menu" width={232} label="Link">
      <p className="menu-label link-menu-path mono" data-tip={path} data-tip-overflow="">
        {path}
      </p>
      {/* Opened by a pointer in the canvas: the menu takes the focus, not its first item; arrows go on from there. */}
      <div role="menu" aria-label="Link" tabIndex={-1} ref={body} className="menu-body">
        {!menu.external && ARTIFACTS.some((f) => path === `/${f}`) && (
          <button
            type="button"
            role="menuitem"
            className="menu-item"
                        onClick={() => {
              onClose();
              onOpen(menu.view);
            }}
            data-link-open=""
          >
            <Icon name="file" size={16} />
            <span>Open in Files</span>
          </button>
        )}
        {!menu.external && !ARTIFACTS.some((f) => path === `/${f}`) && (
          <>
            <button
              type="button"
              role="menuitem"
              className="menu-item"
                            onClick={() => {
                onClose();
                onNewTab(menu.view);
              }}
              data-link-new-tab=""
            >
              <Icon name="plus" size={16} />
              <span>Open in new canvas</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="menu-item"
              onClick={() => {
                onClose();
                onOpen(menu.view);
              }}
              data-link-open=""
            >
              <Icon name="layers" size={16} />
              <span>Open here</span>
            </button>
          </>
        )}
        {live && (
          <a role="menuitem" className="menu-item" href={live} target="_blank" rel="noopener" onClick={onClose} data-link-live="">
            <Icon name="globe" size={16} />
            <span>{menu.external ? "Open link" : "Open live"}</span>
            <Icon name="external" size={14} className="menu-chevron" />
          </a>
        )}
        <div className="menu-sep" />
        <button type="button" role="menuitem" className="menu-item" onClick={copy} data-link-copy="">
          <Icon name="link" size={16} />
          <span>Copy link</span>
        </button>
      </div>
    </Popover>
  );
}

/**
 * Double-buffered live site preview: uses the exact ResizeObserver + frameOf + .stage geometry
 * so Desktop fills the pane cleanly with crisp reflowing zoom, Mobile sits centered and auto-scaled
 * inside a phone bezel, background rebuilds NEVER blank the viewport (preserving scroll position
 * and cross-fading smoothly once fonts & paint are ready), internal link clicks sync the Canvas
 * page switcher/history, and Light/Dark toggles apply live with zero reload.
 */
function LiveSiteFrame({
  baseUrl,
  path,
  revision,
  device,
  zoom,
  theme,
  onPathChange,
  onZoomKey,
}: {
  baseUrl: string;
  path: string;
  revision: number;
  device: number | "fill";
  zoom: number;
  theme: "light" | "dark" | null;
  onPathChange?: (nextPath: string, docTitle: string) => void;
  onZoomKey?: (key: string) => void;
}) {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const cleanPath = (path.startsWith("/") ? path : `/${path}`).replace(/\/+$/, "") || "/";
  const sep = cleanPath.includes("?") ? "&" : "?";
  const targetSrc = `${cleanBase}${cleanPath}${revision > 0 ? `${sep}__v=${revision}` : ""}`;

  const areaRef = useRef<HTMLDivElement>(null);
  const frameRefs = useRef<[HTMLIFrameElement | null, HTMLIFrameElement | null]>([null, null]);
  const scrollYRef = useRef<number>(0);
  const lastPathRef = useRef<string>(cleanPath);
  const lastBaseRef = useRef<string>(cleanBase);
  const lastRevRef = useRef<number>(revision);
  // Tracks the actual URL path loaded inside each iframe slot so clicking links natively inside
  // the preview NEVER triggers a redundant second iframe load or black flash.
  const loadedPathRef = useRef<[string | null, string | null]>([cleanPath, null]);
  const preferredThemeRef = useRef<"light" | "dark" | null>(theme);
  const onPathChangeRef = useRef(onPathChange);
  const onZoomKeyRef = useRef(onZoomKey);
  onPathChangeRef.current = onPathChange;
  onZoomKeyRef.current = onZoomKey;
  if (theme !== null) preferredThemeRef.current = theme;

  const [pane, setPane] = useState({ w: 800, h: 600 });
  useLayoutEffect(() => {
    const el = areaRef.current;
    if (!el) return;
    const measure = () => {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) setPane({ w: r.width, h: r.height });
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Two persistent slots (0 and 1): active slot stays visible and interactive while background
  // rebuilds or Studio chrome navigations load into the inactive slot, then swap cleanly once painted.
  const [slots, setSlots] = useState<[string, string | null]>([targetSrc, null]);
  const [front, setFront] = useState<0 | 1>(0);
  const frontRef = useRef<0 | 1>(0);
  frontRef.current = front;
  const [firstLoaded, setFirstLoaded] = useState(false);
  const pendingRef = useRef<{ slot: 0 | 1; src: string; targetPath: string; samePath: boolean; fallbackTimer?: ReturnType<typeof setTimeout> } | null>(null);

  const commitSlot = (slot: 0 | 1) => {
    const p = pendingRef.current;
    if (p && p.slot === slot) {
      if (p.fallbackTimer) clearTimeout(p.fallbackTimer);
      loadedPathRef.current[slot] = p.targetPath;
      try {
        const win = frameRefs.current[slot]?.contentWindow;
        if (preferredThemeRef.current) {
          win?.postMessage({ type: "overtcms:preview:theme", theme: preferredThemeRef.current }, "*");
        }
        if (p.samePath && scrollYRef.current > 0) {
          win?.postMessage({ type: "overtcms:preview:restore-scroll", scrollY: scrollYRef.current }, "*");
        }
      } catch {
        // Ignore cross-origin postMessage errors.
      }
      pendingRef.current = null;
      setFirstLoaded(true);
      setFront(slot);
    } else if (slot === frontRef.current) {
      if (preferredThemeRef.current) {
        try {
          frameRefs.current[slot]?.contentWindow?.postMessage({ type: "overtcms:preview:theme", theme: preferredThemeRef.current }, "*");
        } catch {
          // Ignore cross-origin postMessage errors.
        }
      }
      setFirstLoaded(true);
    }
  };

  useEffect(() => {
    const sameBuild = cleanBase === lastBaseRef.current && revision === lastRevRef.current;
    // If the user clicked a link natively inside the front iframe, that iframe is ALREADY showing
    // `cleanPath` at this exact build — do NOT reload or swap slots!
    if (sameBuild && loadedPathRef.current[frontRef.current] === cleanPath) {
      lastPathRef.current = cleanPath;
      return;
    }
    const frontSrc = slots[frontRef.current];
    if (targetSrc === frontSrc && sameBuild) return;
    if (pendingRef.current?.src === targetSrc) return;
    if (pendingRef.current?.fallbackTimer) clearTimeout(pendingRef.current.fallbackTimer);
    const samePath = lastPathRef.current === cleanPath;
    if (!samePath) {
      lastPathRef.current = cleanPath;
      scrollYRef.current = 0;
    }
    lastBaseRef.current = cleanBase;
    lastRevRef.current = revision;
    const back: 0 | 1 = frontRef.current === 0 ? 1 : 0;
    pendingRef.current = { slot: back, src: targetSrc, targetPath: cleanPath, samePath };
    setSlots((prev) => (back === 0 ? [targetSrc, prev[1]] : [prev[0], targetSrc]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetSrc, cleanBase, cleanPath, revision]);

  // Listen for preview bridge events strictly from our two live preview iframes.
  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      const f0 = frameRefs.current[0]?.contentWindow;
      const f1 = frameRefs.current[1]?.contentWindow;
      const slot: 0 | 1 | null = ev.source && ev.source === f0 ? 0 : ev.source && ev.source === f1 ? 1 : null;
      if (slot === null) return;
      const d = ev.data as Record<string, unknown> | null;
      if (!d || typeof d !== "object" || typeof d.type !== "string") return;
      if (d.type === "overtcms:preview:ready") {
        const clean = typeof d.path === "string" && d.path.startsWith("/") ? d.path.replace(/\/+$/, "") || "/" : null;
        if (clean) loadedPathRef.current[slot] = clean;
        commitSlot(slot);
        if (clean && (slot === frontRef.current || pendingRef.current === null)) {
          lastPathRef.current = clean;
          onPathChangeRef.current?.(clean, typeof d.title === "string" ? d.title : "");
        }
      } else if (d.type === "overtcms:preview:scroll" && slot === frontRef.current && typeof d.scrollY === "number") {
        scrollYRef.current = d.scrollY;
      } else if (d.type === "overtcms:preview:theme-state" && slot === frontRef.current && (d.theme === "dark" || d.theme === "light")) {
        preferredThemeRef.current = d.theme;
      } else if (d.type === "overtcms:preview:key" && typeof d.key === "string") {
        onZoomKeyRef.current?.(d.key);
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  // Push explicit Canvas Light/Dark choices into the active iframe without reloading.
  // Never overwrite the site's own theme when canvasTheme is null ("follow site/system default").
  useEffect(() => {
    if (theme === null) return;
    preferredThemeRef.current = theme;
    try {
      frameRefs.current[frontRef.current]?.contentWindow?.postMessage({ type: "overtcms:preview:theme", theme }, "*");
    } catch {
      // Ignore cross-origin postMessage errors.
    }
  }, [theme]);

  const onSlotLoad = (slot: 0 | 1) => {
    const p = pendingRef.current;
    if (p && p.slot === slot) {
      // Give the preview bridge up to 140ms to signal fonts-ready paint before swapping automatically.
      if (p.fallbackTimer) clearTimeout(p.fallbackTimer);
      p.fallbackTimer = setTimeout(() => commitSlot(slot), 140);
    } else if (slot === frontRef.current && !firstLoaded) {
      setTimeout(() => setFirstLoaded(true), 80);
    }
  };

  // On Desktop at 100% zoom, size the stage & iframe with native CSS 100% × 100% so there is zero
  // ResizeObserver lag or 800px initial jump — identical to a real browser viewport.
  const nativeFill = device === "fill" && Math.abs(zoom - 1) < 0.001;
  const frame = frameOf(pane, device, zoom);
  const stageStyle: React.CSSProperties = nativeFill ? { width: "100%", height: "100%" } : { width: frame.stageW, height: frame.stageH };
  const iframeStyleBase: React.CSSProperties = nativeFill
    ? { width: "100%", height: "100%", background: firstLoaded ? "transparent" : "var(--bg-canvas)" }
    : {
        width: frame.width,
        height: frame.height,
        transform: frame.scale === 1 ? undefined : `scale(${frame.scale})`,
        background: firstLoaded ? "transparent" : "var(--bg-canvas)",
      };

  return (
    <div className="canvas" ref={areaRef} data-live-preview="" data-zoom={Math.round(zoom * 100)}>
      <div className="stage" style={stageStyle}>
        {([0, 1] as const).map((slot) => {
          const src = slots[slot];
          if (!src) return null;
          const isFront = front === slot;
          return (
            <iframe
              key={slot}
              ref={(el) => {
                frameRefs.current[slot] = el;
              }}
              src={src}
              title={isFront ? "Live site preview" : "Loading preview"}
              aria-hidden={!isFront || undefined}
              tabIndex={isFront ? undefined : -1}
              className="canvas-frame"
              onLoad={() => onSlotLoad(slot)}
              style={{
                ...iframeStyleBase,
                opacity: isFront && firstLoaded ? 1 : 0,
                pointerEvents: isFront ? "auto" : "none",
                zIndex: isFront ? 2 : 1,
              }}
              sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox"
              referrerPolicy="strict-origin-when-cross-origin"
            />
          );
        })}
        {!firstLoaded && (
          <div className="canvas-wait" aria-live="polite">
            <span className="spinner" />
          </div>
        )}
      </div>
    </div>
  );
}

export function PreviewBrowser({ rt, site, onPoint: _onPoint, onAsk, expanded = false, onExpand }: { rt: ChatRuntime | null; site: string; onPoint: (a: Attachment) => void; onAsk?: (text: string) => void; expanded?: boolean; onExpand?: () => void }) {
  const s = useStore();
  const cloud = useCloud();
  const wsPreview = useWorkspacePreview();
  const activeProjectId = isCloudMode() ? (cloud.activeProjectId ?? "") : "local";
  const expectedSiteKey = `${activeProjectId}:${site}`;
  const autoBuiltRef = useRef<Set<string>>(new Set());
  const [zoom, setZoomState] = useState(() => readZoom(site));
  useEffect(() => setZoomState(readZoom(site)), [site]);
  const setZoom = (z: number) => {
    setZoomState(z);
    saveZoom(site, z);
  };
  const [mode, setMode] = useState<Mode>("browser");
  const [file, setFile] = useState<VisibilityArtifact>("llms.txt");
  const [filesSeen, setFilesSeen] = useState(false);
  const [mobile, setMobile] = useState(false);
  const [point, setPoint] = useState(false);
  const [reload, setReload] = useState(0);
  const [liveDocTitle, setLiveDocTitle] = useState<string | null>(null);
  const [switcher, setSwitcher] = useState<Anchor | null>(null);
  const [linkMenu, setLinkMenu] = useState<(LinkMenu & { tab: string }) | null>(null);
  // The canvases opened beside the main one, and which is in front.
  const [tabs, setTabs] = useState<CanvasTab[]>([]);
  const [active, setActive] = useState(MAIN);
  const ready = s.ready && s.slug === site;
  useEffect(() => {
    setTabs([]);
    setActive(MAIN);
    setLiveDocTitle(null);
  }, [site]);

  // Authoritative per-site static preview hydration: runs on initial boot, site switch, and project switch.
  // Guarantees Canvas ALWAYS loads this site's built static preview (never the parent project's Admin UI).
  useEffect(() => {
    if (!ready || !isWorkspaceAvailable()) return;
    if (isCloudMode() && activeCloudProject()?.status !== "running") return;
    let alive = true;
    void workspaceApi
      .status()
      .then((st) => {
        if (!alive) return;
        setWorkspacePreviewStatus(expectedSiteKey, {
          previewUrl: st.hasPreview && st.previewUrl ? st.previewUrl : null,
          liveUrl: st.liveUrl ?? null,
          published: Boolean(st.published),
          hasUnpublishedCode: Boolean(st.hasUnpublishedCode),
          changedFiles: st.changedFiles ?? [],
        });
        if (st.initialized) {
          void workspaceApi
            .listFiles()
            .then((files) => {
              if (alive) setWorkspaceFiles(expectedSiteKey, files.map((f) => f.path));
            })
            .catch(() => undefined);
        }
        if (st.initialized && !st.hasPreview && !autoBuiltRef.current.has(expectedSiteKey)) {
          autoBuiltRef.current.add(expectedSiteKey);
          void workspaceApi.build("preview").catch(() => undefined);
        }
      })
      .catch(() => {
        if (!alive) return;
        setWorkspacePreviewStatus(expectedSiteKey, { previewUrl: null, liveUrl: null, published: false });
      });
    return () => {
      alive = false;
    };
  }, [ready, activeProjectId, site, expectedSiteKey]);

  const tab = tabs.find((t) => t.id === active) ?? null;
  const front = tab ? tab.id : MAIN;
  const mainView: View = s.ui.view ?? (ready ? viewForPath(s, "/") : { kind: "route", path: "/" });
  const view: View = tab ? tab.view : mainView;
  /** Shows a page in one canvas: the main one through the store (tools and the chat see it), the others here. */
  const showIn = (id: string, v: View) => {
    if (id === MAIN) {
      s.setUi({ view: v });
      rt?.rememberView(v, tabTitle(s, v));
    } else setTabs((all) => all.map((t) => (t.id === id ? { ...t, view: v } : t)));
  };
  const history = useHistory(front, view, (v) => showIn(front, v));

  const show = (v: View) => {
    setMode("browser");
    showIn(front, v);
  };
  const showFile = (f: VisibilityArtifact) => {
    setFile(f);
    setFilesSeen(true);
    setMode("files");
  };
  const pick = (id: string) => {
    setActive(id);
    setMode("browser");
  };
  /** A new canvas on a page: in front, or behind (⌘-click, a middle click), as a browser opens tabs. */
  const openTab = (v: View, toFront = true) => {
    if (tabs.length + 1 >= MAX_CANVASES) {
      store.toast(`Up to ${MAX_CANVASES} canvases at once. Close one to open another.`, "info");
      return;
    }
    const id = `tab-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    setTabs((all) => [...all, { id, view: v, reload: 0 }]);
    if (toFront) pick(id);
  };
  const closeTab = (id: string) => {
    const i = tabs.findIndex((t) => t.id === id);
    if (i < 0) return;
    history.drop(id);
    setTabs((all) => all.filter((t) => t.id !== id));
    // As a browser does: the tab to the right comes to the front, else the one to the left.
    if (active === id) setActive(tabs[i + 1]?.id ?? tabs[i - 1]?.id ?? MAIN);
  };
  const closeFiles = () => {
    setFilesSeen(false);
    if (mode === "files") setMode("browser");
  };

  // Tools drive the main canvas: each tab a tool opens (or a pill focuses) once, brought to the front.
  const seen = useRef<{ rt: ChatRuntime | null; seq: number }>({ rt, seq: rt?.focus?.seq ?? 0 });
  const seq = rt?.focus?.seq ?? 0;
  useEffect(() => {
    if (seen.current.rt !== rt) {
      seen.current = { rt, seq };
      return;
    }
    if (!rt?.focus || seq <= seen.current.seq) return;
    seen.current.seq = seq;
    const t = rt.thread.tabs.find((x) => x.id === rt.focus!.id);
    if (!t) return;
    if (t.kind === "preview") {
      pick(MAIN);
      s.setUi({ view: t.view });
    } else if (t.kind === "diff") setMode("changes");
    else if (t.kind === "visibility") showFile(t.artifact);
    // Publishing and imports wait in their approval cards; the schema stays out of sight.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rt, seq]);
  // A page opened from elsewhere (⌘K, a link in the chat) is shown in the main canvas, brought to the front.
  const mainWhere = viewKey(s.ui.view);
  const lastWhere = useRef(mainWhere);
  useEffect(() => {
    if (mainWhere === lastWhere.current) return;
    lastWhere.current = mainWhere;
    pick(MAIN);
  }, [mainWhere]);
  // The language shown follows the page in front: a French page (a link, a tool, the route switcher) shows the French site.
  const where = `${front}|${viewKey(view)}`;
  useEffect(() => {
    if (store.multilingual && store.ready) store.setViewLocale(localeOfView(store, view));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [where, s.ready]);
  // A chat that read a file offers Files from then on.
  useEffect(() => {
    if (rt?.thread.tabs.some((t) => t.kind === "visibility")) setFilesSeen(true);
  }, [rt, rt?.thread.tabs]);

  useEffect(() => {
    if (!point) return;
    const off = (ev: KeyboardEvent) => {
      if (ev.key === "Escape" && !document.querySelector(".popover, .modal")) setPoint(false);
    };
    window.addEventListener("keydown", off);
    return () => window.removeEventListener("keydown", off);
  }, [point]);
  useEffect(() => {
    if (mode !== "browser") setPoint(false);
  }, [mode]);
  useEffect(() => setPoint(false), [front]);

  if (!ready)
    return (
      <section className="browser" aria-label="Canvas" data-browser="">
        <div className="browser-tabs" />
        <div className="browser-chrome" />
        <div className="browser-stage">
          <Loading />
        </div>
      </section>
    );

  const path = pathOfView(s, view);
  const matchesSite = wsPreview.siteKey === expectedSiteKey;
  const previewBase = isCloudMode()
    ? matchesSite
      ? wsPreview.previewUrl || (wsPreview.published ? wsPreview.liveUrl : null)
      : null
    : wsPreview.previewUrl || s.config.previewUrl || (s.site?.baseUrl && /^https?:\/\//i.test(s.site.baseUrl) ? s.site.baseUrl.replace(/\/+$/, "") : null);
  const waitingForStaticPreview = isCloudMode() && !previewBase && (wsPreview.building || !matchesSite);
  const live = Boolean(previewBase);
  const codePending = isWorkspaceAvailable() && wsPreview.hasUnpublishedCode;
  const changes = s.pending.length + (codePending ? 1 : 0);
  const dark = s.ui.canvasTheme === "dark";
  const publicLiveBase = liveBaseOf(s, wsPreview, expectedSiteKey);
  const liveHref = publicLiveBase ? `${publicLiveBase}${path}` : previewBase ? `${previewBase}${path}` : null;
  const pageTitle = mode === "files" ? file : (path === "/" ? tabTitle(s, view) : liveDocTitle || tabTitle(s, view));
  const canvases: CanvasTab[] = [{ id: MAIN, view: mainView, reload }, ...tabs];
  const onCanvas = mode === "browser";

  const reloadPage = () => {
    setMode("browser");
    if (tab) setTabs((all) => all.map((t) => (t.id === tab.id ? { ...t, reload: t.reload + 1 } : t)));
    else setReload((n) => n + 1);
  };
  // ⌘− ⌘= ⌘0 with the focus on the canvas, or in the page (the canvas sends them up): zoom, as a
  // browser does.
  const onKeys = (e: React.KeyboardEvent) => {
    if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
    const next = e.key === "-" || e.key === "_" ? zoomStep(zoom, -1) : e.key === "=" || e.key === "+" ? zoomStep(zoom, 1) : e.key === "0" ? 1 : null;
    if (next === null) return;
    e.preventDefault();
    setZoom(next);
  };
  // A link to one of the site's files (llms.txt, rss.xml…) opens it in Files; a page, in its canvas or a new one.
  const fileOf = (v: View) => (v.kind === "route" ? ARTIFACTS.find((f) => v.path === `/${f}`) : undefined);
  const navigateFrom = (id: string) => (v: View, o?: { newTab?: boolean }) => {
    const f = fileOf(v);
    if (f) showFile(f);
    else if (o?.newTab) openTab(v, false);
    else showIn(id, v);
  };

  return (
    <section className={cx("browser", expanded && "expanded")} aria-label="Canvas" data-browser={mode} data-preview-mode={live ? "canvas" : "fallback"} data-canvases={canvases.length} onKeyDown={onKeys}>
      {/* Row one, level with the chat's head: the canvases (and Files) at the left; who else is here, Expand, Changes and Publish at the right. */}
      <div className="browser-tabs">
        <div className="view-switch canvas-tabs" role="tablist" aria-label="Canvases">
          <button type="button" role="tab" aria-selected={onCanvas && !tab} className={cx(onCanvas && !tab && "on")} onClick={() => pick(MAIN)} data-tip={`Canvas · ${tabTitle(s, mainView)}`} data-browser-view="browser" data-canvas-tab={MAIN}>
            <Icon name="layers" size={16} />
            Canvas
          </button>
          {tabs.map((t) => {
            const on = onCanvas && tab?.id === t.id;
            const title = tabTitle(s, t.view);
            return (
              <div
                key={t.id}
                className={cx("canvas-tab", on && "on")}
                onAuxClick={(e) => {
                  if (e.button !== 1) return;
                  e.preventDefault();
                  closeTab(t.id);
                }}
              >
                <button type="button" role="tab" aria-selected={on} className={cx(on && "on")} onClick={() => pick(t.id)} data-tip={`${title} · ${pathOfView(s, t.view)}`} data-canvas-tab={t.id}>
                  <Icon name="file" size={14} />
                  <span className="tab-title">{title}</span>
                </button>
                <button type="button" className="tab-close" aria-label={`Close ${title}`} onClick={() => closeTab(t.id)} data-close-canvas={t.id}>
                  <Icon name="x" size={12} />
                </button>
              </div>
            );
          })}
          {(filesSeen || mode === "files") && (
            <div className={cx("canvas-tab", mode === "files" && "on")}>
              <button type="button" role="tab" aria-selected={mode === "files"} className={cx(mode === "files" && "on")} onClick={() => showFile(file)} data-browser-view="files">
                <Icon name="file" size={14} />
                <span className="tab-title">Files</span>
              </button>
              <button type="button" className="tab-close" aria-label="Close Files" onClick={closeFiles} data-close-files="">
                <Icon name="x" size={12} />
              </button>
            </div>
          )}
        </div>
        <button type="button" className="chrome-btn new-canvas" aria-label="New canvas" data-tip="New canvas" onClick={() => openTab(viewForPath(s, s.localePath(s.viewLocale, "/")))} data-new-canvas="">
          <Icon name="plus" size={16} />
        </button>
        <span className="fill" />
        <Presence view={view} />
        {onExpand && (
          <button type="button" className={cx("chrome-btn", expanded && "on")} aria-pressed={expanded} aria-label={expanded ? "Show the chat" : "Expand the canvas"} data-tip={expanded ? "Show the chat" : "Expand"} data-tip-kbd={expanded ? "Esc" : undefined} onClick={onExpand} data-expand-browser={expanded ? "on" : "off"}>
            <Icon name={expanded ? "shrink" : "expand"} size={16} />
          </button>
        )}
        <button
          type="button"
          aria-pressed={mode === "changes"}
          className={cx("chrome-btn", "changes-btn", mode === "changes" && "on")}
          onClick={() => setMode(mode === "changes" ? "browser" : "changes")}
          aria-label={changes > 0 ? `Changes: ${changes} not published yet` : "Changes"}
          data-tip={mode === "changes" ? "Back to the canvas" : "Changes"}
          data-browser-view="changes"
          data-changes-dot={changes > 0 ? "" : undefined}
        >
          <Icon name="history" size={16} />
          {changes > 0 && <span className="draft-dot changes-dot" aria-hidden="true" />}
        </button>
        <PublishPill />
      </div>
      {/* Row two: where (Back, Forward, Reload, the address with Open live in it), then how the page shows. */}
      <div className="browser-chrome">
        <div className="chrome-nav">
          <button type="button" className="chrome-btn" onClick={history.back} disabled={!history.canBack || !onCanvas} data-tip="Back" aria-label="Back" data-browser-back="">
            <Icon name="arrow-left" size={16} />
          </button>
          <button type="button" className="chrome-btn" onClick={history.forward} disabled={!history.canForward || !onCanvas} data-tip="Forward" aria-label="Forward" data-browser-forward="">
            <Icon name="arrow-right" size={16} />
          </button>
          <button type="button" className="chrome-btn" onClick={reloadPage} data-tip="Reload" aria-label="Reload" data-browser-reload="">
            <Icon name="refresh" size={16} />
          </button>
        </div>
        <div className={cx("address-field", switcher && "open", liveHref && "with-open")}>
          <button
            type="button"
            className="address"
            onClick={(e) => {
              // The whole bar (with its Open live button), so the list lines up with it.
              const r = (e.currentTarget.parentElement ?? e.currentTarget).getBoundingClientRect();
              setSwitcher({ x: r.left, y: r.top, w: r.width, h: r.height });
            }}
            aria-haspopup="listbox"
            aria-expanded={Boolean(switcher)}
            aria-label={`Page: ${pageTitle}${mode === "files" ? "" : ` (${path})`} — go to a page of the site`}
            data-address={path}
          >
            <span className="address-title">{pageTitle}</span>
            {mode !== "files" && path !== "/" && <span className="address-path">{path}</span>}
            {mode !== "files" && s.pending.some((p) => viewKey(view) === `${view.kind}:${p.entry.id}`) && <span className="draft-dot" data-tip="Unpublished changes" aria-label="Unpublished changes" />}
            <Icon name="chevron-down" size={12} className="address-chev" />
          </button>
          {liveHref && (
            <a className="address-open" href={liveHref} target="_blank" rel="noopener" aria-label="Open the live page in a new tab" data-tip="Open live" data-open-live="">
              <Icon name="external" size={14} />
            </a>
          )}
        </div>
        <div className="chrome-tools">
          {onCanvas && <LanguageSwitch view={view} onShow={show} />}
          <DeviceMenu mobile={mobile} onChange={setMobile} />
          <MoreMenu
            zoom={zoom}
            onZoom={setZoom}
            dark={dark}
            onTheme={(d) => s.setUi({ canvasTheme: d ? "dark" : "light" })}
            liveHref={liveHref}
            onReload={reloadPage}
            onExport={
              isWorkspaceAvailable()
                ? () => {
                    void workspaceApi
                      .downloadExportZip(s.slug || "site")
                      .then((name) => store.toast(`Exported ${name}`, "success"))
                      .catch((err) => store.toast(err instanceof Error ? err.message : "Export failed.", "error"));
                  }
                : undefined
            }
          />
        </div>
      </div>
      <div className={cx("browser-stage", mobile && "device-mobile")} data-device-frame={mobile ? "mobile" : "desktop"} data-site-theme={dark ? "dark" : "light"}>
        <div className={cx("browser-page", !onCanvas && "behind")} aria-hidden={!onCanvas || undefined}>
          {waitingForStaticPreview ? (
            <Loading />
          ) : live && previewBase ? (
            // Direct interactive live preview of the real built static site (no canvas bridge required).
            canvases.map((t) => {
              const on = t.id === front;
              return (
                <div key={`${site}:${t.id}`} className={cx("page-tab", !on && "behind")} aria-hidden={!on || undefined} inert={!on || undefined} data-canvas-page={t.id}>
                  <LiveSiteFrame
                    baseUrl={previewBase}
                    path={pathOfView(s, t.view)}
                    revision={wsPreview.revision + t.reload}
                    device={mobile ? PHONE.w : "fill"}
                    zoom={zoom}
                    theme={s.ui.canvasTheme}
                    onPathChange={(nextPath, docTitle) => {
                      if (!on) return;
                      if (docTitle) setLiveDocTitle(docTitle);
                      const curPath = pathOfView(s, t.view).replace(/\/+$/, "") || "/";
                      if (nextPath !== curPath) {
                        showIn(t.id, viewForPath(s, nextPath));
                      }
                    }}
                    onZoomKey={(key) => {
                      const next = key === "-" || key === "_" ? zoomStep(zoom, -1) : key === "=" || key === "+" ? zoomStep(zoom, 1) : key === "0" ? 1 : null;
                      if (next !== null) setZoom(next);
                    }}
                  />
                </div>
              );
            })
          ) : (
            <div className="fallback-frame" key={`${front}:${tab ? tab.reload : reload}`}>
              <div className="fallback-scroll" style={zoom === 1 ? undefined : { zoom }} data-zoom={Math.round(zoom * 100)}>
                <SitePreview view={view} dark={dark} onNavigate={navigateFrom(front)} />
              </div>
            </div>
          )}
          {s.multilingual && view.kind !== "route" && s.get(view.id) && localeOfView(s, view) !== s.viewLocale && <MissingTranslation view={view} onShow={show} onAsk={onAsk} />}
        </div>
        {mode === "changes" && <ChangesView rt={rt} onShow={show} entryId={view.kind === "route" ? null : view.id} />}
        {mode === "files" && (
          <div className="browser-scroll" data-files={file}>
            <div className="files">
              <ArtifactPreview key={file} site={site} initial={file} maxHeight={4000} />
            </div>
          </div>
        )}
      </div>
      {switcher && <RouteSwitcher anchor={switcher} current={view} onClose={() => setSwitcher(null)} onPick={show} onNewTab={(v) => openTab(v)} onFile={showFile} />}
      {linkMenu && (
        <LinkMenuPopover
          menu={linkMenu}
          onClose={() => setLinkMenu(null)}
          onOpen={(v) => {
            const f = fileOf(v);
            if (f) return showFile(f);
            setMode("browser");
            showIn(linkMenu.tab, v);
          }}
          onNewTab={(v) => {
            const f = fileOf(v);
            if (f) showFile(f);
            else openTab(v);
          }}
        />
      )}
    </section>
  );
}
