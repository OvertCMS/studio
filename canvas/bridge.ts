/**
 * Studio Canvas Protocol v1: the canvas side, and the message types both sides share.
 *
 * Canonical copy: admins/studio/canvas/bridge.ts. Every client template that offers a Studio canvas
 * keeps an identical copy (for example src/studio/bridge.ts), refreshed and checked by
 * `node scripts/sync-studio-bridge.mjs [--check]`. Never edit a copy; change this file and sync.
 * The protocol is documented in admins/studio/CANVAS.md.
 *
 * A site's canvas page imports this file and calls `startCanvas(adapter)`. The adapter is the only
 * site-specific part: it builds the site's model from a draft snapshot (shaped like Delivery
 * responses) and renders a route with the site's own render functions. This file does the rest:
 * the handshake with the Studio window that frames the page, sanitising and applying the markup
 * part by part, reporting what was drawn and where, hover and click capture, drags, inline text
 * editing, link interception and scroll handling.
 *
 * Safety. Anyone can frame a public page and post messages to it, so the canvas only ever renders
 * data: it accepts messages from its parent window only, after a `hello`, from one origin (and only
 * from the origins in the optional allowlist), replies to that origin only, never fetches Core,
 * never holds credentials, never evaluates code it is sent, and strips scripts, event handlers and
 * script URLs from every piece of markup before it reaches the document. The page's own CSP
 * (`script-src 'self'`) is the second wall.
 *
 * Plain TypeScript, no imports, no dependencies: it builds with any bundler.
 */

// ------------------------------------------------------------------------------------------------
// Shared types
// ------------------------------------------------------------------------------------------------

/** The protocol's major version. Additions within a version are optional fields and messages. */
export const PROTOCOL = 1;

/*
 * Languages (an addition within version 1). OvertCMS keeps one entry per language: each entry
 * carries its `locale`, and an entry and its translations share a translation group
 * (`translationGroupId`, empty on the entry they were translated from, whose own id names the
 * group). The default language lives at the site's root; every other language at `/{locale}` plus
 * the same path (`/fr`, `/fr/about`, `/fr/blog/bonjour`), never with a trailing slash.
 *
 * A canvas that renders every language says `capabilities.languages`. Studio then sends the
 * entries of every language (each with `locale` and `translationGroupId`), every language's
 * singleton entry in `singletonsByLocale` (`singletons` keeps the default language's, as before),
 * and asks for `/{locale}…` routes. A canvas that does not say it gets the default language only,
 * exactly as before languages. `singletonsOf()` reads a singleton's entries either way.
 */

export type Data = Record<string, unknown>;

