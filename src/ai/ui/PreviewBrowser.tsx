/**
 * The canvas: the site itself, live, beside the chat, with browser navigation controls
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
import { flushSync } from "react-dom";
import { frameOf, PHONE, ZOOMS, zoomStep, type LinkMenu } from "../../canvas/Canvas";
import { activeCloudProject, cloudState, isCloudMode, useCloud } from "../../lib/cloud";
import { mediaSrc } from "../../lib/api";
import { variantsOf } from "../../lib/blocks";
import { variantFields } from "../../lib/model";
import { isObject } from "../../lib/patch";
import { localeOfView, pageOf, siteHref, siteRoutes, viewForPath, viewKey } from "../../lib/routes";
import { formatShortcut, isCommandMod } from "../../lib/shortcuts";
import { store, useStore, type Store, type View } from "../../lib/store";
import { asThemePair, parseColor, toHex } from "../../lib/theme";
import type { Data, Field, VisibilityArtifact } from "../../lib/types";
import { isCloudRebuildNeeded, isWorkspaceAvailable, isWorkspaceForSite, setWorkspaceFiles, setWorkspacePreviewStatus, useWorkspacePreview, workspaceApi, type WorkspacePreviewState } from "../../lib/workspace";
import { ARTIFACTS, ArtifactPreview } from "../../pages/settings/Visibility";
import { Button, FieldShell, MenuButton, Modal, Popover, Segmented, Skeleton, cx, useCopied } from "../../ui/controls";
import { noteAdmin } from "../../canvas/admin";
import { pageAction, type PageKey } from "../../canvas/pageKeys";
import { MAIN, leftItsUrl, pathOnSite, tabHref, tabUrl, updateCanvasTabs, useCanvasTabs, viewIdFor, type CanvasTab } from "../../canvas/tabs";
import { adminAddress, saveAdminAddress } from "../../lib/admin";
import { Avatar } from "../../ui/Avatar";
import { Icon } from "../../ui/Icon";
import { languageOption } from "../../ui/languages";
import { Select } from "../../ui/Select";
import { languageLabel } from "../../shell/LocaleTag";
import { canvasApi, devServer, focusStudio, hasDevServer, hasNativeCanvas, isViewOpen, keepViews, notifyCanvasNavigate, onDesktopEvent, onReloadCanvases, registerCanvasController, reloadCanvases, setViewFailure, useCanvasState, useDevServer, viewFailure, type DevStatus, type PickedElement } from "../../desktop/browser";
import type { ChatRuntime } from "../runtime";
import type { ToolImage, Attachment } from "../types";
import { ChangesView } from "./Changes";
import { ImageAnnotatorModal } from "./ImageAnnotatorModal";
import { Markdown, splitFrontmatter } from "./Markdown";
import { NativeCanvas } from "./NativeCanvas";
import { CloudPill } from "../../desktop/CloudPill";
import { isLocalCore } from "../../desktop/desktop";
import "../../styles/browser.css";
import "../../styles/languages.css";
import { scaled } from "../../ui/scale";

type Mode = "browser" | "changes" | "files";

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

// The address bar ------------------------------------------------------------------------------------------

/** A web address typed without its scheme: a domain (example.com, docs.example.com/guide) or localhost. */
const BARE_ADDRESS = /^(localhost|127\.0\.0\.1|\[::1\]|[\w-]+(\.[\w-]+)+)(:\d+)?([/?#]\S*)?$/i;

/**
 * The address bar: an input, as a browser's. It shows where the canvas in front is (the page's path
 * on the site, the address elsewhere); type a path of the site or any web address and press Return.
 * Esc puts back what it showed.
 */
function AddressBar({ shown, full, address, draft, liveHref, focusKey, onGo }: { shown: string; full: string; address: string; draft: boolean; liveHref: string | null; focusKey: number; onGo: (address: string) => void }) {
  const form = useRef<HTMLFormElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [text, setText] = useState<string | null>(null);
  const editing = text !== null;
  useEffect(() => {
    if (!focusKey) return;
    input.current?.focus();
    input.current?.select();
  }, [focusKey]);
  // Exit address editing and re-center immediately on any outside click — including into
  // non-focusable chrome areas or into the native macOS Canvas WKWebView.
  useEffect(() => {
    if (!editing) return;
    const exit = () => {
      setText(null);
      input.current?.blur();
    };
    const onDown = (e: PointerEvent) => {
      if (form.current && e.target instanceof Node && form.current.contains(e.target)) return;
      exit();
    };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("blur", exit);
    const off = hasNativeCanvas()
      ? onDesktopEvent((e) => {
          if (e.type === "page-focus") exit();
        })
      : null;
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("blur", exit);
      off?.();
    };
  }, [editing]);
  return (
    <form
      ref={form}
      className={cx("address-field", liveHref && "with-open", editing && "editing")}
      onSubmit={(e) => {
        e.preventDefault();
        const t = (text ?? full).trim();
        if (!t) return;
        setText(null);
        input.current?.blur();
        onGo(t);
      }}
      data-address-bar=""
    >
      <input
        ref={input}
        className="address-input"
        value={text ?? shown}
        onChange={(e) => setText(e.target.value)}
        onFocus={(e) => {
          if (text !== null) return;
          const el = e.currentTarget;
          flushSync(() => setText(full));
          el.select();
          // A click puts its caret in after this: select again, unless typing has begun.
          requestAnimationFrame(() => {
            if (document.activeElement === el && el.value === full) el.select();
          });
        }}
        onBlur={() => setText(null)}
        onKeyDown={(e) => {
          if (e.key !== "Escape") return;
          e.preventDefault();
          e.stopPropagation();
          setText(null);
          e.currentTarget.blur();
        }}
        placeholder="Type a path or a web address"
        aria-label="Address"
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        autoComplete="off"
        enterKeyHint="go"
        data-address={address}
      />
      {draft && !editing && <span className="draft-dot" data-tip="Unpublished changes" aria-label="Unpublished changes" />}
      {liveHref && (
        <a className="address-open" href={liveHref} target="_blank" rel="noopener" aria-label="Open the live page in a new tab" data-tip="Open live" data-open-live="">
          <Icon name="external" size={14} />
        </a>
      )}
    </form>
  );
}

/** True when an address names a local Markdown file (not an http(s) URL). */
export function isMarkdownDocPath(raw: string): boolean {
  const t = raw.trim();
  if (!t || /^https?:\/\//i.test(t)) return false;
  return /\.(md|markdown)$/i.test(t.replace(/[?#].*$/, ""));
}

/**
 * Resolves a typed Canvas address to a workspace Markdown path when applicable:
 * - explicit `.md`/`.markdown` path (e.g. `src/docs/content-calendar.md`, `/README.md`)
 * - exact match or unique basename match in `workspaceFiles` (e.g. `content-calendar.md`)
 */
export function resolveMarkdownPath(typed: string, workspaceFiles: string[]): string | null {
  const t = typed.trim();
  if (!t || /^https?:\/\//i.test(t)) return null;
  const clean = t.replace(/[?#].*$/, "").replace(/^\/+/, "");
  if (!clean) return null;
  const mdFiles = workspaceFiles.filter((f) => /\.(md|markdown)$/i.test(f));
  const exact = mdFiles.find((f) => f === clean || f.toLowerCase() === clean.toLowerCase());
  if (exact) return exact;
  if (isMarkdownDocPath(clean)) {
    // Only fall back to basename matching when the user typed a bare filename (no subfolder).
    if (!clean.includes("/")) {
      const base = clean.toLowerCase();
      const byBase = mdFiles.find((f) => f.split("/").pop()?.toLowerCase() === base);
      if (byBase) return byBase;
    }
    return clean;
  }
  return null;
}

const mdTitleOf = (path: string) => path.split("/").pop() || path;

/** Full rendered Markdown preview (with Source toggle & copy) inside a Canvas tab. Follows Studio's active light/dark theme tokens. */
function MarkdownFileView({ path, reloadKey, zoom, active = true }: { path: string; reloadKey: number; zoom: number; active?: boolean }) {
  const [content, setContent] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [viewMode, setViewMode] = useState<"preview" | "source">("preview");
  const [copied, copy] = useCopied();
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    void workspaceApi
      .readFileRaw(path)
      .then((res) => {
        if (!alive) return;
        setContent(res.content);
        setLoading(false);
      })
      .catch((err) => {
        if (!alive) return;
        setContent(null);
        setError(err instanceof Error ? err.message : `Could not read ${path}.`);
        setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [path, reloadKey, retry]);

  // Support ⌘R / Ctrl+R while reading a Markdown document even when focus is inside the article.
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (!isCommandMod(e) || e.altKey || e.shiftKey || e.defaultPrevented) return;
      if (e.key.toLowerCase() !== "r") return;
      if (document.querySelector(".modal-backdrop")) return;
      e.preventDefault();
      setRetry((n) => n + 1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active]);

  const parsed = useMemo(() => splitFrontmatter(content ?? ""), [content]);

  return (
    <div className="md-doc" data-md-doc={path}>
      <div className="md-doc-bar">
        <div className="md-doc-path mono" data-tip={path} data-tip-overflow="span">
          <Icon name="file" size={14} />
          <span>{path}</span>
        </div>
        <div className="md-doc-actions">
          <Segmented
            label="Show as"
            value={viewMode}
            onChange={setViewMode}
            options={[
              { value: "preview", label: "Preview" },
              { value: "source", label: "Source" },
            ]}
          />
          {content !== null && (
            <Button kind="outline" icon={copied ? "check" : "copy"} onClick={() => copy(content)} data-md-copy="">
              {copied ? "Copied" : "Copy"}
            </Button>
          )}
        </div>
      </div>
      <div className="md-doc-scroll">
        {loading && content === null ? (
          <Skeleton rows={6} />
        ) : error ? (
          <div className="md-doc-error" role="alert">
            <Icon name="warning" size={18} />
            <p>{error}</p>
            <Button kind="outline" onClick={() => setRetry((n) => n + 1)}>
              Try again
            </Button>
          </div>
        ) : viewMode === "source" ? (
          <pre className="md-doc-source mono" style={zoom === 1 ? undefined : { zoom }}>
            <code>{content}</code>
          </pre>
        ) : (
          <article className="md-doc-article" style={zoom === 1 ? undefined : { zoom }}>
            {parsed.meta.length > 0 && (
              <dl className="md-doc-meta" data-md-meta="">
                {parsed.meta.map(([k, v]) => (
                  <div key={k} className="md-doc-meta-item">
                    <dt>{k}</dt>
                    <dd>{v}</dd>
                  </div>
                ))}
              </dl>
            )}
            {parsed.body.trim() ? <Markdown text={parsed.body} className="md-doc-body" headingOffset={0} /> : <p className="md-doc-empty">This Markdown file is empty.</p>}
          </article>
        )}
      </div>
    </div>
  );
}

/** A new canvas, before it goes anywhere: the site's pages, Markdown docs and files to start from (the address bar has the focus). */
function NewTabPage({ onOpen, expectedSiteKey }: { onOpen: (address: string) => void; expectedSiteKey: string }) {
  const s = useStore();
  const wsPreview = useWorkspacePreview();
  const routes = useMemo(() => siteRoutes(s), [s, s.getTick()]); // eslint-disable-line react-hooks/exhaustive-deps
  const [liveMdFiles, setLiveMdFiles] = useState<string[] | null>(null);

  useEffect(() => {
    if (!isWorkspaceAvailable()) return;
    let alive = true;
    void workspaceApi
      .listFiles()
      .then((files) => {
        if (!alive) return;
        const paths = files.map((f) => f.path);
        setWorkspaceFiles(expectedSiteKey, paths);
        setLiveMdFiles(paths.filter((p) => /\.(md|markdown)$/i.test(p)));
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [expectedSiteKey, wsPreview.revision]);

  const mdFiles = useMemo(() => {
    const src = liveMdFiles ?? (wsPreview.siteKey === expectedSiteKey ? wsPreview.files : []).filter((p) => /\.(md|markdown)$/i.test(p));
    return [...src].sort((a, b) => a.localeCompare(b));
  }, [expectedSiteKey, liveMdFiles, wsPreview.files, wsPreview.siteKey]);

  let group = "";
  return (
    <div className="new-tab" data-new-tab="">
      <div className="new-tab-list">
        {routes.map((o) => {
          const head = o.group !== group ? o.group : null;
          group = o.group;
          return (
            <div key={o.key} role="presentation">
              {head && <p className="menu-label">{head}</p>}
              <button type="button" className="new-tab-row" onClick={() => onOpen(o.path)} data-new-tab-page={o.path}>
                <span className="new-tab-label">{o.label}</span>
                <span className="new-tab-path mono">{o.path}</span>
                {o.draft && <span className="draft-dot" data-tip="Unpublished changes" aria-label="Unpublished changes" />}
              </button>
            </div>
          );
        })}
        {mdFiles.length > 0 && (
          <>
            <p className="menu-label" data-tip="Saved locally in this site folder (not in the CMS)">
              Local documents
            </p>
            {mdFiles.map((f) => (
              <button key={f} type="button" className="new-tab-row" onClick={() => onOpen(f)} data-new-tab-doc={f}>
                <span className="new-tab-label">{mdTitleOf(f)}</span>
                <span className="new-tab-path mono">{f}</span>
              </button>
            ))}
          </>
        )}
        <p className="menu-label">Files</p>
        {ARTIFACTS.map((f) => (
          <button key={f} type="button" className="new-tab-row" onClick={() => onOpen(`/${f}`)} data-new-tab-page={`/${f}`}>
            <span className="new-tab-label">{f}</span>
            <span className="new-tab-path mono">/{f}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

/** A canvas tab: its page's own title in the browser, else the page's name in Studio. Hovering it
 * names the page only when the title is cut short (never its path). */
function CanvasTabButton({ viewId, fallback, blank, doc, ...props }: { viewId: string | null; fallback: string; blank?: boolean; doc?: boolean } & React.ButtonHTMLAttributes<HTMLButtonElement> & Record<`data-${string}`, string | undefined>) {
  const st = useCanvasState(viewId);
  const title = blank ? "New tab" : doc ? fallback : st?.title || fallback;
  return (
    <button type="button" role="tab" {...props} data-tip={title} data-tip-overflow=".tab-title">
      <Icon name={doc ? "file" : "globe"} size={14} />
      <span className="tab-title">{title}</span>
    </button>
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
    return { ...o, meta: l === s.defaultLocale ? `${l}, default` : l };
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
          <Button kind="primary" icon="sparkle" onClick={() => onAsk(`Translate ${name} into ${language}`)} data-translate-ask={locale}>
            Translate
          </Button>
        )}
        {home && home !== e?.id && (
          <Button kind="outline" onClick={() => onShow({ kind: "page", id: home })} data-translation-home={locale}>
            {language} home page
          </Button>
        )}
      </div>
    </div>
  );
}

// The browser -------------------------------------------------------------------------------------------

export function PublishPill() {
  const s = useStore();
  const wsPreview = useWorkspacePreview();
  const n = s.changes.length;
  const matchesSite = isWorkspaceForSite(wsPreview, s.slug);
  const codePending = isWorkspaceAvailable() && matchesSite && wsPreview.hasUnpublishedCode;
  const rebuildPending = isWorkspaceAvailable() && isCloudRebuildNeeded(wsPreview, s.slug);
  const total = n + (codePending ? 1 : 0) + (rebuildPending ? 1 : 0);
  const building = (matchesSite && wsPreview.building) || Boolean(s.build.waitingSince && s.canvas.capabilities.buildInfo);
  if (building)
    return (
      <span className="live-pill" role="status" data-publish-pill="publishing">
        <span className="spinner" /> {matchesSite && wsPreview.building ? "Building…" : "Publishing…"}
      </span>
    );
  if (total > 0 && s.allows("entries.publish"))
    return (
      <button
        type="button"
        className="publish-pill"
        onClick={() => s.setUi({ publishOpen: true })}
        data-tip={rebuildPending && n === 0 && !codePending ? "Site settings changed. Publish to apply them." : "Review and publish"}
        data-tip-kbd="⌘P"
        data-publish-pill={rebuildPending && n === 0 && !codePending ? "rebuild" : "drafts"}
      >
        Publish <span className="pill-count num">{total}</span>
      </button>
    );
  if (total > 0)
    return (
      <span className="live-pill" data-publish-pill={rebuildPending && n === 0 && !codePending ? "rebuild" : "drafts"}>
        <span className="draft-dot" aria-hidden="true" />{" "}
        {rebuildPending && n === 0 && !codePending ? "Settings not live yet" : `${total} ${total === 1 ? "draft" : "drafts"}`}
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
  const btn = useRef<HTMLButtonElement>(null);
  const options = [
    { id: "desktop", mobile: false, label: "Desktop", meta: "Fills the pane", icon: "desktop" },
    { id: "mobile", mobile: true, label: "Mobile", meta: `${PHONE.w} × ${PHONE.h}`, icon: "phone" },
  ];
  return (
    <>
      <button ref={btn} type="button" className={cx("chrome-btn", at && "on")} aria-haspopup="menu" aria-expanded={Boolean(at)} aria-label={`Viewport: ${mobile ? "Mobile" : "Desktop"}`} data-tip="Viewport" onClick={(e) => setAt(at ? null : e.currentTarget.getBoundingClientRect())} data-device-menu={mobile ? "mobile" : "desktop"}>
        <Icon name={mobile ? "phone" : "desktop"} size={16} />
      </button>
      {at && (
        <Popover anchor={{ x: at.left, y: at.top, w: at.width, h: at.height }} onClose={() => setAt(null)} within={btn} placement="bottom-end" className="menu" width={scaled(220)} label="Viewport">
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
function MoreMenu({ zoom, onZoom, dark, onTheme, liveHref, onReload, onExport, onInspect, onRestartDev }: { zoom: number; onZoom: (z: number) => void; dark: boolean; onTheme: (dark: boolean) => void; liveHref: string | null; onReload: () => void; onExport?: () => void; onInspect?: () => void; onRestartDev?: () => void }) {
  const [at, setAt] = useState<DOMRect | null>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const close = () => setAt(null);
  return (
    <>
      <button ref={btn} type="button" className={cx("chrome-btn", at && "on")} aria-haspopup="menu" aria-expanded={Boolean(at)} aria-label="More" data-tip="More" onClick={(e) => setAt(at ? null : e.currentTarget.getBoundingClientRect())} data-browser-more="">
        <Icon name="more" size={16} />
      </button>
      {at && (
        <Popover anchor={{ x: at.left, y: at.top, w: at.width, h: at.height }} onClose={close} within={btn} placement="bottom-end" className="menu browser-menu" width={scaled(240)} label="Canvas">
          <div className="menu-zoom" role="group" aria-label="Zoom" data-zoom={Math.round(zoom * 100)}>
            <Icon name="zoom" size={16} />
            <span>Zoom</span>
            <button type="button" className="zoom-btn" onClick={() => onZoom(zoomStep(zoom, -1))} disabled={zoom <= ZOOMS[0]!} aria-label={`Zoom out (${formatShortcut("⌘−")})`} data-tip="Zoom out" data-tip-kbd="⌘−" data-zoom-out="" autoFocus>
              <Icon name="minus" size={14} />
            </button>
            <button type="button" className="zoom-pct num" onClick={() => onZoom(1)} aria-label={`Zoom ${zoomLabel(zoom)}: reset to 100% (${formatShortcut("⌘0")})`} data-tip="Reset to 100%" data-tip-kbd="⌘0" data-zoom-reset="">
              {zoomLabel(zoom)}
            </button>
            <button type="button" className="zoom-btn" onClick={() => onZoom(zoomStep(zoom, 1))} disabled={zoom >= ZOOMS[ZOOMS.length - 1]!} aria-label={`Zoom in (${formatShortcut("⌘=")})`} data-tip="Zoom in" data-tip-kbd="⌘=" data-zoom-in="">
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
              <span>Open live site</span>
              <Icon name="external" size={14} className="menu-chevron" />
            </a>
          ) : (
            <button type="button" className="menu-item" disabled>
              <Icon name="globe" size={16} />
              <span>Open live site</span>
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
          {(onInspect || onRestartDev) && <div className="menu-sep" />}
          {onInspect && (
            <button
              type="button"
              className="menu-item"
              onClick={() => {
                close();
                onInspect();
              }}
              data-inspect-menu=""
            >
              <Icon name="code" size={16} />
              <span>Inspect</span>
            </button>
          )}
          {onRestartDev && (
            <button
              type="button"
              className="menu-item"
              onClick={() => {
                close();
                onRestartDev();
              }}
              data-restart-dev=""
            >
              <Icon name="server" size={16} />
              <span>Restart preview</span>
            </button>
          )}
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
                <span>Download site code</span>
              </button>
            </>
          )}
        </Popover>
      )}
    </>
  );
}

/** The most canvases open at once, the main one included: each is the whole site, live. */
const MAX_CANVASES = 6;

/** Where the admin is, asked once when Studio cannot find it (a Core whose admin runs elsewhere). */
function AdminAddressDialog({ onClose, onSaved }: { onClose: () => void; onSaved: (url: string) => void }) {
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      onSaved(await saveAdminAddress(url));
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : "Give an address like http://localhost:5191.");
      setBusy(false);
    }
  };
  return (
    <Modal
      title="Where is your admin?"
      onClose={onClose}
      width={440}
      footer={
        <>
          <Button kind="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button kind="primary" type="submit" form="admin-address" disabled={busy || !url.trim()} data-admin-address-save="">
            Open admin
          </Button>
        </>
      }
    >
      <form id="admin-address" className="form" onSubmit={save}>
        <p className="muted" style={{ margin: "0 0 12px" }}>
          This Core's admin runs at its own address. Studio remembers it for this connection.
        </p>
        <FieldShell label="Admin address" htmlFor="admin-address-url" error={error ?? undefined}>
          <input id="admin-address-url" className="input mono" placeholder="http://localhost:5191" value={url} onChange={(e) => setUrl(e.target.value)} autoFocus data-admin-address="" />
        </FieldShell>
      </form>
    </Modal>
  );
}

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
    <Popover anchor={{ x: menu.x, y: menu.y, w: 0, h: 0 }} onClose={onClose} placement="bottom-start" className="menu link-menu" width={scaled(232)} label="Link">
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

/** True when a candidate iframe preview URL shares Studio's own origin (preventing recursive embedding). */
export function isSameStudioOrigin(url: string | null | undefined, studioOrigin = globalThis.location?.origin): boolean {
  if (!url || !studioOrigin || studioOrigin === "null") return false;
  try {
    return new URL(url).origin === studioOrigin;
  } catch {
    return false;
  }
}

/**
 * Synchronously consumes an active Point-to-Ask gate before any async work runs, so rapid
 * duplicate `"point"` events arriving before React re-renders cannot pass twice.
 */
export function consumePointPick(gate: { point: boolean }, onAccepted: () => void): boolean {
  if (!gate.point) return false;
  gate.point = false;
  onAccepted();
  return true;
}

/**
 * Double-buffered live site preview: uses the exact ResizeObserver + frameOf + .stage geometry
 * so Desktop fills the pane cleanly with crisp reflowing zoom, Mobile sits centered and auto-scaled
 * inside a phone bezel, background rebuilds NEVER blank the viewport (preserving scroll position
 * and cross-fading smoothly once fonts & paint are ready), internal link clicks sync the Canvas
 * page switcher/history, and Light/Dark toggles apply live with zero reload.
 */
export function LiveSiteFrame({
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
  if (isSameStudioOrigin(cleanBase)) return null;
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

/** What the page in front does that Studio follows (the desktop app's native views). */
interface Native {
  on: boolean;
  view: string;
  point: boolean;
  mobile: boolean;
  follow: (url: string) => void;
  open: (url: string) => void;
  key: (e: PageKey) => void;
  picked: (info: PickedElement) => void;
  reveal: () => void;
}

const clipText = (t: string, n: number) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);

/** The page's picture with what the person drew on it. */
async function drawnPicture(view: string, info: PickedElement): Promise<ToolImage | null> {
  if (!info.strokes?.length || !info.viewport?.width) return null;
  const shot = await canvasApi.screenshot(view);
  const img = new Image();
  img.src = `data:${shot.mediaType};base64,${shot.data}`;
  await img.decode();
  const canvas = document.createElement("canvas");
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.drawImage(img, 0, 0);
  const scale = canvas.width / info.viewport.width;
  ctx.scale(scale, scale);
  ctx.strokeStyle = "#237ee4";
  ctx.lineWidth = 3;
  ctx.lineCap = ctx.lineJoin = "round";
  for (const pts of info.strokes) {
    ctx.beginPath();
    pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    // A dot is a line of one point.
    if (pts.length === 1) ctx.lineTo(pts[0]![0] + 0.1, pts[0]![1]);
    ctx.stroke();
  }
  const data = canvas.toDataURL("image/jpeg", 0.84).split(",")[1];
  return data ? { mediaType: "image/jpeg", data } : null;
}

/** A "Point to ask" pick, as the chat attaches it: what the model is told about the element, and what was drawn. */
export function elementAttachment(info: PickedElement, drawing: ToolImage | null = null): Attachment {
  const label = clipText(info.name || info.text || `<${info.tag}>`, 60);
  const detail = [
    `Page: ${info.path}${info.title ? ` (“${info.title}”)` : ""}`,
    `Element: <${info.tag}>${info.role && info.role !== info.tag ? `, role ${info.role}` : ""}; selector \`${info.selector}\``,
    info.section ? `In the part headed “${info.section}”` : "",
    info.source.length ? `Rendered by: ${info.source.join(" inside ")}` : "",
    info.text ? `Text: “${clipText(info.text, 300)}”` : "",
    `Box: ${info.box.width}×${info.box.height} px at x ${info.box.x}, y ${info.box.y} (page coordinates)`,
    `Style: color ${info.style.color}; background ${info.style.background}; font ${info.style.font}`,
    `HTML: ${info.html}`,
    info.elements?.length ? `Additional selected elements (${info.elements.length}): ${info.elements.map((e) => `${e.selector}${e.source[0] ? ` (${e.source[0]})` : ""}`).join(", ")}` : "",
    info.region ? `Selected region: ${info.region.width}×${info.region.height} at (${info.region.x}, ${info.region.y})` : "",
    info.styleChanges?.length
      ? `Visual style tweaks requested (apply these changes in the site CSS/component):\n${info.styleChanges
          .map((c) => `- ${c.selector}${c.source ? ` [${c.source}]` : ""}: ${c.property}: ${c.previousValue || "inherit"} → ${c.value}`)
          .join("\n")}`
      : "",
    drawing ? "The attached picture shows the page with the person's drawing over it, in blue: it marks what they mean." : "",
    info.note ? `User note on selection: ${info.note}` : "",
  ]
    .filter(Boolean)
    .join("\n");
  return { kind: "element", id: `${info.path}|${info.selector}${info.region ? `|${info.region.x},${info.region.y}` : ""}${drawing ? `|drawing-${Date.now().toString(36)}` : ""}`, label, path: info.path.split(/[?#]/)[0] || "/", detail, ...(drawing ? { image: drawing } : {}) };
}

/** The dev server starting, or stopped by an error (with its output, Restart and a way out). */
function DevServerState({ dev, onBuilt, onAsk }: { dev: DevStatus; onBuilt?: () => void; onAsk?: (text: string) => void }) {
  const [busy, setBusy] = useState(false);
  if (dev.state !== "error")
    return (
      <div className="dev-state" aria-live="polite" data-dev-state={dev.state}>
        <span className="spinner" />
        <p className="dev-state-title">Starting the site…</p>
      </div>
    );
  const restart = () => {
    setBusy(true);
    void devServer
      .restart()
      .catch((err) => store.toast(err instanceof Error ? err.message : "The site preview did not start.", "error"))
      .finally(() => setBusy(false));
  };
  const error = (dev.error ?? "It stopped without saying why.").trim();
  const [first, ...rest] = error.split("\n");
  return (
    <div className="dev-state dev-error" role="alert" data-dev-state="error">
      <Icon name="warning" size={20} />
      <p className="dev-state-title">The site preview stopped</p>
      <p className="dev-state-text">{first}</p>
      {rest.join("\n").trim() && <pre className="dev-state-log mono">{rest.join("\n").trim()}</pre>}
      <div className="dev-state-actions">
        <Button kind="primary" onClick={restart} disabled={busy} data-dev-restart="">
          {busy ? "Starting…" : "Restart"}
        </Button>
        {onAsk && (
          <Button kind="outline" onClick={() => onAsk(`The site's dev server stopped with this error:\n\n${clipText(error, 3000)}\n\nFind the cause and fix it.`)} data-dev-ask="">
            Ask to fix it
          </Button>
        )}
        {onBuilt && <MenuButton title="More" kind="quiet" size="md" items={[{ label: "Show the last build", icon: "history", onSelect: onBuilt, data: { "data-dev-built": "" } }]} />}
      </div>
    </div>
  );
}

export function PreviewBrowser({ rt, site, onPoint: _onPoint, onAsk, expanded = false, onExpand, onReveal, onClose }: { rt: ChatRuntime | null; site: string; onPoint: (a: Attachment) => void; onAsk?: (text: string) => void; expanded?: boolean; onExpand?: () => void; onReveal?: () => void; onClose?: () => void }) {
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
  const [addressFocus, setAddressFocus] = useState(0);
  const [linkMenu, setLinkMenu] = useState<(LinkMenu & { tab: string }) | null>(null);
  // The canvases opened beside the main one, and which is in front.
  const { tabs, active, mainOpen } = useCanvasTabs(expectedSiteKey);
  const setTabs = (next: CanvasTab[] | ((all: CanvasTab[]) => CanvasTab[])) => updateCanvasTabs(expectedSiteKey, (t) => ({ tabs: typeof next === "function" ? next(t.tabs) : next }));
  const setActive = (id: string) => updateCanvasTabs(expectedSiteKey, () => ({ active: id }));
  // The first tab (the one the chat and the AI's tools show pages in) is a tab like the others: it
  // closes, and comes back when a page is shown in it again.
  const setMainOpen = (open: boolean) => updateCanvasTabs(expectedSiteKey, () => ({ mainOpen: open }));
  const ready = s.ready && s.slug === site;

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
        // (Not for a site on its dev server: the Canvas shows the dev server; a build is for publishing.)
        if (st.initialized && !st.hasPreview && !(hasNativeCanvas() && hasDevServer() && !isCloudMode()) && !autoBuiltRef.current.has(expectedSiteKey)) {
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
    } else setTabs((all) => all.map((t) => (t.id === id ? { ...t, view: v, blank: false, url: undefined, markdownPath: undefined } : t)));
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
    if (id === MAIN) setMainOpen(true);
    setActive(id);
    setMode("browser");
  };
  /** A new canvas on a page: in front, or behind (⌘-click, a middle click), as a browser opens tabs. */
  const openTab = (v: View, toFront = true, extra?: Partial<CanvasTab>): string | null => {
    if (tabs.length + (mainOpen ? 1 : 0) >= MAX_CANVASES) {
      store.toast(`Up to ${MAX_CANVASES} tabs at once. Close one to open another.`, "info");
      return null;
    }
    const id = `tab-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    setTabs((all) => [...all, { id, view: v, reload: 0, ...extra }]);
    if (toFront) pick(id);
    return id;
  };
  /** Opens a workspace Markdown file in a rendered Canvas tab (reusing an existing tab for that path or the current blank tab). */
  const openMarkdownTab = (rawPath: string) => {
    const clean = rawPath.trim().replace(/^\/+/, "");
    if (!clean) return;
    setMode("browser");
    onReveal?.();
    const existing = tabs.find((t) => t.markdownPath === clean);
    if (existing) {
      setTabs((all) => all.map((t) => (t.id === existing.id ? { ...t, reload: t.reload + 1 } : t)));
      pick(existing.id);
      return;
    }
    if (tab?.blank) {
      setTabs((all) => all.map((t) => (t.id === tab.id ? { ...t, blank: false, url: undefined, markdownPath: clean, reload: t.reload + 1 } : t)));
      pick(tab.id);
      return;
    }
    openTab(mainView, true, { markdownPath: clean });
  };
  /** A new, empty canvas in front, the address bar ready for an address (as a browser's new tab). */
  const openBlank = () => {
    if (openTab(viewForPath(s, s.localePath(s.viewLocale, "/")), true, { blank: true })) setAddressFocus((n) => n + 1);
  };
  // The + menu: a browser tab, or the site's admin in a tab of its own.
  const [plus, setPlus] = useState<DOMRect | null>(null);
  const plusBtn = useRef<HTMLButtonElement>(null);
  const [askAdmin, setAskAdmin] = useState(false);
  const openUrlTab = (url: string) => {
    if (native) openTab(mainView, true, { url });
    else window.open(url, "_blank", "noopener");
  };
  const openAdminTab = (url: string) => {
    noteAdmin(url);
    openUrlTab(url);
  };
  const openAdmin = async () => {
    const a = await adminAddress();
    if ("url" in a) openAdminTab(a.url);
    else if ("ask" in a) setAskAdmin(true);
    else store.toast(a.error, "error");
  };
  // ⌘T / ⌘W + native desktop menu actions for Canvas tabs, zoom, and history.
  const canvasMenuRef = useRef({
    newTab: openBlank,
    closeActive: () => closeTab(front),
    zoomIn: () => setZoom(zoomStep(zoom, 1)),
    zoomOut: () => setZoom(zoomStep(zoom, -1)),
    zoomReset: () => setZoom(1),
    back: () => {
      if (native) void canvasApi.back(frontView).catch(() => undefined);
    },
    forward: () => {
      if (native) void canvasApi.forward(frontView).catch(() => undefined);
    },
  });
  canvasMenuRef.current = {
    newTab: openBlank,
    closeActive: () => closeTab(front),
    zoomIn: () => setZoom(zoomStep(zoom, 1)),
    zoomOut: () => setZoom(zoomStep(zoom, -1)),
    zoomReset: () => setZoom(1),
    back: () => {
      if (native) void canvasApi.back(frontView).catch(() => undefined);
    },
    forward: () => {
      if (native) void canvasApi.forward(frontView).catch(() => undefined);
    },
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isCommandMod(e) || e.altKey || e.shiftKey || e.defaultPrevented) return;
      if (document.querySelector(".modal-backdrop")) return;
      const k = e.key.toLowerCase();
      if (k === "t") {
        e.preventDefault();
        canvasMenuRef.current.newTab();
      } else if (k === "w") {
        e.preventDefault();
        canvasMenuRef.current.closeActive();
      }
    };
    window.addEventListener("keydown", onKey);
    const offMenu = onDesktopEvent((ev) => {
      if (ev.type !== "menu-action") return;
      if (document.querySelector(".modal-backdrop") && (ev.action === "close-tab" || ev.action === "new-canvas-tab")) return;
      switch (ev.action) {
        case "new-canvas-tab":
          canvasMenuRef.current.newTab();
          break;
        case "close-tab":
          canvasMenuRef.current.closeActive();
          break;
        case "zoom-in":
          canvasMenuRef.current.zoomIn();
          break;
        case "zoom-out":
          canvasMenuRef.current.zoomOut();
          break;
        case "zoom-reset":
          canvasMenuRef.current.zoomReset();
          break;
        case "nav-back":
          canvasMenuRef.current.back();
          break;
        case "nav-forward":
          canvasMenuRef.current.forward();
          break;
      }
    });
    return () => {
      window.removeEventListener("keydown", onKey);
      offMenu();
    };
  }, []);
  const closeTab = (id: string) => {
    const open = [...(mainOpen ? [MAIN] : []), ...tabs.map((t) => t.id)];
    const i = open.indexOf(id);
    if (i < 0) return;
    // The last tab: the Canvas closes, as a browser's window does; it opens again on the chat's page.
    if (open.length === 1) {
      if (native) void canvasApi.close(viewIdOf(id)).catch(() => undefined);
      for (const t of tabs) history.drop(t.id);
      setTabs([]);
      setMainOpen(true);
      setActive(MAIN);
      if (onClose) onClose();
      else s.setUi({ preview: false });
      return;
    }
    if (id === MAIN) setMainOpen(false);
    else {
      history.drop(id);
      setTabs((all) => all.filter((t) => t.id !== id));
    }
    // As a browser does: the tab to the right comes to the front, else the one to the left.
    if (front === id) setActive(open[i + 1] ?? open[i - 1] ?? MAIN);
  };
  const closeFiles = () => {
    setFilesSeen(false);
    if (mode === "files") setMode("browser");
  };

  // Tools drive the main canvas: each tab a tool opens (or a pill focuses) once, brought to the front.
  // Start at seq=0 for an already-queued document focus so a doc opened while Canvas was closed still appears.
  const initialFocusIsDoc = Boolean(rt?.focus && rt.thread.tabs.some((x) => x.id === rt.focus!.id && x.kind === "document"));
  const seen = useRef<{ rt: ChatRuntime | null; seq: number }>({ rt, seq: initialFocusIsDoc ? 0 : (rt?.focus?.seq ?? 0) });
  const seq = rt?.focus?.seq ?? 0;
  useEffect(() => {
    if (seen.current.rt !== rt) {
      const nextIsDoc = Boolean(rt?.focus && rt.thread.tabs.some((x) => x.id === rt.focus!.id && x.kind === "document"));
      seen.current = { rt, seq: nextIsDoc ? 0 : seq };
      if (!nextIsDoc) return;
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
    else if (t.kind === "document") openMarkdownTab(t.path);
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

  // The Canvas as a real browser (the desktop app): each canvas a native browser view, on the
  // site's dev server when this computer has the site's folder, else on its built preview.
  const native = hasNativeCanvas();
  const devOn = native && hasDevServer() && !isCloudMode();
  const dev = useDevServer(devOn);
  const [built, setBuilt] = useState(false);
  const [annotateShot, setAnnotateShot] = useState<string | null>(null);
  useEffect(() => setBuilt(false), [site, dev.generation]);
  const viewIdOf = (tabId: string) => viewIdFor(expectedSiteKey, tabId);
  const frontView = viewIdOf(front);
  const nat = useCanvasState(native ? frontView : null);
  const latest = useRef<Native | null>(null);
  useEffect(() => {
    if (!native) return;
    return onDesktopEvent((e) => {
      const L = latest.current;
      if (e.type === "canvas-device") {
        if (e.id === L?.view) setMobile(e.mobile);
        return;
      }
      if (!L?.on || !("canvas" in e) || e.canvas !== L.view) return;
      if (e.type === "state" || e.type === "page-nav") L.follow(e.url);
      else if (e.type === "load" && e.finished && L.point) void canvasApi.pick(e.canvas, true).catch(() => undefined);
      else if (e.type === "open") L.open(e.url);
      else if (e.type === "page-key") L.key(e);
      // Only while Studio is pointing: a page can send a pick nobody made.
      else if (e.type === "page-point") L.point && L.picked(e.info);
      else if (e.type === "page-point-cancel") setPoint(false);
    });
  }, [native]);
  // The AI's browser tools drive the canvas in front.
  useEffect(() => {
    if (!native) return;
    return registerCanvasController({
      view: () => (latest.current?.on ? latest.current.view : null),
      reveal: () => latest.current?.reveal(),
      mobile: () => Boolean(latest.current?.mobile),
      setMobile: (m) => setMobile(m),
    });
  }, [native]);
  // Point to ask, in the page itself.
  useEffect(() => {
    if (!native || !point || !isViewOpen(frontView)) return;
    void canvasApi
      .pick(frontView, true)
      .then(() => canvasApi.focus(frontView))
      .catch(() => undefined);
    // Off, another tab in front, or the Canvas hidden: the page stops picking with it.
    return () => void canvasApi.pick(frontView, false).catch(() => undefined);
  }, [native, point, frontView]);
  // Content changed in Core (the AI's turn, an undo): the pages load again to show it.
  useEffect(() => {
    if (!native) return;
    return onReloadCanvases(() => {
      setReload((n) => n + 1);
      setTabs((all) => all.map((t) => ({ ...t, reload: t.reload + 1 })));
    });
  }, [native]);
  // A canvas closed, converted to Markdown, or another site: its native views go. Those of a Canvas
  // that is only hidden stay, with their pages and history.
  const liveIds = [...(mainOpen ? [viewIdOf(MAIN)] : []), ...tabs.filter((t) => !t.blank && !t.markdownPath).map((t) => viewIdOf(t.id))];
  const liveKey = liveIds.join(" ");
  useEffect(() => {
    if (native) keepViews(liveIds);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [native, liveKey]);

  // A tab opened or picked out of sight scrolls into view.
  const strip = useRef<HTMLDivElement>(null);
  useEffect(() => void strip.current?.querySelector(".canvas-tab.on")?.scrollIntoView({ block: "nearest", inline: "nearest" }), [front, mode, tabs.length]);

  if (!ready)
    return (
      <section className="browser" aria-label="Canvas" data-browser="">
        <div className="browser-tabs" data-tauri-drag-region="deep" />
        <div className="browser-chrome" />
        <div className="browser-stage">
          <Loading />
        </div>
      </section>
    );

  const path = pathOfView(s, view);
  const matchesSite = wsPreview.siteKey === expectedSiteKey;
  const rawPreviewBase = isCloudMode()
    ? matchesSite
      ? wsPreview.previewUrl || (wsPreview.published ? wsPreview.liveUrl : null)
      : null
    : (matchesSite ? wsPreview.previewUrl : null) || s.config.previewUrl || (s.site?.baseUrl && /^https?:\/\//i.test(s.site.baseUrl) ? s.site.baseUrl.replace(/\/+$/, "") : null);
  const previewBase = rawPreviewBase && !isSameStudioOrigin(rawPreviewBase) ? rawPreviewBase : null;
  const waitingForStaticPreview = isCloudMode() && !previewBase && (wsPreview.building || !matchesSite);
  const live = Boolean(previewBase);
  const codePending = isWorkspaceAvailable() && matchesSite && wsPreview.hasUnpublishedCode;
  const changes = s.changes.length + (codePending ? 1 : 0);
  const dark = s.ui.canvasTheme === "dark";
  const publicLiveBase = liveBaseOf(s, wsPreview, expectedSiteKey);
  const liveHref = publicLiveBase ? `${publicLiveBase}${path}` : previewBase ? `${previewBase}${path}` : null;
  const canvases: CanvasTab[] = mainOpen ? [{ id: MAIN, view: mainView, reload }, ...tabs] : tabs;
  const onCanvas = mode === "browser";

  // Where the native views load the site from: the dev server (each change shows at once), else the built preview.
  const useDev = devOn && !built;
  const nativeBase = useDev ? (dev.state === "ready" ? dev.url : null) : native && live ? previewBase : null;
  const nativeOn = Boolean(native && nativeBase);
  const siteBase = nativeBase ?? previewBase;
  /** A page's path on the site, from its address (null for another site). */
  const sitePathOf = (url: string): string | null => pathOnSite(url, siteBase);
  /** The page in front is on another site (a link the person followed): the address shows it. */
  const mdPath = onCanvas ? (tab?.markdownPath ?? null) : null;
  const isMdTab = Boolean(mdPath);
  const nativeFront = nativeOn && !tab?.blank && !isMdTab;
  const offsite = nativeFront && onCanvas && nat?.url && /^https?:/i.test(nat.url) && sitePathOf(nat.url) === null ? nat.url : null;
  const blank = Boolean(tab?.blank) && onCanvas;
  /** The page's path on the site, for scripts and tests ("" on a new tab, the address on another site, or the workspace path on a Markdown tab). */
  const sitePath = mode === "files" ? `/${file}` : blank ? "" : mdPath ? mdPath : offsite ? offsite : nativeFront && nat?.url && sitePathOf(nat.url) !== null ? sitePathOf(nat.url)! + (nat.url.match(/[?#].*$/)?.[0] ?? "") : path;
  /** The page's whole address, as a browser has it: the one loaded in front, else the site's address and the path. */
  const fullAddress = blank ? "" : mdPath ? mdPath : offsite ? offsite : mode === "browser" && nativeFront && nat?.url && /^https?:/i.test(nat.url) ? nat.url : siteBase ? `${siteBase.replace(/\/+$/, "")}${sitePath}` : sitePath;
  /** What the address bar shows while not typed in: the address without its scheme, or a trailing slash. */
  const shownAddress = mdPath ? mdPath : fullAddress.replace(/^https?:\/\//i, "").replace(/\/(?=$|[?#])/, "");
  const focusAddress = () => setAddressFocus((n) => n + 1);
  latest.current = {
    on: nativeFront,
    view: frontView,
    point,
    mobile,
    follow: (url) => {
      const p = sitePathOf(url);
      if (p === null) return;
      const cur = pathOfView(s, view).replace(/\/+$/, "") || "/";
      if (p !== cur || (tab && leftItsUrl(tab, url, siteBase))) showIn(front, viewForPath(s, p));
    },
    open: (url) => {
      const p = sitePathOf(url);
      if (p !== null) openTab(viewForPath(s, p), true, { url: tabUrl(url, siteBase) });
      else if (/^https?:/i.test(url)) window.open(url, "_blank", "noopener");
    },
    // Studio's shortcuts pressed in the page: the browser's own here, Studio's as if pressed in
    // Studio. The page can forge them, so only those `pageAction` knows do anything.
    key: (e) => {
      switch (pageAction(e)) {
        case "zoom-out":
          return setZoom(zoomStep(zoom, -1));
        case "zoom-in":
          return setZoom(zoomStep(zoom, 1));
        case "zoom-reset":
          return setZoom(1);
        case "reload":
          return void canvasApi.reload(frontView, e.shift).catch(() => undefined);
        case "back":
          return void canvasApi.back(frontView).catch(() => undefined);
        case "forward":
          return void canvasApi.forward(frontView).catch(() => undefined);
        case "close-tab":
          return closeTab(front);
        case "address":
          return void focusStudio().then(focusAddress);
        case "new-tab":
          return void focusStudio().then(openBlank);
        case "shrink":
          return expanded ? onExpand?.() : undefined;
        case "studio":
          return void focusStudio().then(() => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: e.key, metaKey: e.meta, ctrlKey: e.ctrl, shiftKey: e.shift, altKey: e.alt, bubbles: true, cancelable: true })));
      }
    },
    picked: (info) => {
      if (!latest.current || !consumePointPick(latest.current, () => setPoint(false))) return;
      void Promise.all([
        drawnPicture(frontView, info).catch(() => null),
        focusStudio(),
      ]).then(([drawing]) => {
        if (info.strokes?.length && !drawing) store.toast("Your drawing could not be added to the message.", "error");
        _onPoint(elementAttachment(info, drawing));
        if (info.note?.trim() && onAsk) onAsk(info.note.trim());
      });
    },
    reveal: () => {
      setMode("browser");
      // Browser tools need a website Canvas view: if a Markdown or blank tab is in front, switch back to the site tab.
      if (tab?.markdownPath || tab?.blank) {
        const webTab = tabs.find((x) => !x.markdownPath && !x.blank);
        pick(mainOpen ? MAIN : (webTab?.id ?? MAIN));
      }
      onReveal?.();
    },
  };
  /**
   * An address typed in the address bar: a path of the site (`/about`), a workspace Markdown file
   * (`README.md`, `src/docs/content-calendar.md`), any web address (`https://…`, `example.com`),
   * or a page's name (`About`). A visibility file opens in Files.
   */
  const goTo = (typed: string) => {
    const t = typed.trim();
    setMode("browser");
    const file = ARTIFACTS.find((f) => t === `/${f}` || t === f);
    if (file) return showFile(file);
    const mdTarget = isWorkspaceAvailable() ? resolveMarkdownPath(t, matchesSite ? wsPreview.files : []) : null;
    if (mdTarget) return openMarkdownTab(mdTarget);
    let full: string | null = null;
    if (/^https?:\/\//i.test(t)) full = t;
    else if (t.startsWith("/")) full = siteBase ? `${siteBase.replace(/\/+$/, "")}${t}` : null;
    else if (BARE_ADDRESS.test(t)) full = `${/^(localhost|127\.0\.0\.1|\[::1\])/i.test(t) ? "http" : "https"}://${t}`;
    else {
      // Words: a page of the site by its name.
      const q = t.toLowerCase();
      const routes = siteRoutes(s);
      const r = routes.find((o) => o.label.toLowerCase() === q) ?? routes.find((o) => o.label.toLowerCase().includes(q));
      if (r) full = siteBase ? `${siteBase.replace(/\/+$/, "")}${r.path}` : null;
      if (!r) return store.toast("Type a path like /about, a .md file, or a web address.", "info");
      if (!full) return showIn(front, r.view);
    }
    if (!full) return showIn(front, viewForPath(s, t.replace(/[?#].*$/, "") || "/"));
    const onSite = sitePathOf(full);
    if (nativeOn) {
      // A new tab or Markdown tab switches to the requested page; an open web tab navigates directly.
      if (tab && viewFailure(frontView)) {
        // The last address did not open: the tab moves on from it, so Try again asks for this one.
        setTabs((all) => all.map((x) => (x.id === tab.id ? { ...x, url: tabUrl(full!, siteBase), view: onSite !== null ? viewForPath(s, onSite) : x.view, reload: x.reload + 1 } : x)));
      } else if (!tab && viewFailure(frontView)) {
        // The main canvas failed on its previous address: clear failure state and navigate/reload cleanly.
        setViewFailure(frontView, null);
        if (onSite !== null) showIn(MAIN, viewForPath(s, onSite));
        if (isViewOpen(frontView)) {
          void canvasApi.navigate(frontView, full).catch((err) => store.toast(err instanceof Error ? err.message : "Could not open that address.", "error"));
        } else {
          notifyCanvasNavigate(frontView, full);
        }
      } else if (tab?.blank || tab?.markdownPath) {
        setTabs((all) => all.map((x) => (x.id === tab.id ? { ...x, blank: false, markdownPath: undefined, url: tabUrl(full!, siteBase), view: onSite !== null ? viewForPath(s, onSite) : x.view } : x)));
      } else {
        void canvasApi.navigate(frontView, full).catch((err) => store.toast(err instanceof Error ? err.message : "Could not open that address.", "error"));
      }
      return;
    }
    // The built preview in a frame shows the site's own pages; another site opens in the web browser.
    if (onSite !== null) showIn(front, viewForPath(s, onSite));
    else window.open(full, "_blank", "noopener");
  };
  const loading = nativeFront && onCanvas && Boolean(nat?.loading);

  const reloadPage = () => {
    setMode("browser");
    if (tab) setTabs((all) => all.map((t) => (t.id === tab.id ? { ...t, reload: t.reload + 1 } : t)));
    else setReload((n) => n + 1);
  };
  // ⌘− ⌘= ⌘0 with the focus on the canvas, or in the page (the canvas sends them up): zoom, as a
  // browser does.
  const onKeys = (e: React.KeyboardEvent) => {
    if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
    if (e.key.toLowerCase() === "l") {
      e.preventDefault();
      return focusAddress();
    }
    if (e.key.toLowerCase() === "r" && isMdTab) {
      e.preventDefault();
      return reloadPage();
    }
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
      <div className="browser-tabs" data-tauri-drag-region="deep">
        <div ref={strip} className="view-switch canvas-tabs" role="tablist" aria-label="Tabs">
          {canvases.map((t, i) => {
            const on = onCanvas && t.id === front;
            const title = t.blank ? "New tab" : t.markdownPath ? mdTitleOf(t.markdownPath) : tabTitle(s, t.view);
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
                <CanvasTabButton
                  viewId={nativeOn && !t.blank && !t.markdownPath ? viewIdOf(t.id) : null}
                  fallback={title}
                  blank={t.blank}
                  doc={Boolean(t.markdownPath)}
                  aria-selected={on}
                  className={cx(on && "on")}
                  onClick={() => pick(t.id)}
                  data-canvas-tab={t.id}
                  data-browser-view={i === 0 ? "browser" : undefined}
                />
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
        <button
          ref={plusBtn}
          type="button"
          className={cx("chrome-btn", "new-canvas", plus && "on")}
          aria-label="New tab"
          aria-haspopup="menu"
          aria-expanded={Boolean(plus)}
          data-tip={plus ? undefined : "New tab"}
          data-tip-kbd={plus ? undefined : "⌘T"}
          onClick={(e) => setPlus(plus ? null : e.currentTarget.getBoundingClientRect())}
          data-new-canvas=""
        >
          <Icon name="plus" size={16} />
        </button>
        {plus && (
          <Popover anchor={{ x: plus.left, y: plus.top, w: plus.width, h: plus.height }} onClose={() => setPlus(null)} placement="bottom-start" className="menu new-tab-menu" label="New tab" within={plusBtn}>
            <button
              type="button"
              className="menu-item"
              role="menuitem"
              autoFocus
              onClick={() => {
                setPlus(null);
                openBlank();
              }}
              data-new-tab-kind="browser"
            >
              <Icon name="globe" size={14} />
              <span>Browser</span>
            </button>
            <button
              type="button"
              className="menu-item"
              role="menuitem"
              onClick={() => {
                setPlus(null);
                void openAdmin();
              }}
              data-new-tab-kind="admin"
            >
              <Icon name="layers" size={14} />
              <span>Admin</span>
            </button>
          </Popover>
        )}
        {askAdmin && (
          <AdminAddressDialog
            onClose={() => setAskAdmin(false)}
            onSaved={(url) => {
              setAskAdmin(false);
              openAdminTab(url);
            }}
          />
        )}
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
        <CloudPill />
        {!isLocalCore() && <PublishPill />}
      </div>
      {/* Row two: where (Back, Forward, Reload, the address with Open live in it), then how the page shows. */}
      <div className="browser-chrome">
        <div className="chrome-nav">
          <button type="button" className="chrome-btn" onClick={nativeFront ? () => void canvasApi.back(frontView).catch(() => undefined) : history.back} disabled={isMdTab || !(nativeFront ? nat?.canBack : history.canBack) || !onCanvas} data-tip="Back" aria-label="Back" data-browser-back="">
            <Icon name="arrow-left" size={16} />
          </button>
          <button type="button" className="chrome-btn" onClick={nativeFront ? () => void canvasApi.forward(frontView).catch(() => undefined) : history.forward} disabled={isMdTab || !(nativeFront ? nat?.canForward : history.canForward) || !onCanvas} data-tip="Forward" aria-label="Forward" data-browser-forward="">
            <Icon name="arrow-right" size={16} />
          </button>
          {loading ? (
            <button type="button" className="chrome-btn" onClick={() => void canvasApi.stop(frontView).catch(() => undefined)} data-tip="Stop loading" aria-label="Stop loading" data-browser-stop="">
              <Icon name="x" size={16} />
            </button>
          ) : (
            <button type="button" className="chrome-btn" onClick={reloadPage} data-tip="Reload" aria-label="Reload" data-browser-reload="">
              <Icon name="refresh" size={16} />
            </button>
          )}
        </div>
        <AddressBar shown={shownAddress} full={fullAddress} address={sitePath} draft={onCanvas && !blank && !isMdTab && !offsite && s.pending.some((p) => viewKey(view) === `${view.kind}:${p.entry.id}`)} liveHref={blank || isMdTab ? null : liveHref} focusKey={addressFocus} onGo={goTo} />
        <div className="chrome-tools">
          {onCanvas && !isMdTab && <LanguageSwitch view={view} onShow={show} />}
          {nativeFront && onCanvas && (
            <>
              <button type="button" className={cx("chrome-btn", point && "on")} aria-pressed={point} aria-label="Point to ask" data-tip={point ? "Stop pointing" : "Point to ask"} data-tip-kbd={point ? "Esc" : undefined} onClick={() => setPoint((p) => !p)} data-point-to-ask="">
                <Icon name="crosshair" size={16} />
              </button>
              <button
                type="button"
                className="chrome-btn"
                aria-label="Annotate screenshot"
                data-tip="Annotate screenshot"
                onClick={() => {
                  void canvasApi
                    .screenshot(frontView, 1280, 0.85)
                    .then((shot) => {
                      if (shot?.data) setAnnotateShot(`data:${shot.mediaType || "image/jpeg"};base64,${shot.data}`);
                    })
                    .catch(() => store.toast("Could not capture Canvas screenshot.", "error"));
                }}
                data-annotate-canvas=""
              >
                <Icon name="pen" size={15} />
              </button>
            </>
          )}
          <DeviceMenu mobile={mobile} onChange={setMobile} />
          <MoreMenu
            zoom={zoom}
            onZoom={setZoom}
            dark={dark}
            onTheme={(d) => s.setUi({ canvasTheme: d ? "dark" : "light" })}
            liveHref={isMdTab ? null : liveHref}
            onReload={reloadPage}
            onInspect={nativeFront ? () => void canvasApi.devtools(frontView).catch((err) => store.toast(err instanceof Error ? err.message : "The inspector did not open.", "error")) : undefined}
            onRestartDev={
              devOn
                ? () =>
                    void devServer
                      .restart()
                      // The Admin tabs (and every other canvas) load again with the restarted servers.
                      .then(() => reloadCanvases())
                      .catch((err) => store.toast(err instanceof Error ? err.message : "The site preview did not start.", "error"))
                : undefined
            }
            onExport={
              isWorkspaceAvailable()
                ? () => {
                    void workspaceApi
                      .downloadExportZip(s.slug || "site")
                      .then((name) => store.toast(`Downloaded ${name}`, "success"))
                      .catch((err) => store.toast(err instanceof Error ? err.message : "Export failed.", "error"));
                  }
                : undefined
            }
          />
        </div>
        {loading && <span className="load-bar" style={{ transform: `scaleX(${Math.max(0.1, Math.min(1, nat?.progress ?? 0))})` }} aria-hidden="true" data-load-bar="" />}
      </div>
      <div className={cx("browser-stage", mobile && "device-mobile")} data-device-frame={mobile ? "mobile" : "desktop"} data-site-theme={dark ? "dark" : "light"}>
        <div className={cx("browser-page", !onCanvas && "behind")} aria-hidden={!onCanvas || undefined}>
          {useDev && !nativeBase && !isMdTab && !blank ? (
            <DevServerState dev={dev} onBuilt={dev.state === "error" && previewBase ? () => setBuilt(true) : undefined} onAsk={onAsk} />
          ) : nativeOn ? (
            // The site in real browser views: links, scripts, forms and the dev server's reloads, as in a browser.
            canvases.map((t) => {
              const on = t.id === front;
              return (
                <div key={`${expectedSiteKey}:${t.id}`} className={cx("page-tab", !on && "behind")} aria-hidden={!on || undefined} inert={!on || undefined} data-canvas-page={t.id}>
                  {t.blank ? (
                    <NewTabPage onOpen={goTo} expectedSiteKey={expectedSiteKey} />
                  ) : t.markdownPath ? (
                    <MarkdownFileView path={t.markdownPath} reloadKey={(useDev ? dev.generation : 0) + wsPreview.revision + t.reload} zoom={zoom} active={on && onCanvas} />
                  ) : (
                    <NativeCanvas id={viewIdOf(t.id)} url={tabHref(t, pathOfView(s, t.view), nativeBase ?? null)} front={on && onCanvas} device={mobile ? PHONE.w : "fill"} zoom={zoom} mobile={mobile} theme={s.ui.canvasTheme} reloadKey={(useDev ? dev.generation : wsPreview.revision) + t.reload} />
                  )}
                </div>
              );
            })
          ) : waitingForStaticPreview && !isMdTab && !blank ? (
            <Loading />
          ) : live && previewBase ? (
            // Direct interactive live preview of the real built static site (no canvas bridge required).
            canvases.map((t) => {
              const on = t.id === front;
              return (
                <div key={`${expectedSiteKey}:${t.id}`} className={cx("page-tab", !on && "behind")} aria-hidden={!on || undefined} inert={!on || undefined} data-canvas-page={t.id}>
                  {t.blank ? (
                    <NewTabPage onOpen={goTo} expectedSiteKey={expectedSiteKey} />
                  ) : t.markdownPath ? (
                    <MarkdownFileView path={t.markdownPath} reloadKey={wsPreview.revision + t.reload} zoom={zoom} active={on && onCanvas} />
                  ) : (
                    <LiveSiteFrame
                      baseUrl={previewBase}
                      path={pathOfView(s, t.view)}
                      revision={wsPreview.revision + t.reload}
                      device={mobile ? PHONE.w : "fill"}
                      zoom={zoom}
                      theme={s.ui.canvasTheme}
                      onPathChange={(nextPath) => {
                        if (!on) return;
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
                  )}
                </div>
              );
            })
          ) : blank ? (
            <NewTabPage onOpen={goTo} expectedSiteKey={expectedSiteKey} />
          ) : mdPath ? (
            <MarkdownFileView path={mdPath} reloadKey={wsPreview.revision + (tab?.reload ?? reload)} zoom={zoom} active={onCanvas} />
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
      {annotateShot && (
        <ImageAnnotatorModal
          src={annotateShot}
          filename="canvas-screenshot.jpg"
          onClose={() => setAnnotateShot(null)}
          onSave={(image, name) => {
            setAnnotateShot(null);
            _onPoint({
              kind: "media",
              id: `ref:${Date.now().toString(36)}`,
              label: name,
              reference: true,
              image,
            });
          }}
        />
      )}
    </section>
  );
}
