/**
 * Studio's side of the Studio Canvas Protocol (CANVAS.md): one `CanvasLink` per canvas iframe. It
 * says `hello` until the site's canvas page answers `ready`, then keeps the page's copy of the
 * drafts in step (a full `snapshot` once, `patch`es after) and asks it to `render`. Messages are
 * accepted only from that iframe's window and the canvas origin; they are sent to that origin only.
 */
import type { CanvasManifest, CanvasMessage, Capabilities, Snapshot, SnapshotAsset, SnapshotEntry, StudioMessage } from "../../canvas/bridge";
import { mediaHref } from "../lib/api";
import type { Entry, Store } from "../lib/store";
import type { Data, MediaAsset } from "../lib/types";

export const PROTOCOL = 1;
const HELLO_EVERY = 250;
/** After the page has loaded, a canvas answers at once; anything else (a 404 page, a site without a canvas) never does. */
const GIVE_UP_AFTER = 4000;
/** A page that does not even load. */
const LOAD_TIMEOUT = 12000;

export interface LinkHandlers {
  onReady(manifest: CanvasManifest, capabilities: Capabilities): void;
  onMessage(message: CanvasMessage): void;
  onFail(reason: string, kind: "load" | "hello"): void;
}

function toSnapshotEntry(e: Entry, locale: string): SnapshotEntry {
  return {
    id: e.id,
    postType: e.postType,
    slug: e.slug,
    locale,
    publicUrl: e.publicUrl ?? "",
    status: e.status,
    publishedAt: e.publishedAt,
    updatedAt: e.updatedAt,
    rev: e.rev,
    data: e.data,
    ...(e.translationGroupId ? { translationGroupId: e.translationGroupId } : {}),
  };
}

function assetsOf(assets: MediaAsset[]): Record<string, SnapshotAsset> {
  const out: Record<string, SnapshotAsset> = {};
  for (const a of assets) out[a.id] = { url: mediaHref(a.id), mimeType: a.mimeType, kind: a.kind, alt: a.defaultAlt, width: a.width, height: a.height };
  return out;
}

/** An entry's language as the canvas is told it. */
const localeOf = (s: Store, e: Entry) => s.localeOf(e) || "en";

/**
 * Does the canvas get every language? Only one that renders them (`capabilities.languages`), and
 * only on a multilingual site; any other gets the default language, exactly as before languages.
 */
export const allLanguages = (s: Store, capabilities: Capabilities) => s.multilingual && capabilities.languages === true;

/** The entries the canvas holds: every language's, or the default language's (`all` false). */
function liveEntries(s: Store, all: boolean): Map<string, Entry> {
  const live = new Map<string, Entry>();
  for (const e of s.entries.values()) if (!e.removed && (all || s.inDefaultLocale(e))) live.set(e.id, e);
  return live;
}

/**
 * Everything the canvas renders from (CANVAS.md §5). With `all` (a canvas that renders every
 * language), collections hold the entries of every language, the default language's first, and
 * `singletonsByLocale` every language's singleton; otherwise the default language only.
 */
export function buildSnapshot(s: Store, all = false): Snapshot {
  const entries: Record<string, SnapshotEntry[]> = {};
  const singletons: Record<string, SnapshotEntry | null> = {};
  const byLocale: Record<string, Record<string, SnapshotEntry>> = {};
  const locales = all ? s.locales : [undefined];
  for (const pt of s.schema.postTypes) {
    if (pt.kind === "singleton") {
      const e = s.singleton(pt.slug);
      singletons[pt.slug] = e && !e.removed ? toSnapshotEntry(e, localeOf(s, e)) : null;
      if (!all) continue;
      byLocale[pt.slug] = {};
      for (const l of s.locales) {
        const x = s.singleton(pt.slug, l);
        if (x && !x.removed) byLocale[pt.slug]![l] = toSnapshotEntry(x, l);
      }
    } else entries[pt.slug] = locales.flatMap((l) => s.list(pt.slug, l).map((e) => toSnapshotEntry(e, localeOf(s, e))));
  }
  return {
    site: s.site ? { slug: s.site.slug, name: s.site.name, baseUrl: s.site.baseUrl ?? "", defaultLocale: s.site.defaultLocale || "en", locales: s.site.locales ?? [] } : null,
    entries,
    singletons,
    ...(all ? { singletonsByLocale: byLocale } : {}),
    assets: assetsOf(s.assets),
    visibility: s.visibility,
  };
}

export class CanvasLink {
  readonly origin: string;
  ready = false;
  manifest: CanvasManifest = {};
  capabilities: Capabilities = {};
  private hello: ReturnType<typeof setInterval> | null = null;
  private giveUp: ReturnType<typeof setTimeout> | null = null;
  /** What the canvas holds: per entry, the data object and slug last sent. */
  private sent = new Map<string, { data: Data; slug: string; postType: string }>();
  private sentAssets: MediaAsset[] | null = null;
  private sentSite: unknown = null;
  private sentVisibility: unknown = null;
  /** Whether the canvas holds every language (see `allLanguages`). */
  private sentAll = false;
  private disposed = false;

  constructor(
    private readonly frame: HTMLIFrameElement,
    readonly url: string,
    private readonly handlers: LinkHandlers,
  ) {
    this.origin = new URL(url, location.href).origin;
    window.addEventListener("message", this.onMessage);
    this.giveUp = setTimeout(() => {
      if (!this.ready && !this.disposed) this.handlers.onFail("The site's canvas page did not load.", "load");
    }, LOAD_TIMEOUT);
  }