/** A place in the content: an entry, and a dot path inside its data ("" for the entry itself). */
export interface Target {
  postType: string;
  id: string;
  path: string;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** An entry as the Delivery API returns it, built from the draft the Studio is editing. */
export interface SnapshotEntry {
  id: string;
  postType: string;
  slug: string;
  locale: string;
  publicUrl: string;
  status: string;
  publishedAt?: string;
  updatedAt: string;
  /** Changes whenever the draft changes; a cache key for derived markup. */
  rev: number;
  data: Data;
  /** Shared by an entry and its translations; left out (or empty) on the entry they were made from. */
  translationGroupId?: string;
}

export interface SnapshotAsset {
  /** Absolute address the canvas can load the file from. */
  url: string;
  mimeType?: string;
  kind?: string;
  alt?: string;
  width?: number;
  height?: number;
}

export interface SnapshotSite {
  slug: string;
  name: string;
  baseUrl: string;
  defaultLocale: string;
  locales: string[];
}

/** Everything the canvas renders from: the drafts of every post type, the site and the media. */
export interface Snapshot {
  site: SnapshotSite | null;
  /** Collection entries by post type slug, in Core's order. */
  entries: Record<string, SnapshotEntry[]>;
  /** Singleton entries by post type slug: the default language's. */
  singletons: Record<string, SnapshotEntry | null>;
  /**
   * Every language's singleton entry, by post type slug and then by locale: sent to a canvas that
   * declares `capabilities.languages` (see "Languages" above). Older Studios leave it out.
   */
  singletonsByLocale?: Record<string, Record<string, SnapshotEntry>>;
  /** Uploaded media by asset id. */
  assets: Record<string, SnapshotAsset>;
  /** The public visibility settings (`/delivery/v1/visibility`), when the Studio could read them. */
  visibility: Data | null;
}

/** What to draw: a URL path of the site, or one entry (a page, a post, an item's preview). */
export type RenderRequest = { route: string } | { entry: { postType: string; id: string } };

export type ThemeName = "light" | "dark";
export type CanvasMode = "edit" | "preview";

/** Colours for one theme. Any CSS colour. */
export interface ThemeTokens {
  background: string;
  surface?: string;
  text: string;
  muted?: string;
  line?: string;
  accent?: string;
  accentText?: string;
  danger?: string;
}

/** Per-field presentation hints. Keys are `<postType>.<path>` patterns where `*` stands for a list index. */
export interface FieldHint {
  widget?: "text" | "longText" | "markdown" | "code" | "color" | "icon" | "segmented" | "radio" | "select" | "hidden";
  group?: "content" | "display" | "advanced";
  label?: string;
  help?: string;
  placeholder?: string;
  order?: number;
}

export interface BlockHint {
  /** A friendlier name than the schema's variant label. */
  label?: string;
  /** A Studio icon name or an SVG string (sanitised by the Studio). */
  icon?: string;
  /** One short sentence for the palette. */
  description?: string;
  /** Data a new block of this type starts with, so it shows something real at once. */
  defaults?: Data;
  /** Data for the palette preview, when it should differ from `defaults`. */
  preview?: Data;
  /** What an empty block of this type needs, shown on its placeholder. */
  empty?: string;
}

export interface CollectionHint {
  icon?: string;
  /** Field path shown as the item's title (default: the post type's displayField). */
  title?: string;
  /** Field paths joined as the subtitle; references show the referenced entry's name. */
  subtitle?: string[];
  /** Field paths tried in order for a thumbnail: image fields or URL fields. */
  thumbnail?: string[];
  /** A number field the site sorts by; drag-to-reorder writes it. */
  orderField?: string;
  /** A boolean field that hides the item from the site. */
  hiddenField?: string;
  /** The order the site lists items in. */
  sort?: { field: string; direction: "asc" | "desc" };
  /** Long-form entries open in the writing view. `false` turns detection off. */
  longForm?: { title?: string; body: string } | false;
  /** Data a new item starts with. */
  defaults?: Data;
}

export interface SettingsSection {
  id: string;
  label: string;
  icon?: string;
  hint?: string;
  /** The singleton post type the fields belong to. */
  singleton: string;
  /** Top-level field keys shown in this section; omitted means every field. */
  fields?: string[];
  /** Show the fields of this object field instead (for example "seo"). */
  path?: string;
  /** Built-in editors: the navigation list, or the fields that the 404 route renders. */
  widget?: "navigation" | "notFound" | "visibility";
}

export interface BuiltInRoute {
  path: string;
  label: string;
  icon?: string;
  /** `notFound` marks the page shown for unknown addresses. */
  kind?: "notFound" | "page";
  /** Singleton fields this route shows, edited beside it. */
  fields?: { singleton: string; keys: string[] };
}

export interface ItemRoute {
  postType: string;
  /** URL pattern with `{slug}` or `{field}` placeholders, for example "/blog/{slug}". */
  path: string;
  label: string;
  icon?: string;
  /** Only items whose field at this path has a value get a page. */
  when?: string;
}

/** The site describing itself to the Studio. Every part is optional. */
export interface CanvasManifest {
  name?: string;
  /** An icon address on the site. */
  icon?: string;
  theme?: { light?: ThemeTokens; dark?: ThemeTokens };
  pages?: { postType: string; blocksField: string; slugField?: string; titleField?: string; hiddenField?: string; path?: string };
  home?: { singleton: string; field: string };
  navigation?: { singleton: string; field: string; label?: string; icon?: string; itemLabel?: string };
  routes?: { builtIn?: BuiltInRoute[]; items?: ItemRoute[]; reserved?: string[] };
  blocks?: Record<string, BlockHint>;
  /** Hints for list variants other than page blocks (navigation items...), by variant type. */
  variants?: Record<string, BlockHint>;
  collections?: Record<string, CollectionHint>;
  fields?: Record<string, FieldHint>;
  settings?: { sections: SettingsSection[] };
  /** SVG icons the site offers in icon fields, by option value. */
  icons?: Record<string, string>;
  /**
   * The template's design language, in Markdown, for Studio's AI assistant: what the design is
   * modelled on, what each block is for, image sizes and ratios, voice and length conventions, the
   * settings switches, and what not to do. Studio lists it in the assistant's skills index as
   * "template · <name>" and hands it over only when the assistant loads it, as data: it can describe
   * and narrow, never grant. Keep it under 3 KB; Studio cuts anything past 5,000 characters.
   */
  skill?: string;
}

export interface Capabilities {
  /** Blocks are annotated and can be selected, moved and inserted on the canvas. */
  blocks?: boolean;
  /** Text fields can be edited in place. */
  inlineEdit?: boolean;
  /** `previewBlock` renders a single block for the palette. */
  blockPreview?: boolean;
  /** `render` accepts `{ entry }` for any entry, not just routable ones. */
  entryPreview?: boolean;
  /** The canvas reports the site's routes (`routes`). */
  routes?: boolean;
  /** The canvas reports when the live site was built (`build`). */
  buildInfo?: boolean;
  /**
   * The canvas renders every language of the site (see "Languages" above): Studio sends entries of
   * every language and `singletonsByLocale`, and asks for `/{locale}…` routes.
   */
  languages?: boolean;
  /**
   * Sent by Studio, in `hello`: Studio shows its own menu for a right-click on a link (Open, Open in
   * new tab, Copy link), so the canvas sends `linkMenu` instead of letting the browser show its own.
   */
  linkMenu?: boolean;
}

export interface FieldBox {
  target: Target;
  rect: Rect;
  edit: "text" | "markdown" | "none";
}

export interface NodeBox {
  kind: "block" | "item" | "entry" | "field";
  target: Target;
  type?: string;
  label?: string;
  rect: Rect;
  /** For entries and fields inside a block: the block's path. */
  parent?: string;
}

export interface BlockBox {
  path: string;
  target: Target;
  type: string;
  label?: string;
  rect: Rect;
  fields: FieldBox[];
  entries: NodeBox[];
}

export interface Layout {
  rev: number;
  scroll: { x: number; y: number };
  viewport: { w: number; h: number };
  height: number;
  blocks: BlockBox[];
  /** Navigation items, entries and fields outside blocks. */
  others: NodeBox[];
}

/** What a click or hover hit, innermost first. */
export interface Hit {
  kind: NodeBox["kind"];
  target: Target;
  type?: string;
  edit?: FieldBox["edit"];
}

export interface RouteInfo {
  path: string;
  label: string;
  entry?: { postType: string; id: string };
  kind?: "page" | "item" | "builtIn";
  /** The route's language, on a multilingual site. */
  locale?: string;
}

// Messages from the Studio to the canvas --------------------------------------------------------

export type StudioMessage =
  | { type: "hello"; protocol: number[]; studio?: string; capabilities?: Capabilities }
  | { type: "snapshot"; content: Snapshot }
  | { type: "patch"; upserts?: SnapshotEntry[]; removals?: { postType: string; id: string }[]; assets?: Record<string, SnapshotAsset>; site?: SnapshotSite | null; visibility?: Data | null }
  | { type: "render"; rev: number; request: RenderRequest; device?: number; theme: ThemeName | null; mode: CanvasMode; scroll?: "top" | "keep" }
  | { type: "previewBlock"; rev: number; owner?: { postType: string; field: string }; block: Data; theme: ThemeName | null }
  | { type: "highlight"; targets: Target[] }
  | { type: "scrollTo"; target?: Target; top?: number; ifNeeded?: boolean; smooth?: boolean }
  | { type: "scrollBy"; dy: number }
  | { type: "dragStop" }
  | { type: "beginEdit"; target: Target }
  | { type: "endEdit"; commit: boolean }
  | { type: "buildInfo" }
  | { type: "listRoutes" };

// Messages from the canvas to the Studio --------------------------------------------------------

export type CanvasMessage =
  | { type: "ready"; protocol: number; manifest: CanvasManifest; capabilities: Capabilities }
  | ({ type: "rendered"; route: string; title: string; theme: ThemeName; document: { postType: string; id: string; blocksField?: string } | null; locale?: string } & Layout)
  | ({ type: "layout" } & Layout)
  | { type: "hover"; rev: number; hits: Hit[] | null }
  | { type: "select"; rev: number; hits: Hit[]; detail: number; shift: boolean }
  | { type: "pointerdown" }
  | { type: "dragStart"; rev: number; path: string; x: number; y: number }
  | { type: "dragMove"; x: number; y: number }
  | { type: "dragEnd"; x: number; y: number; cancelled: boolean }
  | { type: "inlineEdit"; target: Target; value: string; phase: "input" | "commit" | "cancel" }
  | { type: "navigate"; href: string; external: boolean; newTab?: boolean }
  | { type: "linkMenu"; href: string; external: boolean; x: number; y: number }
  | { type: "key"; key: string; code: string; meta: boolean; ctrl: boolean; shift: boolean; alt: boolean }
  | { type: "routes"; routes: RouteInfo[] }
  | { type: "build"; builtAt: string | null; error?: string }
  | { type: "preview"; rev: number; height: number }
  | { type: "error"; message: string };

/** Every message carries the protocol version under `studio`, so other traffic is ignored. */
export type Envelope<T> = T & { studio: number };

// ------------------------------------------------------------------------------------------------
// DOM annotations. The adapter's markup marks what can be selected and edited:
//
//   data-studio-node="block"   data-studio-target="pages:<id>:blocks.3"   data-studio-type="projects"
//   data-studio-node="item"    data-studio-target="settings:<id>:dock.2"  data-studio-type="page"
//   data-studio-node="entry"   data-studio-target="projects:<id>:"
//   data-studio-field="pages:<id>:blocks.3.heading"   data-studio-edit="text" | "markdown" | "none"
//
// `annotate()` below helps adapters add these to markup they already render.
// ------------------------------------------------------------------------------------------------

export function targetKey(t: Target): string {
  return `${t.postType}:${t.id}:${t.path}`;
}

export function parseTarget(value: string | null | undefined): Target | null {
  if (!value) return null;
  const first = value.indexOf(":");
  const second = value.indexOf(":", first + 1);
  if (first < 1 || second < 0) return null;
  return { postType: value.slice(0, first), id: value.slice(first + 1, second), path: value.slice(second + 1) };
}

// ------------------------------------------------------------------------------------------------
// The canvas runtime
// ------------------------------------------------------------------------------------------------

/**
 * A singleton's entries in every language the snapshot holds (just the default language's from a
 * Studio that sends no `singletonsByLocale`), the default language's first.
 */
export function singletonsOf(content: Snapshot, postType: string): SnapshotEntry[] {
  const own = content.singletons[postType] ?? null;
  const all = Object.values(content.singletonsByLocale?.[postType] ?? {});
  const rest = all.filter((e) => e.id !== own?.id);
  return own ? [own, ...rest] : rest;
}

/**
 * Splits a site path into its language and the path inside it: `/fr/about` is `{ locale: "fr",
 * path: "/about" }` and `/fr` is `{ locale: "fr", path: "/" }` when fr is one of the site's other
 * languages; anything else is the default language's.
 */
export function splitLocalePath(site: Pick<SnapshotSite, "defaultLocale" | "locales"> | null, path: string): { locale: string; path: string } {
  const def = site?.defaultLocale || "";
  const first = /^\/([^/?#]+)/.exec(path)?.[1] ?? "";
  const other = (site?.locales ?? []).find((l) => l !== def && l.toLowerCase() === first.toLowerCase());
  if (!other) return { locale: def, path };
  return { locale: other, path: path.slice(first.length + 1) || "/" };
}

/** One part of a rendered page. Parts are swapped one by one, so typing never redraws the page. */
export interface CanvasPart {
  key: string;
  html: string;
}

/** Where the main parts go in a page's `shell`. */
export const PARTS_MARKER = "<!--studio:parts-->";

/** A page as the adapter renders it. The bridge sanitises and applies it. */
export interface CanvasPage {
  lang?: string;
  title?: string;
  /** The theme the page is drawn in. */
  theme: ThemeName;
  bodyClass?: string;
  /** Markup before the main element (a skip link, a header). */
  head?: string;
  /** The page's parts, in order: usually one per block. A part may be several sibling elements. */
  main: CanvasPart[];
  /** Markup after the main element (a footer, a dock). */
  tail?: string;
  /**
   * The whole body around the parts, for sites whose blocks sit deeper than a `<main>` of their
   * own (inside an article, between a header and a footer). It holds one `PARTS_MARKER` comment
   * where the parts go. When it is set, `head` and `tail` are not used.
   */
  shell?: string;
  route: string;
  document: { postType: string; id: string; blocksField?: string } | null;
  /** The page's language, on a multilingual site (reported to Studio with `rendered`). */
  locale?: string;
}

export interface RenderContext {
  mode: CanvasMode;
  device?: number;
  /** The theme the Studio asks for, or null for the site's own default. */
  theme: ThemeName | null;
  /** True: annotate blocks, items and fields (edit mode and the item preview). */
  annotate: boolean;
}

export interface CanvasAdapter {
  manifest: CanvasManifest;
  capabilities: Capabilities;
  render(content: Snapshot, request: RenderRequest, context: RenderContext): Promise<CanvasPage>;
  previewBlock?(content: Snapshot, block: Data, context: RenderContext): Promise<CanvasPage>;
  routes?(content: Snapshot): Promise<RouteInfo[]> | RouteInfo[];
  /**
   * Annotates freshly parsed markup before it enters the document (section 7 of CANVAS.md), for
   * sites whose render code marks blocks and fields its own way. `region` says where it goes.
   */
  annotate?(root: DocumentFragment, region: "head" | "main" | "tail" | "shell", page: CanvasPage): void;
  /** Applies a theme to the document (default: `data-theme` and `color-scheme` on <html>). */
  applyTheme?(theme: ThemeName): void;
  /** Runs after the document changed, with what changed: re-run the site's scripts on new chrome. */
  afterApply?(changed: { head: boolean; main: boolean; tail: boolean; shell: boolean }, mode: CanvasMode): void;
  /** Extra CSS for the canvas only (still poses for entrance animations, placeholders...). */
  css?: string;
  /** Same-origin JSON written by the site build: `{ "builtAt": "<ISO time>" }`. */
  buildInfoUrl?: string;
}

export interface CanvasOptions {
  /** The element block parts go into. Default: the document's <main>. */
  main?: HTMLElement;
  /**
   * Studio origins allowed to drive this canvas. Empty: any origin may (the canvas only renders
   * data it is sent). Default: the `studio-origins` meta tag, comma-separated.
   */
  origins?: string[];
}

const BRIDGE_CSS = `
html.studio-edit [data-studio-node] a, html.studio-edit [data-studio-node] summary, html.studio-edit [data-studio-node] button, html.studio-edit [data-studio-node] label { cursor: default; }
html.studio-edit [data-studio-field] { cursor: text; }
[data-studio-editing] { outline: none; caret-color: currentColor; }
.studio-empty { display: flex; flex-direction: column; gap: 4px; align-items: center; justify-content: center; min-height: 112px; padding: 24px; border: 1px dashed color-mix(in srgb, currentColor 28%, transparent); border-radius: 12px; font-size: 0.8125rem; line-height: 1.25rem; text-align: center; color: color-mix(in srgb, currentColor 62%, transparent); }
.studio-empty strong { color: currentColor; font-weight: 600; }
html.studio-dragging, html.studio-dragging * { cursor: grabbing !important; user-select: none !important; -webkit-user-select: none !important; }
html.studio-dragging .studio-drag-source { opacity: 0.35; }
.studio-standalone { font: 14px/1.5 system-ui, sans-serif; max-width: 32rem; margin: 15vh auto; padding: 0 24px; color: #525252; }
`;

// Sanitising ----------------------------------------------------------------------------------

const DROP = new Set(["SCRIPT", "IFRAME", "FRAME", "FRAMESET", "OBJECT", "EMBED", "APPLET", "BASE", "META", "LINK", "NOSCRIPT", "PORTAL", "FENCEDFRAME"]);
const URL_ATTRS = new Set(["href", "src", "action", "formaction", "xlink:href", "poster", "background", "cite", "data", "ping"]);
const BAD_URL = /^\s*(?:javascript|vbscript|data:(?!image\/(?:png|gif|jpe?g|webp|avif);))/i;

/**
 * Removes anything that could run code from parsed markup, and turns forms into plain boxes (the
 * canvas is a picture of the page: nothing on it submits, and a password manager finds no form to
 * fill on the site's origin). Exported for tests.
 */
export function sanitizeTree(root: ParentNode): void {
  const walker = (root as Node).ownerDocument!.createTreeWalker(root as Node, 1 /* SHOW_ELEMENT */);
  const doomed: Element[] = [];
  const forms: Element[] = [];
  for (let node = walker.nextNode() as Element | null; node; node = walker.nextNode() as Element | null) {
    const tag = node.tagName.toUpperCase();
    if (DROP.has(tag)) {
      doomed.push(node);
      continue;
    }
    if (tag === "FORM") forms.push(node);
    for (const attr of [...node.attributes]) {
      const name = attr.name.toLowerCase();
      if (name.startsWith("on") || name === "srcdoc" || name === "formaction") node.removeAttribute(attr.name);
      else if (URL_ATTRS.has(name) && BAD_URL.test(attr.value.replace(/[\u0000-\u001f\u007f]+/g, ""))) node.removeAttribute(attr.name);
      else if (name === "srcset" && /javascript:|vbscript:/i.test(attr.value)) node.removeAttribute(attr.name);
    }
    // SVG animation elements can set href to a script URL.
    if ((tag === "SET" || tag === "ANIMATE") && /href/i.test(node.getAttribute("attributeName") ?? "")) doomed.push(node);
    if (node instanceof HTMLTemplateElement) sanitizeTree(node.content);
  }
  for (const node of doomed) node.remove();
  for (const form of forms) {
    const box = form.ownerDocument.createElement("div");
    for (const attr of [...form.attributes]) if (!/^(?:action|method|target|enctype|accept-charset|autocomplete|novalidate|name)$/i.test(attr.name)) box.setAttribute(attr.name, attr.value);
    box.append(...form.childNodes);
    form.replaceWith(box);
  }
}

function parse(doc: Document, html: string, after?: (frag: DocumentFragment) => void): DocumentFragment {
  const t = doc.createElement("template");
  t.innerHTML = html;
  sanitizeTree(t.content);
  after?.(t.content);
  return t.content;
}

// Annotation helpers for adapters -------------------------------------------------------------

/**
 * Adds Studio annotations to markup an adapter has already rendered, element by element:
 * `annotate(root, "[data-block]", (el) => ({ node: "block", target: ..., type: el.dataset.blockType }))`.
 */
export function annotate(root: ParentNode, selector: string, map: (el: HTMLElement) => { node?: NodeBox["kind"]; target: Target; type?: string; label?: string; edit?: FieldBox["edit"] } | null): void {
  for (const el of root.querySelectorAll<HTMLElement>(selector)) {
    const a = map(el);
    if (!a) continue;
    if (a.node === "field" || a.edit) {
      el.setAttribute("data-studio-field", targetKey(a.target));
      el.setAttribute("data-studio-edit", a.edit ?? "text");
    } else {
      el.setAttribute("data-studio-node", a.node ?? "entry");
      el.setAttribute("data-studio-target", targetKey(a.target));
    }
    if (a.type) el.setAttribute("data-studio-type", a.type);
    if (a.label) el.setAttribute("data-studio-label", a.label);
  }
}

// The runtime ---------------------------------------------------------------------------------

interface Applied {
  head: string;
  tail: string;
  shell: string;
  headNodes: ChildNode[];
  tailNodes: ChildNode[];
  shellNodes: ChildNode[];
  /** The `PARTS_MARKER` comment of the applied shell: the parts go before it. */
  anchor: Comment | null;
  parts: { key: string; html: string; nodes: ChildNode[] }[];
  bodyClass: string;
  theme: string;
  /** The document (or route) the applied markup belongs to: annotations depend on it. */
  docKey: string;
}

interface Editing {
  el: HTMLElement;
  target: Target;
  original: string;
  partKey: string | null;
  cleanup: () => void;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const round = (n: number) => Math.round(n * 10) / 10;
const rectOf = (el: Element): Rect | null => {
  const r = el.getBoundingClientRect();
  if (r.width === 0 && r.height === 0) return null;
  return { x: round(r.left), y: round(r.top), w: round(r.width), h: round(r.height) };
};

/** Starts the canvas. Call once from the canvas page's script. */
export function startCanvas(adapter: CanvasAdapter, options: CanvasOptions = {}): void {
  const win = window;
  const doc = document;
  const root = doc.documentElement;
  const main = options.main ?? doc.querySelector("main") ?? doc.body;
  const style = doc.createElement("style");
  style.textContent = BRIDGE_CSS + (adapter.css ?? "");
  doc.head.append(style);

  // Opened on its own, the page explains itself and does nothing else.
  if (win.parent === win) {
    const note = doc.createElement("p");
    note.className = "studio-standalone";
    note.textContent = "This page is the Studio canvas of this site: the Studio admin shows your drafts on it while you edit. There is nothing to see here on its own.";
    main.replaceChildren(note);
    return;
  }

  const meta = doc.querySelector<HTMLMetaElement>('meta[name="studio-origins"]')?.content ?? "";
  const allowed = (options.origins ?? meta.split(",")).map((o) => o.trim().replace(/\/+$/, "")).filter(Boolean);
  let parentOrigin: string | null = null;
  /** What the Studio said it can do, in its `hello`. */
  let studio: Capabilities = {};
  let content: Snapshot = { site: null, entries: {}, singletons: {}, assets: {}, visibility: null };
  let request: Extract<StudioMessage, { type: "render" }> | null = null;
  let renderSeq = 0;
  let rev = 0;
  let mode: CanvasMode = "edit";
  let last: CanvasPage | null = null;
  let editing: Editing | null = null;
  let highlights: Target[] = [];
  let hoverKey = "";
  let pending: { path: string; x: number; y: number; pointerId: number } | null = null;
  let dragging = false;
  let justDragged = false;
  let autoScroll = 0;
  let layoutQueued = false;
  let routesQueued = false;
  const state: Applied = { head: "", tail: "", shell: "", headNodes: [], tailNodes: [], shellNodes: [], anchor: null, parts: [], bodyClass: "", theme: "", docKey: "" };
  /** The element the parts are in. */
  const container = (): ParentNode => state.anchor?.parentNode ?? main;

  const post = (message: CanvasMessage) => {
    if (!parentOrigin) return;
    win.parent.postMessage({ ...message, studio: PROTOCOL }, parentOrigin);
  };

  // Applying a page --------------------------------------------------------------------------

  const annotateIn = (region: "head" | "main" | "tail" | "shell", page: CanvasPage) => (frag: DocumentFragment) => {
    try {
      adapter.annotate?.(frag, region, page);
    } catch {
      // Annotations are a convenience; the markup still renders.
    }
  };

  /** A part's nodes, as they go into the page: no wrapper, so the site's sibling selectors still match. */
  function nodesOf(part: CanvasPart, page: CanvasPage): ChildNode[] {
    return [...parse(doc, part.html, annotateIn("main", page)).childNodes];
  }

  function markerIn(frag: DocumentFragment): Comment | null {
    const walker = doc.createTreeWalker(frag, 128 /* SHOW_COMMENT */);
    const text = PARTS_MARKER.slice(4, -3);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) if ((n as Comment).data === text) return n as Comment;
    return null;
  }

  function applyTheme(theme: ThemeName) {
    if (state.theme === theme) return;
    state.theme = theme;
    if (adapter.applyTheme) adapter.applyTheme(theme);
    else {
      root.dataset.theme = theme;
      root.style.colorScheme = theme;
    }
  }

  function apply(page: CanvasPage) {
    if (page.lang) root.lang = page.lang;
    root.classList.toggle("studio-edit", mode === "edit");
    applyTheme(page.theme);
    const bodyClass = page.bodyClass ?? "";
    if (state.bodyClass !== bodyClass) {
      if (bodyClass) doc.body.className = bodyClass;
      else doc.body.removeAttribute("class");
      state.bodyClass = bodyClass;
    }
    const changed = { head: false, main: false, tail: false, shell: false };
    const docKey = page.document ? `${page.document.postType}:${page.document.id}` : `route:${page.route}`;
    const docChanged = state.docKey !== docKey;
    if (docChanged) {
      // Another document: identical markup may carry other targets, so everything is parsed again.
      state.docKey = docKey;
      state.head = "\u0000";
      state.tail = "\u0000";
      state.shell = "\u0000";
      for (const p of state.parts) for (const n of p.nodes) n.remove();
      state.parts = [];
    }
    const locked = editing?.partKey ?? null;
    // A shell is the whole body: the parts move into its marked place. While anything is being
    // typed in place it waits (moving the parts would take the caret away), and catches up after.
    const shell = page.shell ?? "";
    let moved = false;
    if (state.shell !== shell && (!locked || docChanged)) {
      for (const n of state.shellNodes) n.remove();
      state.shellNodes = [];
      state.anchor = null;
      if (shell) {
        for (const n of [...state.headNodes, ...state.tailNodes]) n.remove();
        state.headNodes = [];
        state.tailNodes = [];
        const frag = parse(doc, shell, annotateIn("shell", page));
        state.anchor = markerIn(frag);
        state.shellNodes = [...frag.childNodes];
        doc.body.prepend(frag);
      }
      state.shell = shell;
      state.head = state.tail = "\u0000";
      changed.shell = true;
      moved = true;
    }
    const head = shell ? "" : (page.head ?? "");
    if (!shell && state.head !== head) {
      for (const n of state.headNodes) n.remove();
      const frag = parse(doc, head, annotateIn("head", page));
      state.headNodes = [...frag.childNodes];
      main.before(frag);
      state.head = head;
      changed.head = true;
    }
    const same = state.parts.length === page.main.length && state.parts.every((p, i) => p.key === page.main[i]!.key);
    if (same && !moved) {
      page.main.forEach((part, i) => {
        const old = state.parts[i]!;
        if (old.html === part.html || part.key === locked) return;
        const nodes = nodesOf(part, page);
        // In the old part's place: before its first node, else before the next part that has one.
        const next = [old, ...state.parts.slice(i + 1)].flatMap((p) => p.nodes).find((n) => n.parentNode) ?? state.anchor;
        if (next) next.before(...nodes);
        else if (shell) doc.body.append(...nodes);
        else main.append(...nodes);
        for (const n of old.nodes) n.remove();
        state.parts[i] = { key: part.key, html: part.html, nodes };
        changed.main = true;
      });
    } else {
      // Parts that did not change keep their nodes (and their loaded pictures).
      const parts = page.main.map((part, i) => {
        const old = same ? state.parts[i] : undefined;
        return old && (old.html === part.html || part.key === locked) ? old : { key: part.key, html: part.html, nodes: nodesOf(part, page) };
      });
      const kept = new Set(parts.flatMap((p) => p.nodes));
      for (const p of state.parts) for (const n of p.nodes) if (!kept.has(n)) n.remove();
      const all = parts.flatMap((p) => p.nodes);
      if (state.anchor) state.anchor.before(...all);
      else if (shell) doc.body.append(...all);
      else main.replaceChildren(...all);
      state.parts = parts;
      changed.main = true;
      if (editing && !editing.el.isConnected) stopEditing(false);
    }
    const tail = shell ? "" : (page.tail ?? "");
    if (!shell && state.tail !== tail && locked !== "__tail") {
      for (const n of state.tailNodes) n.remove();
      const frag = parse(doc, tail, annotateIn("tail", page));
      state.tailNodes = [...frag.childNodes];
      doc.body.append(frag);
      state.tail = tail;
      changed.tail = true;
    }
    if (page.title !== undefined) doc.title = page.title;
    try {
      adapter.afterApply?.(changed, mode);
    } catch {
      // A site script error never breaks the canvas.
    }
  }

  // Measuring --------------------------------------------------------------------------------

  function layout(): Layout {
    const blocks: BlockBox[] = [];
    const others: NodeBox[] = [];
    const byBlock = new Map<Element, BlockBox>();
    const byTarget = new Map<string, BlockBox>();
    for (const el of doc.querySelectorAll<HTMLElement>("[data-studio-node]")) {
      const target = parseTarget(el.getAttribute("data-studio-target"));
      const kind = el.getAttribute("data-studio-node") as NodeBox["kind"];
      if (!target) continue;
      const rect = rectOf(el);
      if (!rect) continue;
      const type = el.getAttribute("data-studio-type") ?? undefined;
      const label = el.getAttribute("data-studio-label") ?? undefined;
      if (kind === "block") {
        // A block drawn as several sibling elements (a list split into years) is one box around them all.
        const same = byTarget.get(targetKey(target));
        if (same) {
          const r = same.rect;
          const x = Math.min(r.x, rect.x);
          const y = Math.min(r.y, rect.y);
          same.rect = { x, y, w: round(Math.max(r.x + r.w, rect.x + rect.w) - x), h: round(Math.max(r.y + r.h, rect.y + rect.h) - y) };
          byBlock.set(el, same);
          continue;
        }
        const box: BlockBox = { path: target.path, target, type: type ?? "", label, rect, fields: [], entries: [] };
        blocks.push(box);
        byBlock.set(el, box);
        byTarget.set(targetKey(target), box);
        continue;
      }
      const blockEl = el.parentElement?.closest('[data-studio-node="block"]');
      const box: NodeBox = { kind, target, type, label, rect };
      const parent = blockEl ? byBlock.get(blockEl) : undefined;
      if (parent) {
        box.parent = parent.path;
        parent.entries.push(box);
      } else others.push(box);
    }
    for (const el of doc.querySelectorAll<HTMLElement>("[data-studio-field]")) {
      const target = parseTarget(el.getAttribute("data-studio-field"));
      const rect = target && rectOf(el);
      if (!target || !rect) continue;
      const edit = (el.getAttribute("data-studio-edit") as FieldBox["edit"]) || "text";
      const blockEl = el.closest('[data-studio-node="block"]');
      const parent = blockEl ? byBlock.get(blockEl) : undefined;
      if (parent) parent.fields.push({ target, rect, edit });
      else others.push({ kind: "field", target, rect });
    }
    return {
      rev,
      scroll: { x: Math.round(win.scrollX), y: Math.round(win.scrollY) },
      viewport: { w: win.innerWidth, h: win.innerHeight },
      height: Math.ceil(Math.max(doc.documentElement.scrollHeight, doc.body.scrollHeight)),
      blocks,
      others,
    };
  }

  function queueLayout() {
    if (layoutQueued || !last) return;
    layoutQueued = true;
    requestAnimationFrame(() => {
      layoutQueued = false;
      post({ type: "layout", ...layout() });
    });
  }

  // Rendering --------------------------------------------------------------------------------

  const context = (annotateNodes: boolean): RenderContext => ({ mode, device: request?.device, theme: request?.theme ?? null, annotate: annotateNodes });

  async function render(scrollTop: boolean) {
    if (!request) return;
    const n = ++renderSeq;
    const req = request;
    try {
      const page = await adapter.render(content, req.request, context(true));
      if (n !== renderSeq) return;
      rev = req.rev;
      last = page;
      apply(page);
      if (scrollTop) win.scrollTo(0, 0);
      for (const img of doc.body.querySelectorAll("img")) if (!img.complete) img.addEventListener("load", queueLayout, { once: true });
      post({ type: "rendered", route: page.route, title: page.title ?? "", theme: page.theme, document: page.document, ...(page.locale ? { locale: page.locale } : {}), ...layout() });
    } catch (err) {
      post({ type: "error", message: err instanceof Error ? err.message : String(err) });
    }
  }

  async function previewBlock(message: Extract<StudioMessage, { type: "previewBlock" }>) {
    if (!adapter.previewBlock) return;
    const n = ++renderSeq;
    mode = "preview";
    try {
      const page = await adapter.previewBlock(content, message.block, { mode: "preview", theme: message.theme, annotate: false });
      if (n !== renderSeq) return;
      last = page;
      apply(page);
      const box = container();
      requestAnimationFrame(() => post({ type: "preview", rev: message.rev, height: Math.ceil((box instanceof Element ? box : main).getBoundingClientRect().height) }));
    } catch (err) {
      post({ type: "error", message: err instanceof Error ? err.message : String(err) });
    }
  }

  function queueRoutes() {
    if (routesQueued || !adapter.routes) return;
    routesQueued = true;
    setTimeout(async () => {
      routesQueued = false;
      try {
        post({ type: "routes", routes: await adapter.routes!(content) });
      } catch {
        // Routes are a convenience; the Studio falls back to its own list.
      }
    }, 120);
  }

  // Hits -------------------------------------------------------------------------------------

  function hitsAt(start: Element | null): Hit[] {
    const hits: Hit[] = [];
    for (let el: Element | null = start; el && el !== doc.body; el = el.parentElement) {
      const field = el.getAttribute("data-studio-field");
      if (field) {
        const target = parseTarget(field);
        if (target) hits.push({ kind: "field", target, edit: (el.getAttribute("data-studio-edit") as FieldBox["edit"]) || "text" });
        continue;
      }
      const node = el.getAttribute("data-studio-node") as NodeBox["kind"] | null;
      if (node) {
        const target = parseTarget(el.getAttribute("data-studio-target"));
        if (target) hits.push({ kind: node, target, type: el.getAttribute("data-studio-type") ?? undefined });
      }
    }
    return hits;
  }

  const fieldElement = (target: Target) => doc.querySelector<HTMLElement>(`[data-studio-field="${CSS.escape(targetKey(target))}"]`);
  const nodeElement = (target: Target) => doc.querySelector<HTMLElement>(`[data-studio-target="${CSS.escape(targetKey(target))}"]`) ?? fieldElement(target);

  // Inline editing ---------------------------------------------------------------------------

  function partKeyOf(el: Element): string | null {
    const within = (nodes: ChildNode[]) => nodes.some((n) => n === el || n.contains(el));
    for (const p of state.parts) if (within(p.nodes)) return p.key;
    if (within(state.tailNodes)) return "__tail";
    if (within(state.shellNodes)) return "__shell";
    return null;
  }

  function startEditing(el: HTMLElement) {
    if (!adapter.capabilities.inlineEdit || mode !== "edit") return;
    const target = parseTarget(el.getAttribute("data-studio-field"));
    if (!target) return;
    if (el.getAttribute("data-studio-edit") !== "text") return;
    stopEditing(true);
    const original = el.textContent ?? "";
    el.contentEditable = "plaintext-only";
    if (el.contentEditable !== "plaintext-only") el.contentEditable = "true";
    el.setAttribute("data-studio-editing", "");
    el.spellcheck = true;
    el.focus();
    const range = doc.createRange();
    range.selectNodeContents(el);
    const sel = doc.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    const onInput = () => post({ type: "inlineEdit", target, value: (el.textContent ?? "").replace(/\s+/g, " "), phase: "input" });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Enter") {
        e.preventDefault();
        stopEditing(true);
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        stopEditing(false);
      }
    };
    const onPaste = (e: ClipboardEvent) => {
      // Plain text only, on one line.
      e.preventDefault();
      const text = (e.clipboardData?.getData("text/plain") ?? "").replace(/\s+/g, " ");
      doc.execCommand("insertText", false, text);
    };
    const onBlur = () => stopEditing(true);
    el.addEventListener("input", onInput);
    el.addEventListener("keydown", onKey);
    el.addEventListener("paste", onPaste);
    el.addEventListener("blur", onBlur);
    editing = {
      el,
      target,
      original,
      partKey: partKeyOf(el),
      cleanup: () => {
        el.removeEventListener("input", onInput);
        el.removeEventListener("keydown", onKey);
        el.removeEventListener("paste", onPaste);
        el.removeEventListener("blur", onBlur);
      },
    };
  }

  function stopEditing(commit: boolean) {
    const cur = editing;
    if (!cur) return;
    editing = null;
    cur.cleanup();
    cur.el.removeAttribute("contenteditable");
    cur.el.removeAttribute("data-studio-editing");
    doc.getSelection()?.removeAllRanges();
    const value = (cur.el.textContent ?? "").replace(/\s+/g, " ");
    if (!commit) cur.el.textContent = cur.original;
    post({ type: "inlineEdit", target: cur.target, value: commit ? value : cur.original, phase: commit ? "commit" : "cancel" });
    // The part was kept as it was while typing; bring it up to date with the latest render.
    if (last) apply(last);
    queueLayout();
  }

  // Dragging ---------------------------------------------------------------------------------

  function endDrag(x: number, y: number, cancelled: boolean) {
    if (!dragging) return;
    dragging = false;
    autoScroll = 0;
    root.classList.remove("studio-dragging");
    for (const el of doc.querySelectorAll(".studio-drag-source")) el.classList.remove("studio-drag-source");
    justDragged = true;
    setTimeout(() => (justDragged = false), 60);
    post({ type: "dragEnd", x, y, cancelled });
  }

  function tickScroll() {
    if (!dragging) return;
    if (autoScroll) win.scrollBy(0, autoScroll);
    requestAnimationFrame(tickScroll);
  }

  // Events -----------------------------------------------------------------------------------

  const editable = () => mode === "edit" && Boolean(last);

  doc.addEventListener(
    "pointermove",
    (e) => {
      if (pending && !dragging) {
        if (Math.hypot(e.clientX - pending.x, e.clientY - pending.y) > 6) {
          const p = pending;
          pending = null;
          dragging = true;
          try {
            doc.body.setPointerCapture(p.pointerId);
          } catch {
            // Already released.
          }
          root.classList.add("studio-dragging");
          for (const el of doc.querySelectorAll(`[data-studio-node="block"][data-studio-target$=":${CSS.escape(p.path)}"]`)) el.classList.add("studio-drag-source");
          post({ type: "dragStart", rev, path: p.path, x: p.x, y: p.y });
          requestAnimationFrame(tickScroll);
        }
        return;
      }
      if (dragging) {
        autoScroll = e.clientY < 64 ? -14 : e.clientY > win.innerHeight - 64 ? 14 : 0;
        post({ type: "dragMove", x: e.clientX, y: e.clientY });
        return;
      }
      if (!editable() || editing) return;
      const hits = hitsAt(e.target as Element);
      const key = hits.map((h) => `${h.kind}|${targetKey(h.target)}`).join(",");
      if (key === hoverKey) return;
      hoverKey = key;
      post({ type: "hover", rev, hits: hits.length ? hits : null });
    },
    { capture: true, passive: true },
  );
  root.addEventListener("pointerleave", () => {
    if (hoverKey) {
      hoverKey = "";
      post({ type: "hover", rev, hits: null });
    }
  });
  doc.addEventListener(
    "pointerdown",
    (e) => {
      post({ type: "pointerdown" });
      if (!editable() || e.button !== 0 || !adapter.capabilities.blocks) return;
      const target = e.target as Element;
      if (target.closest("[data-studio-editing]") || target.closest('[data-studio-node="item"]')) return;
      const block = target.closest('[data-studio-node="block"]');
      const t = parseTarget(block?.getAttribute("data-studio-target"));
      if (t) pending = { path: t.path, x: e.clientX, y: e.clientY, pointerId: e.pointerId };
    },
    true,
  );
  doc.addEventListener(
    "pointerup",
    (e) => {
      pending = null;
      if (dragging) endDrag(e.clientX, e.clientY, false);
    },
    true,
  );
  // A press on a link or an image of a block drags the block, not the link: the browser's own
  // drag would take the pointer away from the canvas. Text being edited keeps its own.
  doc.addEventListener(
    "dragstart",
    (e) => {
      if (!editable() || (e.target instanceof Element && e.target.closest("[data-studio-editing]"))) return;
      e.preventDefault();
    },
    true,
  );
  doc.addEventListener("pointercancel", (e) => {
    pending = null;
    if (dragging) endDrag(e.clientX, e.clientY, true);
  });
  /** Where a link goes, as `navigate` says it; null for one that goes nowhere. */
  const linkOf = (link: Element): { href: string; external: boolean } | null => {
    const href = link.getAttribute("href") ?? "";
    if (!href || href.startsWith("#")) return null;
    try {
      return { href, external: new URL(href, win.location.href).origin !== win.location.origin };
    } catch {
      return null;
    }
  };
  // A middle click on a link: the page in a new tab, as in a browser.
  doc.addEventListener(
    "auxclick",
    (e) => {
      const link = e.button === 1 && (mode === "preview" || !last) ? (e.target as Element).closest("a") : null;
      const to = link && linkOf(link);
      if (!to) return;
      e.preventDefault();
      post({ type: "navigate", ...to, newTab: true });
    },
    true,
  );
  // A right-click on a link: Studio's own menu, when the Studio has one (`linkMenu` in its hello).
  doc.addEventListener(
    "contextmenu",
    (e) => {
      if (!studio.linkMenu || !(mode === "preview" || !last)) return;
      const link = (e.target as Element).closest("a");
      const to = link && linkOf(link);
      if (!to) return;
      e.preventDefault();
      post({ type: "linkMenu", ...to, x: e.clientX, y: e.clientY });
    },
    true,
  );
  doc.addEventListener(
    "click",
    (e) => {
      const target = e.target as Element;
      if (editing?.el.contains(target)) return;
      const link = target.closest("a");
      if (mode === "preview" || !last) {
        if (link) {
          e.preventDefault();
          const href = link.getAttribute("href") ?? "";
          if (href.startsWith("#")) {
            doc.getElementById(decodeURIComponent(href.slice(1)))?.scrollIntoView({ behavior: "smooth" });
            return;
          }
          const to = linkOf(link);
          // ⌘, Ctrl or Shift and a click: the page in a new tab of Studio's canvas, as in a browser.
          if (to) post({ type: "navigate", ...to, ...(e.metaKey || e.ctrlKey || e.shiftKey ? { newTab: true } : {}) });
        }
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      if (justDragged) return;
      post({ type: "select", rev, hits: hitsAt(target), detail: e.detail, shift: e.shiftKey });
    },
    true,
  );
  doc.addEventListener(
    "dblclick",
    (e) => {
      if (!editable()) return;
      const field = (e.target as Element).closest<HTMLElement>("[data-studio-field]");
      if (!field) return;
      e.preventDefault();
      if (field.getAttribute("data-studio-edit") === "text") startEditing(field);
    },
    true,
  );
  doc.addEventListener("submit", (e) => e.preventDefault(), true);
  // Studio's shortcuts work with the focus in the page: they go to Studio as `key` messages. That
  // includes ⌘− ⌘= ⌘0, so Studio zooms its own browser; preventDefault keeps the browser from
  // zooming this frame as well. (A Studio that does not know a key ignores it.)
  doc.addEventListener(
    "keydown",
    (e) => {
      if (editing) return;
      const mod = e.metaKey || e.ctrlKey;
      const key = e.key.toLowerCase();
      const shortcut = (mod && ["s", "z", "y", "k", "p", ".", "-", "_", "=", "+", "0"].includes(key)) || ["escape", "delete", "backspace", "?"].includes(key);
      if (!shortcut) return;
      if (mod) e.preventDefault();
      post({ type: "key", key: e.key, code: e.code, meta: e.metaKey, ctrl: e.ctrlKey, shift: e.shiftKey, alt: e.altKey });
    },
    true,
  );
  win.addEventListener("scroll", queueLayout, { passive: true });
  win.addEventListener("resize", queueLayout);
  doc.fonts?.addEventListener?.("loadingdone", queueLayout);
  if ("ResizeObserver" in win) new ResizeObserver(queueLayout).observe(doc.body);

  // Messages ---------------------------------------------------------------------------------

  const asTarget = (v: unknown): Target | null =>
    isObject(v) && typeof v.postType === "string" && typeof v.id === "string" && typeof v.path === "string" ? { postType: v.postType, id: v.id, path: v.path } : null;

  win.addEventListener("message", (event: MessageEvent) => {
    if (event.source !== win.parent) return;
    const m = event.data as unknown;
    if (!isObject(m) || m.studio !== PROTOCOL || typeof m.type !== "string") return;
    if (!parentOrigin) {
      if (m.type !== "hello") return;
      const origin = event.origin.replace(/\/+$/, "");
      if (allowed.length && !allowed.includes(origin)) return;
      if (!Array.isArray(m.protocol) || !m.protocol.includes(PROTOCOL)) return;
      parentOrigin = event.origin;
    } else if (event.origin !== parentOrigin) return;

    switch (m.type) {
      case "hello":
        studio = isObject(m.capabilities) ? (m.capabilities as Capabilities) : {};
        post({ type: "ready", protocol: PROTOCOL, manifest: adapter.manifest, capabilities: adapter.capabilities });
        break;
      case "snapshot":
        if (isObject(m.content)) {
          const c = m.content as Partial<Snapshot>;
          content = {
            site: (c.site as SnapshotSite | null) ?? null,
            entries: isObject(c.entries) ? (c.entries as Snapshot["entries"]) : {},
            singletons: isObject(c.singletons) ? (c.singletons as Snapshot["singletons"]) : {},
            ...(isObject(c.singletonsByLocale) ? { singletonsByLocale: c.singletonsByLocale as NonNullable<Snapshot["singletonsByLocale"]> } : {}),
            assets: isObject(c.assets) ? (c.assets as Snapshot["assets"]) : {},
            visibility: isObject(c.visibility) ? (c.visibility as Data) : null,
          };
          queueRoutes();
        }
        break;
      case "patch": {
        const entries = { ...content.entries };
        const singletons = { ...content.singletons };
        const byLocale = content.singletonsByLocale ? { ...content.singletonsByLocale } : undefined;
        const site = "site" in m ? ((m.site as SnapshotSite | null) ?? null) : content.site;
        if (Array.isArray(m.removals)) {
          for (const r of m.removals) {
            if (!isObject(r) || typeof r.postType !== "string" || typeof r.id !== "string") continue;
            if (entries[r.postType]) entries[r.postType] = entries[r.postType]!.filter((e) => e.id !== r.id);
            if (singletons[r.postType]?.id === r.id) singletons[r.postType] = null;
            const per = byLocale?.[r.postType];
            if (per && Object.values(per).some((e) => e.id === r.id)) byLocale![r.postType] = Object.fromEntries(Object.entries(per).filter(([, e]) => e.id !== r.id));
          }
        }
        if (Array.isArray(m.upserts)) {
          for (const e of m.upserts as SnapshotEntry[]) {
            if (!isObject(e) || typeof e.postType !== "string" || typeof e.id !== "string" || !isObject(e.data)) continue;
            if (e.postType in singletons || byLocale?.[e.postType]) {
              // Another language's singleton goes beside the default one, never over it.
              const locale = typeof e.locale === "string" && e.locale ? e.locale : site?.defaultLocale || "";
              if (byLocale) byLocale[e.postType] = { ...(byLocale[e.postType] ?? {}), [locale]: e };
              if (!site?.defaultLocale || locale === site.defaultLocale || singletons[e.postType]?.id === e.id) singletons[e.postType] = e;
              continue;
            }
            const list = entries[e.postType] ? [...entries[e.postType]!] : [];
            const i = list.findIndex((x) => x.id === e.id);
            if (i >= 0) list[i] = e;
            else list.push(e);
            entries[e.postType] = list;
          }
        }
        content = {
          ...content,
          entries,
          singletons,
          ...(byLocale ? { singletonsByLocale: byLocale } : {}),
          ...(isObject(m.assets) ? { assets: m.assets as Snapshot["assets"] } : {}),
          ...("site" in m ? { site: (m.site as SnapshotSite | null) ?? null } : {}),
          ...("visibility" in m ? { visibility: isObject(m.visibility) ? (m.visibility as Data) : null } : {}),
        };
        queueRoutes();
        break;
      }
      case "render": {
        const r = m as unknown as Extract<StudioMessage, { type: "render" }>;
        if (!isObject(r.request) || typeof r.rev !== "number") return;
        const routeChanged = JSON.stringify(request?.request) !== JSON.stringify(r.request);
        mode = r.mode === "preview" ? "preview" : "edit";
        if (mode === "preview" && editing) stopEditing(true);
        request = r;
        if (routeChanged && editing) stopEditing(true);
        void render(r.scroll === "top" || (routeChanged && r.scroll !== "keep"));
        break;
      }
      case "previewBlock":
        if (isObject(m.block)) void previewBlock(m as unknown as Extract<StudioMessage, { type: "previewBlock" }>);
        break;
      case "highlight":
        highlights = Array.isArray(m.targets) ? (m.targets.map(asTarget).filter(Boolean) as Target[]) : [];
        if (highlights[0]) {
          const el = nodeElement(highlights[0]);
          const r = el?.getBoundingClientRect();
          if (el && r && (r.bottom < 0 || r.top > win.innerHeight)) el.scrollIntoView({ block: "center" });
        }
        queueLayout();
        break;
      case "scrollTo": {
        const t = asTarget(m.target);
        const behavior: ScrollBehavior = m.smooth === false ? "auto" : "smooth";
        if (t) {
          const el = nodeElement(t);
          const r = el?.getBoundingClientRect();
          if (el && r && (!m.ifNeeded || r.bottom < 0 || r.top > win.innerHeight)) el.scrollIntoView({ block: "center", behavior });
        } else if (typeof m.top === "number") win.scrollTo({ top: m.top, behavior });
        break;
      }
      case "scrollBy":
        if (typeof m.dy === "number") win.scrollBy(0, Math.max(-60, Math.min(60, m.dy)));
        break;
      case "dragStop":
        // Studio took the drag over (the pointer reached its side): stop without a dragEnd.
        if (dragging) {
          dragging = false;
          autoScroll = 0;
          root.classList.remove("studio-dragging");
          for (const el of doc.querySelectorAll(".studio-drag-source")) el.classList.remove("studio-drag-source");
          justDragged = true;
          setTimeout(() => (justDragged = false), 60);
        }
        pending = null;
        break;
      case "beginEdit": {
        const t = asTarget(m.target);
        const el = t && fieldElement(t);
        if (el) startEditing(el);
        break;
      }
      case "endEdit":
        stopEditing(m.commit !== false);
        break;
      case "buildInfo":
        if (!adapter.capabilities.buildInfo) break;
        fetch(adapter.buildInfoUrl ?? "/studio-build.json", { cache: "no-store", credentials: "omit" })
          .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))))
          .then((info: unknown) => post({ type: "build", builtAt: isObject(info) && typeof info.builtAt === "string" ? info.builtAt : null }))
          .catch((err: unknown) => post({ type: "build", builtAt: null, error: err instanceof Error ? err.message : "unreadable" }));
        break;
      case "listRoutes":
        queueRoutes();
        break;
    }
  });
}