  /** Call when the iframe has loaded (or early on mount): starts the handshake. */
  start(fromLoad = true) {
    if (this.disposed || this.ready) return;
    this.stopHello();
    this.sent.clear();
    this.sentAssets = null;
    const send = () => this.post({ type: "hello", protocol: [PROTOCOL], studio: "overtcms-studio/0.1", capabilities: { linkMenu: true } });
    send();
    this.hello = setInterval(send, HELLO_EVERY);
    this.giveUp = setTimeout(
      () => {
        this.stopHello();
        if (!this.ready) this.handlers.onFail(fromLoad ? "The site's canvas page did not answer." : "The site's canvas page did not load.", fromLoad ? "hello" : "load");
      },
      fromLoad ? GIVE_UP_AFTER : LOAD_TIMEOUT,
    );
  }

  private stopHello() {
    if (this.hello) clearInterval(this.hello);
    if (this.giveUp) clearTimeout(this.giveUp);
    this.hello = null;
    this.giveUp = null;
  }

  private onMessage = (event: MessageEvent) => {
    if (this.disposed || event.source !== this.frame.contentWindow || event.origin !== this.origin) return;
    const m = event.data as (CanvasMessage & { studio?: number }) | null;
    if (!m || typeof m !== "object" || m.studio !== PROTOCOL || typeof m.type !== "string") return;
    if (m.type === "ready") {
      if (this.ready) return;
      this.stopHello();
      this.ready = true;
      this.manifest = m.manifest && typeof m.manifest === "object" ? m.manifest : {};
      this.capabilities = m.capabilities && typeof m.capabilities === "object" ? m.capabilities : {};
      this.handlers.onReady(this.manifest, this.capabilities);
      return;
    }
    if (!this.ready) return;
    this.handlers.onMessage(m);
  };

  post(message: StudioMessage) {
    const win = this.frame.contentWindow;
    if (!win || this.disposed) return;
    win.postMessage({ ...message, studio: PROTOCOL }, this.origin);
  }

  /** Sends what changed since the last call: everything the first time. */
  sync(s: Store) {
    if (!this.ready) return;
    const all = allLanguages(s, this.capabilities);
    const live = liveEntries(s, all);
    // A site that gained or lost its second language: the canvas gets a fresh snapshot.
    if (this.sentAssets !== null && all !== this.sentAll) this.sentAssets = null;
    this.sentAll = all;
    if (this.sentAssets === null) {
      this.post({ type: "snapshot", content: buildSnapshot(s, all) });
      this.sent = new Map([...live.values()].map((e) => [e.id, { data: e.data, slug: e.slug, postType: e.postType }]));
      this.sentAssets = s.assets;
      this.sentSite = s.site;
      this.sentVisibility = s.visibility;
      return;
    }
    const upserts: SnapshotEntry[] = [];
    const removals: { postType: string; id: string }[] = [];
    for (const e of live.values()) {
      const was = this.sent.get(e.id);
      if (!was || was.data !== e.data || was.slug !== e.slug) {
        upserts.push(toSnapshotEntry(e, localeOf(s, e)));
        this.sent.set(e.id, { data: e.data, slug: e.slug, postType: e.postType });
      }
    }
    for (const [id, was] of [...this.sent]) {
      if (live.has(id)) continue;
      removals.push({ postType: was.postType, id });
      this.sent.delete(id);
    }
    const message: Extract<StudioMessage, { type: "patch" }> = { type: "patch" };
    if (upserts.length) message.upserts = upserts;
    if (removals.length) message.removals = removals;
    if (this.sentAssets !== s.assets) {
      message.assets = assetsOf(s.assets);
      this.sentAssets = s.assets;
    }
    if (this.sentSite !== s.site) {
      message.site = buildSnapshot(s, all).site;
      this.sentSite = s.site;
    }
    if (this.sentVisibility !== s.visibility) {
      message.visibility = s.visibility;
      this.sentVisibility = s.visibility;
    }
    if (Object.keys(message).length > 1) this.post(message);
  }

  dispose() {
    this.disposed = true;
    this.stopHello();
    window.removeEventListener("message", this.onMessage);
  }
}

/** The canvas page's address: STUDIO_CANVAS_URL (`off` for none), else `<site address>/studio-canvas`. */
export function canvasUrlOf(s: Store): string | null {
  const explicit = s.config.canvasUrl?.trim();
  if (explicit && /^(off|none|false)$/i.test(explicit)) return null;
  if (explicit) return explicit;
  const base = s.site?.baseUrl?.trim();
  if (!base || !/^https?:\/\//i.test(base)) return null;
  return `${base.replace(/\/+$/, "")}/studio-canvas`;
}

// A site without a canvas page answers 404 at its address. Studio remembers that for a day, so the
// next visits show the structured preview at once instead of asking again.
const MISSING_KEY = "studio:canvas-missing";
const MISSING_FOR = 24 * 60 * 60 * 1000;

export function canvasMissing(url: string | null): boolean {
  if (!url) return false;
  try {
    const v = JSON.parse(localStorage.getItem(MISSING_KEY) ?? "null") as { url?: string; at?: number } | null;
    return Boolean(v && v.url === url && typeof v.at === "number" && Date.now() - v.at < MISSING_FOR);
  } catch {
    return false;
  }
}

export function rememberCanvas(url: string, missing: boolean) {
  try {
    if (missing) localStorage.setItem(MISSING_KEY, JSON.stringify({ url, at: Date.now() }));
    else if (canvasMissing(url)) localStorage.removeItem(MISSING_KEY);
  } catch {
    // No storage: Studio asks every time.
  }
}
