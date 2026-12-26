/**
 * Studio's state: every entry of the site as a working copy, the undo history, autosave and
 * publishing. One module-level store; React reads it through `useStore()`.
 *
 * Saving. Every change is applied locally first (the canvas re-renders at once), then saved as a
 * draft: a debounced JSON merge patch per entry, one request in flight per entry, each carrying
 * the entry's `expectedVersion`. When Core answers `version_conflict` (someone saved in between),
 * the entry is re-read, our changes are laid over theirs (`merge3`) and the save is retried, with
 * a message saying so. Nothing typed here is ever dropped.
 *
 * Publishing publishes the entries whose draft differs from their published version (all, or the
 * ones picked), referenced post types first, then trashes what was deleted here. Deleting is
 * deferred to publish so it can be undone; references to a deleted entry are removed from other
 * drafts right away.
 *
 * Sites. The store holds one site at a time (`openSite`): switching sends every pending change
 * first, then forgets the previous site's entries, history and selection before loading the next,
 * so nothing of one site's drafts leaks into another. Every request goes to the site loaded.
 *
 * Undo groups. `group(label, fn)` (or `beginGroup`/`endGroup`) makes every change inside one
 * undo step, however many entries and edits it touches: a whole AI turn undoes at once.
 */
import { useSyncExternalStore } from "react";
import { ApiError, currentSite, delivery, forgetAssetUrls, noneIfRefused, rememberAssetUrls, setSite, siteApi, sites as sitesApi, type StudioConfig } from "./api";
import { activeCloudProject, isCloudMode, mintCloudWsTicket } from "./cloud";
import { buildSiteModel, postTypeOf, type CanvasManifest, type SiteModel } from "./model";
import { clone, diffPatch, isObject, looseEqual, merge3 } from "./patch";
import { allows, can, canEditEntry, type Action, type Capability } from "./permissions";
import { swapAsset, withoutReference } from "./refs";
import { wasPublished } from "./sync/contentPlan";
import type { AdminEntry, Data, EntryStatus, Issue, MediaAsset, PostType, PresenceEditor, Schema, SiteInfo, User } from "./types";

const key = (name: string) => `studio:${currentSite()}:${name}`;

function readJSON<T>(name: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key(name));
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}
function writeJSON(name: string, value: unknown) {
  try {
    localStorage.setItem(key(name), JSON.stringify(value));
  } catch {
    // Storage unavailable: this lasts for the session.
  }
}

/** Files above this go straight to storage through an upload intent (Core's direct limit is higher). */
export const DIRECT_UPLOAD_LIMIT = 4 * 1024 * 1024;

export interface Entry {
  id: string;
  postType: string;
  singleton: boolean;
  /** The entry's language. Absent (entries made in tests): the site's default language. */
  locale?: string;
  /** Shared by an entry's translations (Core sets it at creation); see `groupOf`. */
  translationGroupId?: string;
  slug: string;
  status: EntryStatus;
  version: number;
  /** The working copy: what the canvas shows. */
  data: Data;
  /** The draft Core holds, as last sent or read: the base every save is diffed against. */
  synced: Data;
  syncedSlug: string;
  /** What the live site shows, or null when never published. */
  published: Data | null;
  publishedSlug?: string;
  publishedAt?: string;
  scheduledAt?: string;
  unpublishAt?: string;
  publicUrl?: string;
  displayLabel?: string;
  createdBy?: string;
  createdAt: string;
  updatedAt: string;
  /** Bumped on every local change. */
  rev: number;
  /** Deleted in Studio; trashed in Core on the next publish. */
  removed: boolean;
}

interface Snap {
  data: Data;
  slug: string;
  removed: boolean;
}
interface Change {
  id: string;
  before: Snap;
  after: Snap;
}
interface Step {
  label: string;
  key?: string;
  at: number;
  changes: Change[];
  /** Set for groups opened with an id (an AI turn), so that one step can be undone later. */
  id?: string;
}

export interface Toast {
  id: number;
  text: string;
  tone: "info" | "success" | "error";
  action?: { label: string; run: () => void };
  href?: { label: string; url: string };
}

/** What the canvas shows: a page, any entry (a post's page, an item's preview), or a site route. */
export type View = { kind: "page"; id: string } | { kind: "entry"; postType: string; id: string } | { kind: "route"; path: string };

export type Selection =
  | { kind: "block"; page: string; index: number }
  | { kind: "item"; owner: string; field: string; index: number }
  | { kind: "entry"; id: string; page?: string; index?: number }
  | null;

export type Tab = "pages" | "layers" | "content" | "media" | "settings" | "schema" | "publish";

export type CanvasState = "none" | "connecting" | "ready" | "failed";

export interface Ui {
  tab: Tab;
  view: View | null;
  selection: Selection;
  hover: Selection;
  /** Canvas width in CSS pixels: 1440, 768, 390 or a custom width. */
  device: number;
  /** "fit" scales the canvas into the window; a number is a fixed zoom. */
  zoom: "fit" | number;
  canvasTheme: "light" | "dark" | null;
  preview: boolean;
  collection: string;
  item: string | null;
  writer: "write" | "split" | "preview";
  settingsSection: string;
  asset: string | null;
  /** Where the block palette inserts, on the page being edited. */
  palette: { index: number; x: number; y: number } | null;
  publishOpen: boolean;
  /** Publishing a local site live (src/desktop/CloudSync.tsx). */
  cloudSyncOpen: boolean;
  /** Signing in to an OvertCMS account from local Studio (src/desktop/CloudSync.tsx). */
  signInOpen: boolean;
  /** New Site modal opened from the native desktop File menu or elsewhere. */
  newSiteOpen: boolean;
  historyFor: string | null;
  commandOpen: boolean;
  helpOpen: boolean;
  /** The AI drawer (⌘J). */
  aiOpen: boolean;
  /** A field to focus in the properties panel (from a click on the canvas): its key. */
  focusField: string | null;
  /** The field focused in the properties panel, outlined on the canvas: `postType:id:path`. */
  fieldFocus: string | null;
  /** Compact windows (760–1023px): the left panel is open over the canvas. */
  flyout: boolean;
  /** Compact windows: the left panel stays open beside the canvas. Remembered on this device. */
  pinned: boolean;
  /** Compact windows: the properties panel is slid over from the right. */
  drawer: boolean;
}

export interface PublishItem {
  entry: Entry;
  kind: "new" | "changed" | "deleted";
  /** Was live once and was taken down: it only goes live again when the person names it. */
  takenDown?: boolean;
}

export interface PublishResult {
  published: Entry[];
  deleted: Entry[];
  failed: { entry: Entry; message: string; issues?: Issue[] }[];
}

const snap = (e: Entry): Snap => ({ data: e.data, slug: e.slug, removed: e.removed });
const isUnsaved = (e: Entry) => !looseEqual(e.data, e.synced) || e.slug !== e.syncedSlug;
/**
 * An entry with one step's change (`from` to `to`) made or taken back: only what that change touched
 * moves, and whatever somebody else has changed since stays as it is.
 */
const shifted = (cur: Snap, from: Snap, to: Snap): Snap => ({
  data: looseEqual(cur.data, from.data) ? to.data : merge3(from.data, cur.data, to.data),
  slug: cur.slug === from.slug ? to.slug : cur.slug,
  removed: cur.removed === from.removed ? to.removed : cur.removed,
});
const sameSnap = (a: Snap, b: Snap) => a.slug === b.slug && a.removed === b.removed && (a.data === b.data || looseEqual(a.data, b.data));

function readPinned(): boolean {
  try {
    return localStorage.getItem("studio:pinned") === "1";
  } catch {
    return false;
  }
}

const INITIAL_UI: Ui = {
  tab: "layers",
  view: null,
  selection: null,
  hover: null,
  device: 1440,
  zoom: "fit",
  canvasTheme: null,
  preview: false,
  collection: "",
  item: null,
  writer: "split",
  settingsSection: "",
  asset: null,
  palette: null,
  publishOpen: false,
  cloudSyncOpen: false,
  signInOpen: false,
  newSiteOpen: false,
  historyFor: null,
  commandOpen: false,
  helpOpen: false,
  aiOpen: false,
  focusField: null,
  fieldFocus: null,
  flyout: false,
  pinned: false,
  drawer: false,
};

interface UndoGroup {
  label: string;
  at: number;
  depth: number;
  changes: Change[];
  id?: string;
}

export class Store {
  user: User | null = null;
  config: StudioConfig = {};
  ready = false;
  loadError: string | null = null;
  schema: Schema = { components: [], postTypes: [] };
  manifest: CanvasManifest = {};
  model: SiteModel = buildSiteModel({ components: [], postTypes: [] });
  site: SiteInfo | null = null;
  /** The slug of the site loaded (or loading); null before one is opened. */
  slug: string | null = null;
  sites: SiteInfo[] = [];
  sitesLoaded = false;
  defaultSite: string | null = null;
  /** Every request of the site loaded goes here. */
  private api = siteApi("default");
  visibility: Data | null = null;
  assets: MediaAsset[] = [];
  entries = new Map<string, Entry>();
  /** Ids per post type in Core's creation order. */
  order = new Map<string, string[]>();
  /** Post types this account may not read. */
  unreadable = new Set<string>();
  errors = new Map<string, { message: string; issues?: Issue[] }>();
  saving = new Set<string>();
  offline = false;
  toasts: Toast[] = [];
  lastPublish: { at: number; count: number } | null = null;
  /** The live canvas: where it is and whether it answered. */
  canvas: { url: string | null; state: CanvasState; capabilities: Record<string, boolean>; attempt?: number } = { url: null, state: "none", capabilities: {} };
  /** When the live site was last built, as the canvas reports it after a publish. */
  build: { waitingSince: number | null; builtAt: string | null } = { waitingSince: null, builtAt: null };
  ui: Ui = { ...INITIAL_UI, pinned: readPinned() };
  /** The language the canvas shows ("" = the default). Read it through `viewLocale`. */
  private shownLocale = "";

  private undoStack: Step[] = [];
  private redoStack: Step[] = [];
  private openGroup: UndoGroup | null = null;
  /** The views handed to running AI turns: closed when the site is. */
  private writers = new Set<{ group: UndoGroup | null; open: boolean }>();
  /** Told when the tab, collection, item or settings section changes (the address follows). */
  onUiChange: ((before: Ui) => void) | null = null;
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private inflight = new Map<string, Promise<void>>();
  private again = new Set<string>();
  private retryCount = new Map<string, number>();
  private listeners = new Set<() => void>();
  private siteChangeListeners = new Set<(slug: string | null) => void>();
  private tick = 0;
  private toastId = 0;

  // Subscription ----------------------------------------------------------------------------

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  onSiteChange = (listener: (slug: string | null) => void) => {
    this.siteChangeListeners.add(listener);
    return () => {
      this.siteChangeListeners.delete(listener);
    };
  };
  private notifySiteChange() {
    for (const listener of this.siteChangeListeners) listener(this.slug);
  }
  getTick = () => this.tick;
  emit() {
    this.tick++;
    for (const listener of this.listeners) listener();
  }

  // Loading ---------------------------------------------------------------------------------

  /** Every site of this Core (for Home, Sites and the site switcher). */
  async loadSites(): Promise<SiteInfo[]> {
    if (isCloudMode() && !activeCloudProject()) return [];
    const list = await sitesApi.list();
    this.sites = list.sites ?? [];
    this.defaultSite = list.defaultSiteSlug ?? this.sites[0]?.slug ?? null;
    this.sitesLoaded = true;
    this.emit();
    return this.sites;
  }

  /**
   * Opens a site in the workspace. Pending changes of the site open now are sent first; when they
   * cannot be (offline, refused), the switch does not happen and this returns false. `gone`: the site
   * open now was moved to Trash, so there is nothing left to send to it.
   */
  async openSite(slug: string, { gone = false } = {}): Promise<boolean> {
    if (slug === this.slug) {
      // The same site again (after signing in anew, say): reload it, keeping unsaved changes.
      if (!this.ready && !this.loading) await this.load();
      return true;
    }
    if (this.slug && !gone) {
      const saved = await this.flush().catch(() => false);
      if (!saved) {
        this.toast(this.unsavedReason, "error");
        return false;
      }
    }
    this.forgetSite();
    this.slug = slug;
    setSite(slug);
    this.api = siteApi(slug);
    this.notifySiteChange();
    await this.load();
    return true;
  }

  /** Flushes and resets all loaded project/site state (used when switching Cloud projects). */
  async resetProject(): Promise<boolean> {
    if (this.slug) {
      const saved = await this.flush().catch(() => false);
      if (!saved) {
        this.toast(this.unsavedReason, "error");
        return false;
      }
    }
    this.startOver();
    return true;
  }

  /** Back to no site and no list, with nothing sent: another account signed in, and what was open or typed is not theirs. */
  startOver() {
    this.forgetSite();
    this.slug = null;
    this.sites = [];
    this.sitesLoaded = false;
    this.defaultSite = null;
    this.notifySiteChange();
    this.emit();
  }

  /** Forgets everything of the site loaded: entries, history, selection, canvas and messages. */
  private forgetSite() {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    this.again.clear();
    this.inflight.clear();
    this.undoStack = [];
    this.redoStack = [];
    this.openGroup = null;
    for (const w of this.writers) Object.assign(w, { group: null, open: false });
    this.writers.clear();
    this.entries.clear();
    this.order.clear();
    this.unreadable.clear();
    this.errors.clear();
    this.saving.clear();
    this.presence.clear();
    this.assets = [];
    forgetAssetUrls();
    this.schema = { components: [], postTypes: [] };
    this.manifest = {};
    this.model = buildSiteModel(this.schema);
    this.site = null;
    this.visibility = null;
    this.lastPublish = null;
    this.ready = false;
    this.loadError = null;
    this.canvas = { url: null, state: "none", capabilities: {} };
    this.build = { waitingSince: null, builtAt: null };
    this.shownLocale = "";
    const { device, zoom, pinned } = this.ui;
    this.ui = { ...INITIAL_UI, device, zoom, pinned };
    this.emit();
  }

  private loading = false;

  async load(): Promise<void> {
    this.loading = true;
    const slug = currentSite();
    try {
      if (this.slug !== slug) {
        this.slug = slug;
        this.api = siteApi(slug);
      }
      try {
        localStorage.setItem("studio:site", slug);
      } catch {
        // Not remembered.
      }
      const api = this.api;
      const [schema, site, visibility, assets] = await Promise.all([
        api.content.schema(),
        api.site.get(),
        delivery.visibility(),
        this.can("media:read") ? api.media.list().catch(() => []) : Promise.resolve([] as MediaAsset[]),
      ]);
      // Another site was opened while this one loaded: its load wins.
      if (this.slug !== slug) return;
      this.schema = schema;
      this.site = site;
      this.visibility = visibility;
      this.assets = assets;
      rememberAssetUrls(assets);
      this.manifest = readJSON<CanvasManifest>("manifest", {});
      this.model = buildSiteModel(schema, this.manifest);
      if (!(await this.readAll(api, slug, schema))) return;
      this.persistRemoved();
      this.ready = true;
      this.loadError = null;
      this.resetUi();
    } catch (err) {
      if (this.slug === slug) this.loadError = err instanceof Error ? err.message : String(err);
    } finally {
      if (this.slug === slug) this.loading = false;
    }
    this.emit();
  }

  /**
   * Reloads the open site's schema, metadata, media, and entries from Core in place without
   * resetting modals, tabs, or open dialogs (used after sync publishes drafts or pulls content).
   */
  async refreshInPlace(): Promise<void> {
    const slug = this.slug;
    if (!slug) return;
    const api = this.api;
    const [schema, site, visibility, assets] = await Promise.all([
      api.content.schema(),
      api.site.get(),
      delivery.visibility(),
      this.can("media:read") ? api.media.list().catch(() => []) : Promise.resolve([] as MediaAsset[]),
    ]);
    if (this.slug !== slug) return;
    this.schema = schema;
    this.site = site;
    this.visibility = visibility;
    this.assets = assets;
    rememberAssetUrls(assets);
    this.model = buildSiteModel(schema, this.manifest);
    if (!(await this.readAll(api, slug, schema))) return;
    this.emit();
  }

  /**
   * Reads every entry of the site again and takes Core's answer, with what is not saved yet laid over
   * it. False when another site was opened meanwhile.
   */
  private async readAll(api: ReturnType<typeof siteApi>, slug: string, schema: Schema): Promise<boolean> {
    const known = new Set(this.entries.keys());
    this.unreadable.clear();
    const collections = schema.postTypes.filter((p) => p.kind !== "singleton");
    const singletons = schema.postTypes.filter((p) => p.kind === "singleton");
    // One list per collection holds every language (Core filters by locale only when asked).
    const [lists, singles] = await Promise.all([
      Promise.all(collections.map((pt) => api.content.list(pt.slug).catch((err: unknown) => this.unreadableOr(pt.slug, err, [] as AdminEntry[])))),
      Promise.all(singletons.map((pt) => this.loadSingleton(api, pt.slug))),
    ]);
    if (this.slug !== slug) return false;
    const removed = new Set(readJSON<string[]>("removed", []));
    const before = this.entries;
    const entries = new Map<string, Entry>();
    const order = new Map<string, string[]>();
    const take = (postType: string, found: AdminEntry[], singleton: boolean) => {
      order.set(postType, found.map((a) => a.id));
      for (const a of found) entries.set(a.id, this.withLocalEdits(before.get(a.id), { ...this.ingest(a, singleton), removed: !singleton && removed.has(a.id) }));
    };
    collections.forEach((pt, i) =>
      take(
        pt.slug,
        lists[i]!.filter((a) => a.status !== "trashed" && a.status !== "archived" && !a.trashedAt).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)),
        false,
      ),
    );
    singletons.forEach((pt, i) => {
      if (singles[i]?.length) take(pt.slug, singles[i], true);
    });
    const lost: string[] = [];
    for (const e of before.values()) {
      if (entries.has(e.id)) continue;
      if (!known.has(e.id)) {
        // Added here while the lists were on their way, so they could not name it.
        entries.set(e.id, e);
        order.set(e.postType, [...(order.get(e.postType) ?? []), e.id]);
        continue;
      }
      if (isUnsaved(e) && !e.removed) lost.push(this.label(e));
      clearTimeout(this.timers.get(e.id));
      this.timers.delete(e.id);
      this.errors.delete(e.id);
    }
    this.entries = entries;
    this.order = order;
    if (lost.length) this.toast(`${lost.join(", ")} was deleted somewhere else, so your unsaved changes to it could not be kept.`, "error");
    // A change refused before waits for the person; one on its way out sends itself.
    for (const e of this.unsaved) if (!this.timers.has(e.id) && !this.inflight.has(e.id) && !this.errors.has(e.id)) this.scheduleSave(e.id);
    return true;
  }

  /** Core's copy of an entry with the changes made here and not saved yet laid over it. */
  private withLocalEdits(cur: Entry | undefined, fresh: Entry): Entry {
    if (!cur) return fresh;
    // Read before our last save reached Core: what is here is newer.
    if (cur.version > fresh.version) return cur;
    const data = isUnsaved(cur) ? merge3(cur.synced, cur.data, fresh.data) : fresh.data;
    const same = looseEqual(data, cur.data);
    return {
      ...fresh,
      ...(cur.locale && !fresh.locale ? { locale: cur.locale } : {}),
      ...(cur.translationGroupId && !fresh.translationGroupId ? { translationGroupId: cur.translationGroupId } : {}),
      data: same ? cur.data : data,
      slug: cur.slug !== cur.syncedSlug ? cur.slug : fresh.slug,
      removed: cur.removed,
      rev: same ? cur.rev : cur.rev + 1,
    };
  }

  /**
   * Schema Studio changed the schema: fetch it again and rebuild the site model in place (canvas,
   * content and inspector follow at once), loading the entries of new models and dropping those of
   * removed ones. Working copies of everything else stay.
   */
  async refreshSchema(): Promise<void> {
    const slug = this.slug;
    const api = this.api;
    const schema = await api.content.schema();
    if (this.slug !== slug) return;
    const before = new Set(this.schema.postTypes.map((p) => p.slug));
    const now = new Set(schema.postTypes.map((p) => p.slug));
    this.schema = schema;
    this.model = buildSiteModel(schema, this.manifest);
    for (const old of before) {
      if (now.has(old)) continue;
      for (const id of this.order.get(old) ?? []) this.entries.delete(id);
      this.order.delete(old);
      this.unreadable.delete(old);
    }
    const fresh = schema.postTypes.filter((p) => !before.has(p.slug));
    await Promise.all(
      fresh.map(async (pt) => {
        if (pt.kind === "singleton") {
          const found = await this.loadSingleton(api, pt.slug);
          if (!found.length || this.slug !== slug) return;
          this.order.set(pt.slug, found.map((a) => a.id));
          for (const a of found) this.entries.set(a.id, this.ingest(a, true));
        } else {
          const list = await api.content.list(pt.slug).catch((err: unknown) => this.unreadableOr(pt.slug, err, [] as AdminEntry[]));
          if (this.slug !== slug) return;
          const live = list.filter((a) => a.status !== "trashed" && a.status !== "archived" && !a.trashedAt).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
          this.order.set(pt.slug, live.map((a) => a.id));
          for (const a of live) this.entries.set(a.id, this.ingest(a, false));
        }
      }),
    );
    if (this.slug !== slug) return;
    if (this.site) this.site = { ...this.site, schemaVersion: (schema as { schemaVersion?: number }).schemaVersion ?? this.site.schemaVersion };
    const m = this.model;
    const patch: Partial<Ui> = {};
    if (!m.collections.includes(this.ui.collection)) patch.collection = m.collections[0] ?? "";
    if (Object.keys(patch).length) this.ui = { ...this.ui, ...patch };
    this.emit();
  }

  /**
   * A singleton's entries: one per language that has one. A single-language site asks for it as
   * before. A multilingual site reads them all in one list (Core lists a singleton's entries of every
   * language like a collection's), so a language without one yet costs no 404.
   */
  private async loadSingleton(api: ReturnType<typeof siteApi>, slug: string): Promise<AdminEntry[]> {
    if (!this.multilingual) {
      const one = await api.content.singleton(slug).catch((err: unknown) => this.unreadableOr(slug, err, null));
      return one ? [one] : [];
    }
    const all = await api.content.list(slug).catch((err: unknown) => this.unreadableOr(slug, err, [] as AdminEntry[]));
    const live = all.filter((a) => a.status !== "trashed" && a.status !== "archived" && !a.trashedAt);
    // One per language (the latest, should Core ever hold two), in the site's language order.
    const byLocale = new Map<string, AdminEntry>();
    for (const a of live) {
      const l = a.locale || this.defaultLocale;
      const had = byLocale.get(l);
      if (!had || had.updatedAt < a.updatedAt) byLocale.set(l, a);
    }
    const rank = (l: string) => (this.locales.indexOf(l) < 0 ? this.locales.length : this.locales.indexOf(l));
    return [...byLocale].sort(([a], [b]) => rank(a) - rank(b)).map(([, a]) => a);
  }

  private unreadableOr<T>(slug: string, err: unknown, fallback: T): T {
    if (err instanceof ApiError && (err.status === 403 || err.status === 404)) {
      if (err.status === 403) this.unreadable.add(slug);
      return fallback;
    }
    throw err;
  }

  /** Picks a sensible first view, tab, collection and settings section for this site. */
  resetUi() {
    const m = this.model;
    const home = this.homeId();
    const firstCollection = m.collections.find((c) => !this.unreadable.has(c)) ?? "";
    const patch: Partial<Ui> = {
      collection: m.collections.includes(this.ui.collection) ? this.ui.collection : firstCollection,
      settingsSection: m.settings.some((s) => s.id === this.ui.settingsSection) ? this.ui.settingsSection : (m.settings[0]?.id ?? "site"),
    };
    const v = this.ui.view;
    const stale = !v || (v.kind !== "route" && !this.get(v.id));
    if (stale) patch.view = home ? { kind: "page", id: home } : m.builtIn[0] ? { kind: "route", path: m.builtIn[0].path } : { kind: "route", path: "/" };
    if (!m.pages && (this.ui.tab === "pages" || this.ui.tab === "layers")) {
      patch.tab = firstCollection ? "content" : "settings";
      patch.item = firstCollection ? (this.list(firstCollection)[0]?.id ?? null) : null;
    }
    this.ui = { ...this.ui, ...patch };
  }

  /** The canvas described the site: remember it for next time and rebuild the model. */
  setManifest(manifest: CanvasManifest) {
    if (JSON.stringify(manifest) === JSON.stringify(this.manifest)) return;
    this.manifest = manifest;
    writeJSON("manifest", manifest);
    this.model = buildSiteModel(this.schema, manifest);
    if (this.ready) this.resetUi();
    this.emit();
  }

  private ingest(a: AdminEntry, singleton: boolean): Entry {
    const draft = a.draftData ?? {};
    return {
      id: a.id,
      postType: a.postTypeSlug,
      singleton,
      ...(a.locale ? { locale: a.locale } : {}),
      ...(a.translationGroupId ? { translationGroupId: a.translationGroupId } : {}),
      slug: a.slug,
      status: a.status,
      version: a.version,
      data: clone(draft),
      synced: clone(draft),
      syncedSlug: a.slug,
      published: a.publishedData ? clone(a.publishedData) : null,
      publishedSlug: a.lastPublishedSlug,
      publishedAt: a.publishedAt,
      scheduledAt: a.scheduledAt,
      unpublishAt: a.unpublishAt,
      publicUrl: a.publicUrl,
      displayLabel: a.displayLabel,
      createdBy: typeof a.createdBy === "string" ? a.createdBy : a.createdBy?.id,
      createdAt: a.createdAt,
      updatedAt: a.updatedAt,
      rev: 0,
      removed: false,
    };
  }

  /** Replaces an entry with Core's answer, keeping local edits made since. */
  private adopt(a: AdminEntry, keepLocal = true) {
    const cur = this.entries.get(a.id);
    const next = this.ingest(a, cur?.singleton ?? false);
    if (cur?.locale && !next.locale) next.locale = cur.locale;
    if (cur?.translationGroupId && !next.translationGroupId) next.translationGroupId = cur.translationGroupId;
    if (cur && keepLocal) {
      next.data = cur.data;
      next.synced = cur.synced;
      next.slug = cur.slug === cur.syncedSlug ? a.slug : cur.slug;
      next.rev = cur.rev + 1;
      next.removed = cur.removed;
    }
    this.entries.set(a.id, next);
  }

  // Reading ---------------------------------------------------------------------------------

  postType(slug: string): PostType | undefined {
    return postTypeOf(this.schema, slug);
  }
  component(slug: string) {
    return this.schema.components.find((c) => c.slug === slug);
  }
  /**
   * Live (not deleted) entries of a post type, in Core's order: those in `locale`, by default the
   * site's default language (on a single-language site, every entry, as before languages).
   */
  list(postType: string, locale?: string): Entry[] {
    const want = this.wanted(locale);
    return (this.order.get(postType) ?? []).flatMap((id) => {
      const e = this.entries.get(id);
      return e && !e.removed && (want === undefined || this.localeOf(e) === want) ? [e] : [];
    });
  }
  get(id: string | undefined | null): Entry | undefined {
    return id ? this.entries.get(id) : undefined;
  }
  /** A singleton's entry in `locale` (by default the default language); none when that language has none yet. */
  singleton(slug: string | undefined, locale?: string): Entry | undefined {
    if (!slug) return undefined;
    const ids = this.order.get(slug) ?? [];
    const want = this.wanted(locale);
    if (want === undefined) return this.get(ids[0]);
    return ids.map((id) => this.get(id)).find((e) => e && this.localeOf(e) === want);
  }
  /** The page shown at "/" (in another language: its translation, at "/{locale}"; none without one). */
  homeId(locale?: string): string | undefined {
    const m = this.model;
    if (!m.pages) return undefined;
    if (locale && this.multilingual && locale !== this.defaultLocale) {
      const home = this.get(this.homeId());
      return home ? this.translation(home, locale)?.id : undefined;
    }
    const home = m.home ? this.singleton(m.home.singleton)?.data[m.home.field] : undefined;
    const id = typeof home === "string" ? home : isObject(home) && typeof home.id === "string" ? home.id : undefined;
    return id && this.get(id) && !this.get(id)!.removed ? id : this.list(m.pages.postType)[0]?.id;
  }

  // Languages -------------------------------------------------------------------------------

  /** The site's default language ("" before a site is loaded). */
  get defaultLocale(): string {
    return this.site?.defaultLocale || this.site?.locales?.[0] || "";
  }
  /** The site's languages, the default first. */
  get locales(): string[] {
    const def = this.defaultLocale;
    const all = this.site?.locales?.length ? this.site.locales : def ? [def] : [];
    return def && all.includes(def) ? [def, ...all.filter((l) => l !== def)] : all;
  }
  /** Does the site have more than one language? Studio shows nothing about languages otherwise. */
  get multilingual(): boolean {
    return new Set(this.site?.locales ?? []).size > 1;
  }
  /** The language the canvas shows: one of the site's, the default unless switched. */
  get viewLocale(): string {
    return this.locales.includes(this.shownLocale) ? this.shownLocale : this.defaultLocale;
  }
  /** Switches the language the canvas shows (one of the site's; anything else means the default). */
  setViewLocale(locale: string) {
    const next = locale === this.defaultLocale || !this.locales.includes(locale) ? "" : locale;
    if (next === this.shownLocale) return;
    this.shownLocale = next;
    this.emit();
  }
  localeOf(e: Entry): string {
    return e.locale || this.defaultLocale;
  }
  /** The language a read without one means: the default on a multilingual site, none (all) otherwise. */
  private wanted(locale: string | undefined): string | undefined {
    return locale ?? (this.multilingual ? this.defaultLocale : undefined);
  }
  /** Is this entry in the language Studio shows by default (always, on a single-language site)? */
  inDefaultLocale(e: Entry): boolean {
    return !this.multilingual || this.localeOf(e) === this.defaultLocale;
  }
  /** The `?locale=` for an entry's requests: none on a single-language site, where Core's default is right. */
  loc(e: { locale?: string } | undefined): string | undefined {
    return this.multilingual && e ? e.locale || this.defaultLocale : undefined;
  }
  /**
   * An entry's translation group. Core sets `translationGroupId` only when an entry is created and
   * never gives a source one afterwards, so a source keeps an empty one and its own id names the
   * group: translations are created with `translationGroupId` = the source's group.
   */
  groupOf(e: Entry): string {
    return e.translationGroupId || e.id;
  }
  /** Does this post type take translations (`capabilities.localize`)? */
  localizable(postType: string): boolean {
    return this.postType(postType)?.capabilities?.localize === true;
  }
  /**
   * An entry and its translations (not deleted here), in the site's language order. A singleton's
   * are its entries in every language (Core makes one on a language's first save, without a group).
   */
  translations(e: Entry): Entry[] {
    const group = this.groupOf(e);
    const rank = (x: Entry) => {
      const i = this.locales.indexOf(this.localeOf(x));
      return i < 0 ? this.locales.length : i;
    };
    return (this.order.get(e.postType) ?? [])
      .flatMap((id) => {
        const x = this.entries.get(id);
        return x && !x.removed && (e.singleton || this.groupOf(x) === group) ? [x] : [];
      })
      .sort((a, b) => rank(a) - rank(b));
  }
  /** The entry's version in `locale` (itself when it is in that language). */
  translation(e: Entry, locale: string): Entry | undefined {
    return this.translations(e).find((x) => this.localeOf(x) === locale);
  }
  /** A page's slug as the site uses it. */
  pageSlug(e: Entry): string {
    const f = this.model.pages?.slugField;
    const v = f ? e.data[f] : undefined;
    return (typeof v === "string" && v) || e.slug;
  }
  /**
   * A path of the site in a language: the default language's at the root, another's under
   * `/{locale}` (its home page is `/fr`, never `/fr/`; the sites write no trailing slash).
   */
  localePath(locale: string, path: string): string {
    if (!this.multilingual || !locale || locale === this.defaultLocale) return path;
    return path === "/" || path === "" ? `/${locale}` : `/${locale}${path.startsWith("/") ? "" : "/"}${path}`;
  }
  /** A site path's language and the path inside it: `/fr/about` is fr and `/about`; `/fr` is fr and `/`. */
  splitPath(path: string): { locale: string; path: string } {
    const first = /^\/([^/?#]+)/.exec(path)?.[1] ?? "";
    const other = this.multilingual ? this.locales.find((l) => l !== this.defaultLocale && l.toLowerCase() === first.toLowerCase()) : undefined;
    return other ? { locale: other, path: path.slice(first.length + 1) || "/" } : { locale: this.defaultLocale, path };
  }
  /** The address of a page or item on the site, when it has one: under `/{locale}` in another language. */
  pathOf(e: Entry): string | null {
    const m = this.model;
    const locale = this.localeOf(e);
    const other = this.multilingual && locale !== this.defaultLocale;
    let path: string | null = null;
    if (m.pages && e.postType === m.pages.postType) path = e.id === this.homeId(other ? locale : undefined) ? "/" : m.pages.path.replace("{slug}", this.pageSlug(e));
    else {
      const r = m.itemRoutes.find((x) => x.postType === e.postType && (!x.when || Boolean(e.data[x.when])));
      if (r) path = r.path.replace(/\{([a-z0-9_]+)\}/gi, (_, k: string) => (k === "slug" ? e.slug : String(e.data[k] ?? "")));
    }
    return path === null ? null : this.localePath(locale, path);
  }
  /** The human name of an entry: its display field, else Core's label, else its slug. */
  label(e: Entry | undefined): string {
    if (!e) return "";
    const pt = this.postType(e.postType);
    if (e.singleton) return pt?.singularName ?? e.postType;
    const key = this.model.collection(e.postType).title ?? pt?.displayField;
    const value = key ? e.data[key] : undefined;
    return (typeof value === "string" && value.trim()) || e.displayLabel || e.slug || "Untitled";
  }
  hiddenField(postType: string): string | undefined {
    if (this.model.pages?.postType === postType) return this.model.pages.hiddenField;
    return this.model.collection(postType).hiddenField;
  }
  isHidden(e: Entry): boolean {
    const f = this.hiddenField(e.postType);
    return f ? e.data[f] === true : false;
  }

  // Permissions -----------------------------------------------------------------------------

  can(cap: Capability, postType?: string): boolean {
    return can(this.user, cap, postType);
  }
  /** May this account do an Admin API action (as Core's route checks it)? */
  allows(action: Action, postType?: string): boolean {
    return allows(this.user, action, postType);
  }
  canEdit(e: Entry | undefined): boolean {
    return Boolean(e) && this.can("entry:read", e!.postType) && canEditEntry(this.user, e!.createdBy);
  }

  // Changing --------------------------------------------------------------------------------

  /**
   * Applies changes to one or more entries as one undoable step. Steps with the same `key` made
   * within a second and a half of each other merge, so typing a word is one undo, not ten.
   */
  edit(label: string, updates: { id: string; data?: Data; slug?: string; removed?: boolean }[], key?: string) {
    const changes: Change[] = [];
    for (const u of updates) {
      const e = this.entries.get(u.id);
      if (!e) continue;
      if (!this.canEdit(e)) {
        this.toast(`Your role cannot change ${this.label(e)}.`, "error");
        return;
      }
      const before = snap(e);
      const after: Snap = { data: u.data ?? e.data, slug: u.slug ?? e.slug, removed: u.removed ?? e.removed };
      if (before.data === after.data && before.slug === after.slug && before.removed === after.removed) continue;
      changes.push({ id: e.id, before, after });
    }
    if (changes.length === 0) return;
    this.apply(changes.map((c) => [c.id, c.after]));
    if (this.openGroup) {
      this.addToGroup(changes);
      this.redoStack = [];
      this.emit();
      return;
    }
    const last = this.undoStack.at(-1);
    const now = Date.now();
    const sameEntries = last && last.changes.length === changes.length && changes.every((c) => last.changes.some((l) => l.id === c.id && sameSnap(l.after, c.before)));
    if (key && last && last.key === key && now - last.at < 1500 && sameEntries) {
      for (const c of changes) last.changes.find((l) => l.id === c.id)!.after = c.after;
      last.at = now;
    } else {
      this.undoStack.push({ label, key, at: now, changes });
      if (this.undoStack.length > 300) this.undoStack.shift();
    }
    this.redoStack = [];
    this.emit();
  }

  // Undo groups ---------------------------------------------------------------------------------

  /**
   * This store as one AI turn works on it: the same entries, with an undo group of its own. What the
   * person or another chat changes meanwhile never joins it. Closed with the site: a turn that
   * outlives it can send nothing to the site opened next.
   */
  writer(): Store {
    const own: { group: UndoGroup | null; open: boolean } = { group: null, open: true };
    this.writers.add(own);
    return new Proxy(this, {
      get: (target, key, view) => {
        if (key === "openGroup") return own.group;
        if (key === "api" && !own.open) throw new Error("The site this chat works on was closed.");
        return Reflect.get(target, key, view);
      },
      set: (target, key, value, view) => {
        if (key !== "openGroup") return Reflect.set(target, key, value, view);
        own.group = value as UndoGroup | null;
        return true;
      },
    });
  }

  /**
   * Starts an undo group: every change until the matching `endGroup` is one undo step. Groups nest.
   * An `id` names the step, so `undoStep(id)` can take it back later (an AI turn).
   */
  beginGroup(label: string, id?: string) {
    if (this.openGroup) this.openGroup.depth++;
    else this.openGroup = { label, at: Date.now(), depth: 1, changes: [], id };
  }

  /**
   * Ends an undo group; the outermost one becomes one undo step (none when nothing changed).
   * Returns the step's id when the outermost group had one and changed something.
   */
  endGroup(): string | undefined {
    const g = this.openGroup;
    if (!g) return undefined;
    if (--g.depth > 0) return undefined;
    this.openGroup = null;
    const changes = g.changes.filter((c) => !sameSnap(c.before, c.after));
    if (changes.length === 0) return undefined;
    this.undoStack.push({ label: g.label, at: g.at, changes, id: g.id });
    if (this.undoStack.length > 300) this.undoStack.shift();
    this.redoStack = [];
    this.emit();
    return g.id;
  }

  /** Is the step named `id` still there to undo? */
  hasStep(id: string): boolean {
    return this.undoStack.some((st) => st.id === id);
  }

  /** The entries of a step as they become when it is undone, or done again. */
  private moved(step: Step, from: "before" | "after", to: "before" | "after"): [string, Snap][] {
    return step.changes.flatMap((c): [string, Snap][] => {
      const e = this.entries.get(c.id);
      return e ? [[c.id, shifted(snap(e), c[from], c[to])]] : [];
    });
  }

  private stepToUndo(id: string): { index: number; step: Step; back: [string, Snap][] } | null {
    const index = this.undoStack.findIndex((st) => st.id === id);
    if (index < 0) return null;
    const step = this.undoStack[index]!;
    const ids = new Set(step.changes.map((c) => c.id));
    if (this.undoStack.slice(index + 1).some((later) => later.changes.some((c) => ids.has(c.id)))) return null;
    const back = this.moved(step, "after", "before");
    if (back.every(([entry, to]) => sameSnap(snap(this.entries.get(entry)!), to))) return null;
    return { index, step, back };
  }

  /** Whether `undoStep(id)` can currently take back the step named `id`. */
  canUndoStep(id: string): boolean {
    return this.stepToUndo(id) !== null;
  }

  /**
   * Undoes the step named `id`, wherever it is in the history. Refused (false) when a later step
   * changed one of the same entries, or when nothing the step did is left to take back.
   */
  undoStep(id: string): boolean {
    const target = this.stepToUndo(id);
    if (!target) return false;
    this.undoStack.splice(target.index, 1);
    this.apply(target.back);
    this.redoStack.push({ ...target.step, key: undefined });
    this.emit();
    return true;
  }

  get inGroup() {
    return this.openGroup !== null;
  }

  /** The open group's entries so far: each as it was before the group's first change, and now. */
  groupChanges(): { id: string; before: { data: Data; slug: string; removed: boolean }; after: { data: Data; slug: string; removed: boolean } }[] {
    return (this.openGroup?.changes ?? []).map((c) => ({ id: c.id, before: c.before, after: c.after }));
  }

  /** Runs `fn` (sync or async) as one undo step labelled `label`. The group ends even if it throws. */
  group<T>(label: string, fn: () => T): T {
    this.beginGroup(label);
    let result: T;
    try {
      result = fn();
    } catch (err) {
      this.endGroup();
      throw err;
    }
    if (result instanceof Promise) return result.finally(() => this.endGroup()) as T;
    this.endGroup();
    return result;
  }

  /** Each entry once per group: its state before the group's first change, and its latest. */
  private addToGroup(changes: Change[]) {
    const g = this.openGroup!;
    for (const c of changes) {
      const known = g.changes.find((x) => x.id === c.id);
      if (known) {
        // Changed by somebody else in between: that is not this group's to take back.
        if (!sameSnap(known.after, c.before)) known.before = shifted(c.before, known.after, known.before);
        known.after = c.after;
      }
      else g.changes.push({ ...c });
    }
  }

  /** Changes one entry's data with a function of its current data. */
  update(id: string, fn: (data: Data) => Data, label: string, key?: string) {
    const e = this.entries.get(id);
    if (!e) return;
    this.edit(label, [{ id, data: fn(e.data) }], key);
  }

  setSlug(id: string, slug: string) {
    this.edit("Change address", [{ id, slug }], `slug:${id}`);
  }

  private apply(list: [string, Snap][]) {
    let removedChanged = false;
    for (const [id, s] of list) {
      const e = this.entries.get(id);
      if (!e) continue;
      if (e.removed !== s.removed) removedChanged = true;
      this.entries.set(id, { ...e, data: s.data, slug: s.slug, removed: s.removed, rev: e.rev + 1 });
      this.scheduleSave(id);
    }
    if (removedChanged) this.persistRemoved();
  }

  get canUndo() {
    return this.undoStack.length > 0;
  }
  get canRedo() {
    return this.redoStack.length > 0;
  }
  get undoLabel() {
    return this.undoStack.at(-1)?.label;
  }
  get redoLabel() {
    return this.redoStack.at(-1)?.label;
  }

  undo() {
    const step = this.undoStack.pop();
    if (!step) return;
    this.apply(this.moved(step, "after", "before"));
    this.redoStack.push({ ...step, key: undefined });
    this.toast(`Undid: ${step.label}`);
    this.emit();
  }

  redo() {
    const step = this.redoStack.pop();
    if (!step) return;
    this.apply(this.moved(step, "before", "after"));
    this.undoStack.push({ ...step, key: undefined });
    this.toast(`Redid: ${step.label}`);
    this.emit();
  }

  /**
   * Creates an entry in Core (a draft) and adds it to Studio. Undo deletes it again. With `locale`,
   * in that language; with `translationGroupId`, as a translation in that group.
   */
  async create(postType: string, data: Data, slug?: string, opts: { locale?: string; translationGroupId?: string } = {}): Promise<Entry> {
    const a = opts.locale || opts.translationGroupId ? await this.api.content.create(postType, data, slug, opts) : await this.api.content.create(postType, data, slug);
    const e = this.ingest(a, this.postType(postType)?.kind === "singleton");
    this.entries.set(e.id, e);
    this.order.set(postType, [...(this.order.get(postType) ?? []), e.id]);
    const change: Change = { id: e.id, before: { ...snap(e), removed: true }, after: snap(e) };
    if (this.openGroup) this.addToGroup([change]);
    else
      this.undoStack.push({
        label: `Add ${this.postType(postType)?.singularName.toLowerCase() ?? "entry"}`,
        at: Date.now(),
        changes: [change],
      });
    this.redoStack = [];
    this.emit();
    return e;
  }

  /** Is `key` of list items of `type` a required reference? Such items go when their target does. */
  private requiredRef = (item: Data, field: string): boolean => {
    if (typeof item.type !== "string") return false;
    for (const pt of this.schema.postTypes) {
      for (const f of pt.fields) {
        const v = f.constraints?.of?.variants?.find((x) => x.type === item.type);
        if (!v) continue;
        const fields = v.fields?.length ? v.fields : (this.component(v.componentRef ?? "")?.fields ?? []);
        const ref = fields.find((x) => x.key === field);
        if (ref) return ref.type === "reference" && ref.required === true;
      }
    }
    return item.type === field;
  };

  /** Deletes entries in Studio and removes every reference to them from other drafts. */
  remove(ids: string[], label: string) {
    const updates: { id: string; data?: Data; removed?: boolean }[] = ids.map((id) => ({ id, removed: true }));
    for (const e of this.entries.values()) {
      if (e.removed || ids.includes(e.id)) continue;
      let data = e.data;
      for (const id of ids) data = withoutReference(data, id, this.requiredRef) ?? data;
      if (data !== e.data) updates.push({ id: e.id, data });
    }
    this.edit(label, updates);
  }

  private persistRemoved() {
    writeJSON(
      "removed",
      [...this.entries.values()].filter((e) => e.removed).map((e) => e.id),
    );
  }

  // Saving ----------------------------------------------------------------------------------

  private scheduleSave(id: string, delay = 500) {
    const e = this.entries.get(id);
    if (!e) return;
    if (!isUnsaved(e)) {
      // Undone, or edited back: what Core refused is gone, and so is its message.
      this.errors.delete(id);
      this.retryCount.delete(id);
      return;
    }
    clearTimeout(this.timers.get(id));
    this.timers.set(
      id,
      setTimeout(() => {
        this.timers.delete(id);
        void this.save(id);
      }, delay),
    );
    this.emit();
  }

  /** Entries with changes not yet sent to Core. */
  get unsaved(): Entry[] {
    return [...this.entries.values()].filter(isUnsaved);
  }

  /** Why the changes of this site are not all saved, for the person who wants to leave it. */
  get unsavedReason(): string {
    const refused = this.offline ? undefined : this.unsaved.find((e) => this.errors.has(e.id));
    if (!refused) return "Some changes could not be saved yet. Try again in a moment.";
    const name = this.label(refused);
    return `“${name.length > 60 ? `${name.slice(0, 59)}…` : name}” could not be saved: ${this.errors.get(refused.id)!.message} Change it or undo it first.`;
  }

  get saveState(): "saved" | "saving" | "unsaved" | "error" | "offline" {
    if (this.offline) return "offline";
    if (this.errors.size > 0) return "error";
    if (this.saving.size > 0) return "saving";
    if (this.unsaved.length > 0) return "unsaved";
    return "saved";
  }

  save(id: string): Promise<void> {
    const running = this.inflight.get(id);
    if (running) {
      this.again.add(id);
      return running;
    }
    const job = this.saveLoop(id).finally(() => {
      this.inflight.delete(id);
      if (this.again.delete(id)) void this.save(id);
    });
    this.inflight.set(id, job);
    return job;
  }

  private async saveLoop(id: string) {
    for (let attempt = 0; attempt < 6; attempt++) {
      const e = this.entries.get(id);
      if (!e) return;
      const patch = diffPatch(e.synced, e.data);
      const slugChanged = e.slug !== e.syncedSlug;
      if (!patch && !slugChanged) return;
      const sentData = e.data;
      const sentSlug = e.slug;
      this.saving.add(id);
      this.emit();
      try {
        const a = await this.api.content.patch(
          e.postType,
          e.id,
          e.singleton,
          {
            expectedVersion: e.version,
            ...(patch ? { data: patch } : {}),
            ...(slugChanged ? { slug: sentSlug } : {}),
          },
          this.loc(e),
        );
        const cur = this.entries.get(id);
        // Gone, or read again since with this save and more in it.
        if (cur && cur.version <= a.version)
          this.entries.set(id, {
            ...cur,
            version: a.version,
            status: a.status,
            synced: sentData,
            syncedSlug: a.slug,
            // Core may normalise the address; adopt it unless it was changed again meanwhile.
            slug: cur.slug === sentSlug ? a.slug : cur.slug,
            published: a.publishedData ? a.publishedData : cur.published,
            displayLabel: a.displayLabel ?? cur.displayLabel,
            publicUrl: a.publicUrl ?? cur.publicUrl,
            updatedAt: a.updatedAt,
          });
        this.errors.delete(id);
        this.retryCount.delete(id);
        this.offline = false;
      } catch (err) {
        if (err instanceof ApiError && err.conflict) {
          await this.resolveConflict(id);
          continue;
        }
        if (err instanceof ApiError && (err.status === 0 || err.status >= 500)) {
          this.offline = err.status === 0;
          const tries = (this.retryCount.get(id) ?? 0) + 1;
          this.retryCount.set(id, tries);
          const delay = Math.min(60_000, 3000 * 2 ** (tries - 1));
          if (err.status >= 500 || tries >= 3) this.errors.set(id, { message: err.status === 0 ? "Offline — changes will save when reconnected." : err.message });
          this.saving.delete(id);
          this.emit();
          this.scheduleSave(id, delay);
          return;
        }
        // Taken back while it was on its way: there is nothing left to fix.
        const cur = this.entries.get(id);
        if (cur && isUnsaved(cur)) this.errors.set(id, { message: err instanceof Error ? err.message : String(err), issues: err instanceof ApiError ? err.issues : undefined });
        this.saving.delete(id);
        this.emit();
        return;
      }
      this.saving.delete(id);
      this.emit();
      const now = this.entries.get(id);
      if (!now || !isUnsaved(now)) return;
    }
  }

  /** Re-reads an entry someone else saved and lays our unsaved changes over theirs. */
  private async resolveConflict(id: string) {
    const e = this.entries.get(id)!;
    const fresh = e.singleton ? await this.api.content.singleton(e.postType, this.loc(e)) : await this.api.content.get(e.postType, id, this.loc(e));
    const cur = this.entries.get(id);
    if (!cur) return;
    const theirs = fresh.draftData ?? {};
    const merged = merge3(cur.synced, cur.data, theirs);
    this.entries.set(id, {
      ...cur,
      version: fresh.version,
      status: fresh.status,
      synced: clone(theirs),
      syncedSlug: fresh.slug,
      slug: cur.slug !== cur.syncedSlug ? cur.slug : fresh.slug,
      data: merged,
      published: fresh.publishedData ?? null,
      updatedAt: fresh.updatedAt,
      rev: cur.rev + 1,
    });
    this.toast(`${this.label(cur)} was also changed somewhere else. Your edits were kept and saved on top of that version.`, "info");
    this.emit();
  }

  /** Sends every pending change now (⌘S, and before publishing). */
  async flush(): Promise<boolean> {
    for (const [id, timer] of this.timers) {
      clearTimeout(timer);
      this.timers.delete(id);
    }
    const ids = this.unsaved.map((e) => e.id);
    await Promise.all([...ids.map((id) => this.save(id)), ...this.inflight.values()]);
    if (this.inflight.size) await Promise.all(this.inflight.values());
    return this.unsaved.length === 0;
  }

  // Publishing ------------------------------------------------------------------------------

  private pendingCache: { tick: number; items: PublishItem[] } | null = null;

  /** Everything that would change on the live site. */
  get pending(): PublishItem[] {
    if (this.pendingCache?.tick === this.tick) return this.pendingCache.items;
    const items = this.computePending();
    this.pendingCache = { tick: this.tick, items };
    return items;
  }

  /** What publishing the site puts live: everything pending but the pages that were taken down. */
  get changes(): PublishItem[] {
    return this.pending.filter((i) => !i.takenDown);
  }

  private computePending(): PublishItem[] {
    const items: PublishItem[] = [];
    for (const e of this.entries.values()) {
      if (e.removed) {
        if (e.status !== "trashed") items.push({ entry: e, kind: "deleted" });
        continue;
      }
      if (e.status === "scheduled") continue;
      if (e.status !== "published" || !e.published) items.push({ entry: e, kind: "new", ...(wasPublished(e) ? { takenDown: true } : {}) });
      else if (!looseEqual(e.data, e.published) || (e.publishedSlug !== undefined && e.slug !== e.publishedSlug)) items.push({ entry: e, kind: "changed" });
    }
    const order = this.model.publishOrder;
    const rank = (e: Entry) => {
      const i = order.indexOf(e.postType);
      return i < 0 ? order.length : i;
    };
    // Within a model, the default language first: a translation goes live after its source.
    const locales = this.locales;
    const lrank = (e: Entry) => (this.multilingual ? locales.indexOf(this.localeOf(e)) : 0);
    return items.sort((a, b) => rank(a.entry) - rank(b.entry) || lrank(a.entry) - lrank(b.entry));
  }

  /** Publishes all `changes`, or only the entries in `only` (with a take-down time and a change note). */
  async publish(only?: Set<string>, opts: { unpublishAt?: string; commitMessage?: string } = {}): Promise<PublishResult> {
    const extra = { ...(opts.unpublishAt ? { unpublishAt: opts.unpublishAt } : {}), ...(opts.commitMessage?.trim() ? { commitMessage: opts.commitMessage.trim() } : {}) };
    const result: PublishResult = { published: [], deleted: [], failed: [] };
    await this.flush();
    const chosen = only ? this.pending.filter((i) => only.has(i.entry.id)) : this.changes;
    for (const item of chosen) {
      const e = this.entries.get(item.entry.id)!;
      if (item.kind === "deleted") continue;
      if (!this.can("entry:publish", e.postType)) {
        result.failed.push({ entry: e, message: "Your role cannot publish. Ask an editor to publish it." });
        continue;
      }
      if (this.errors.has(e.id)) {
        result.failed.push({ entry: e, ...this.errors.get(e.id)! });
        continue;
      }
      try {
        let a: AdminEntry;
        try {
          a = await this.api.content.publish(e.postType, e.id, e.version, extra, this.loc(e));
        } catch (err) {
          if (!(err instanceof ApiError && err.conflict)) throw err;
          await this.resolveConflict(e.id);
          await this.save(e.id);
          a = await this.api.content.publish(e.postType, e.id, this.entries.get(e.id)!.version, extra, this.loc(e));
        }
        const cur = this.entries.get(e.id)!;
        const next: Entry = {
          ...cur,
          status: a.status,
          version: a.version,
          published: a.publishedData ?? clone(cur.synced),
          // Core may derive the address when it publishes; adopt it, unless it was changed here meanwhile.
          slug: cur.slug === cur.syncedSlug ? a.slug : cur.slug,
          syncedSlug: a.slug,
          publishedSlug: a.slug,
          publishedAt: a.publishedAt,
          scheduledAt: a.scheduledAt,
          unpublishAt: a.unpublishAt,
          publicUrl: a.publicUrl ?? cur.publicUrl,
          updatedAt: a.updatedAt,
        };
        this.entries.set(e.id, next);
        if (next.slug !== next.syncedSlug) this.scheduleSave(e.id);
        result.published.push(next);
      } catch (err) {
        result.failed.push({ entry: e, message: err instanceof Error ? err.message : String(err), issues: err instanceof ApiError ? err.issues : undefined });
      }
      this.emit();
    }
    // Deletions last, once nothing published points at them any more.
    for (const item of chosen.filter((i) => i.kind === "deleted").reverse()) {
      const e = item.entry;
      if (!this.can("entry:delete", e.postType)) {
        result.failed.push({ entry: e, message: "Your role cannot delete. Ask an editor to publish this deletion." });
        continue;
      }
      try {
        if (this.loc(e)) await this.api.content.trash(e.postType, e.id, e.version, e.status === "published", { locale: this.loc(e) });
        else await this.api.content.trash(e.postType, e.id, e.version, e.status === "published");
        this.entries.delete(e.id);
        this.order.set(e.postType, (this.order.get(e.postType) ?? []).filter((id) => id !== e.id));
        result.deleted.push(e);
      } catch (err) {
        const referenced = err instanceof ApiError && err.code === "reference_in_use";
        result.failed.push({
          entry: e,
          message: referenced ? "Still used by published content. Remove it there, then publish again." : err instanceof Error ? err.message : String(err),
        });
      }
    }
    this.persistRemoved();
    if (result.published.length || result.deleted.length) {
      this.lastPublish = { at: Date.now(), count: result.published.length + result.deleted.length };
      this.build = { waitingSince: Date.now(), builtAt: this.build.builtAt };
    }
    this.emit();
    return result;
  }

  /** Publishes later: Core publishes the draft at `at` (and takes it down at `until`). */
  async schedule(ids: string[], at: string, until?: string, commitMessage?: string): Promise<{ done: Entry[]; failed: { entry: Entry; message: string; issues?: Issue[] }[] }> {
    await this.flush();
    const done: Entry[] = [];
    const failed: { entry: Entry; message: string; issues?: Issue[] }[] = [];
    for (const id of ids) {
      const e = this.entries.get(id);
      if (!e || e.removed) continue;
      try {
        const a = await this.api.content.schedule(
          e.postType,
          e.id,
          { expectedVersion: e.version, scheduledAt: at, ...(until ? { unpublishAt: until } : {}), ...(commitMessage?.trim() ? { commitMessage: commitMessage.trim() } : {}) },
          this.loc(e),
        );
        this.adopt(a);
        done.push(this.entries.get(id)!);
      } catch (err) {
        failed.push({ entry: e, message: err instanceof Error ? err.message : String(err), issues: err instanceof ApiError ? err.issues : undefined });
      }
    }
    this.emit();
    return { done, failed };
  }

  /** Takes an entry off the site; its draft stays. */
  async unpublish(id: string) {
    const e = this.entries.get(id);
    if (!e) return;
    await this.flush();
    const a = await this.api.content.unpublish(e.postType, e.id, this.entries.get(id)!.version, this.loc(e));
    this.adopt(a);
    const cur = this.entries.get(id)!;
    this.entries.set(id, { ...cur, published: null, publishedSlug: undefined });
    this.emit();
  }

  /** Entries of a post type deleted here and not yet published. */
  removedList(postType: string): Entry[] {
    return (this.order.get(postType) ?? []).flatMap((id) => {
      const e = this.entries.get(id);
      return e?.removed ? [e] : [];
    });
  }

  /** Undoes a deletion made here (before it was published). */
  restoreLocal(id: string) {
    this.edit("Restore", [{ id, removed: false }]);
  }

  /** Entries of a post type in Core's trash, and those taken down (archived). */
  async trashed(postType: string): Promise<{ id: string; label: string; at?: string; state: "trashed" | "archived"; raw: AdminEntry }[]> {
    const [trash, archived] = await Promise.all([
      this.api.content.trashed(postType),
      this.api.content
        .page(postType, { status: "archived", limit: 100 })
        .then((p) => p.items.filter((a) => a.status === "archived"))
        .catch(noneIfRefused),
    ]);
    const key = this.model.collection(postType).title ?? this.postType(postType)?.displayField;
    const label = (a: AdminEntry) => {
      const d = a.draftData ?? a.publishedData ?? {};
      const v = key ? d[key] : undefined;
      return (typeof v === "string" && v) || a.displayLabel || a.slug;
    };
    return [
      ...trash.map((a) => ({ id: a.id, label: label(a), at: a.trashedAt ?? a.updatedAt, state: "trashed" as const, raw: a })),
      ...archived.map((a) => ({ id: a.id, label: label(a), at: a.updatedAt, state: "archived" as const, raw: a })),
    ];
  }

  /** Moves an entry to Core's trash now (taking it off the site when it is live). */
  async trash(id: string) {
    const e = this.entries.get(id);
    if (!e) return;
    await this.flush();
    const cur = this.entries.get(id)!;
    if (this.loc(cur)) await this.api.content.trash(cur.postType, cur.id, cur.version, cur.status === "published", { locale: this.loc(cur) });
    else await this.api.content.trash(cur.postType, cur.id, cur.version, cur.status === "published");
    this.entries.delete(id);
    this.order.set(cur.postType, (this.order.get(cur.postType) ?? []).filter((x) => x !== id));
    this.persistRemoved();
    this.emit();
  }

  /** Brings back an entry from Core's trash (or archive), through Core's restore. */
  async restoreTrashed(a: AdminEntry) {
    const restored = await this.api.content.restore(a.postTypeSlug, a.id, a.version, this.loc(a));
    const e = this.ingest(restored, false);
    this.entries.set(e.id, e);
    if (!this.order.get(e.postType)?.includes(e.id)) this.order.set(e.postType, [...(this.order.get(e.postType) ?? []), e.id]);
    this.emit();
    return e;
  }

  /** Deletes a trashed entry for good (Core allows it for people, on post types that allow deleting). */
  async purge(a: AdminEntry) {
    await this.api.content.trash(a.postTypeSlug, a.id, a.version, false, { permanent: true, ...(this.loc(a) ? { locale: this.loc(a) } : {}) });
  }

  /**
   * Makes an earlier version the draft again. With `label`, the restore is also an undo step (in
   * the open group, when there is one): undoing it saves the draft as it was just before.
   */
  async restoreVersion(id: string, version: number, label?: string) {
    const e = this.entries.get(id);
    if (!e) return;
    await this.flush();
    const before = snap(this.entries.get(id)!);
    const a = await this.api.content.restoreVersion(e.postType, e.id, version, this.entries.get(id)!.version, this.loc(e));
    this.adopt(a, false);
    if (label) this.record(label, [{ id, before, after: snap(this.entries.get(id)!) }]);
    this.emit();
  }

  /** An undo step for changes Core has already saved (a restore): in the open group, or on its own. */
  private record(label: string, changes: Change[]) {
    if (this.openGroup) this.addToGroup(changes);
    else {
      this.undoStack.push({ label, at: Date.now(), changes });
      if (this.undoStack.length > 300) this.undoStack.shift();
    }
    this.redoStack = [];
  }

  /** Takes an entry down to Core's archive now (off the live site when it is live); it leaves the lists. */
  async archive(id: string) {
    const e = this.entries.get(id);
    if (!e) return;
    await this.flush();
    const cur = this.entries.get(id)!;
    await this.api.content.archive(cur.postType, cur.id, cur.version, this.loc(cur));
    this.entries.delete(id);
    this.order.set(cur.postType, (this.order.get(cur.postType) ?? []).filter((x) => x !== id));
    this.persistRemoved();
    this.emit();
  }

  /**
   * Saves one entry's draft now, in one request that also carries a change note for its history
   * and/or a take-down time (Core's `commitMessage`, `unpublishAt`, `clearUnpublishAt`). Waits for
   * a save already under way; a refusal is thrown to the caller, not kept as the entry's error.
   */
  async saveWith(id: string, extra: { commitMessage?: string; unpublishAt?: string; clearUnpublishAt?: boolean }): Promise<Entry | undefined> {
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
    const running = this.inflight.get(id);
    if (running) await running;
    if (!this.entries.get(id)) return undefined;
    const job = (async () => {
      this.saving.add(id);
      this.emit();
      try {
        // One retry after someone else saved in between: their version, our changes laid over it.
        for (let attempt = 0; ; attempt++) {
          const e = this.entries.get(id)!;
          const patch = diffPatch(e.synced, e.data);
          const sentData = e.data;
          const sentSlug = e.slug;
          let a: AdminEntry;
          try {
            a = await this.api.content.patch(
              e.postType,
              e.id,
              e.singleton,
              {
                expectedVersion: e.version,
                ...(patch ? { data: patch } : {}),
                ...(sentSlug !== e.syncedSlug ? { slug: sentSlug } : {}),
                ...extra,
              },
              this.loc(e),
            );
          } catch (err) {
            if (attempt === 0 && err instanceof ApiError && err.conflict) {
              await this.resolveConflict(id);
              continue;
            }
            throw err;
          }
          const cur = this.entries.get(id)!;
          this.entries.set(id, {
            ...cur,
            version: a.version,
            status: a.status,
            synced: sentData,
            syncedSlug: a.slug,
            slug: cur.slug === sentSlug ? a.slug : cur.slug,
            published: a.publishedData ? a.publishedData : cur.published,
            scheduledAt: a.scheduledAt,
            unpublishAt: a.unpublishAt,
            displayLabel: a.displayLabel ?? cur.displayLabel,
            publicUrl: a.publicUrl ?? cur.publicUrl,
            updatedAt: a.updatedAt,
          });
          this.errors.delete(id);
          return;
        }
      } finally {
        this.saving.delete(id);
        this.emit();
      }
    })();
    this.inflight.set(id, job);
    try {
      await job;
    } finally {
      this.inflight.delete(id);
      // Edits made while it was on its way are saved as usual.
      if (this.again.delete(id)) void this.save(id);
      else this.scheduleSave(id);
    }
    return this.entries.get(id);
  }

  /**
   * Reads entries of a post type again after Core changed them without Studio (a batch): live ones
   * replace their working copy, new ones are added, and trashed or archived ones leave the lists.
   * Call it with nothing unsaved for those entries (`flush` first).
   */
  async reloadEntries(postType: string, ids: string[]) {
    const known = this.order.get(postType) ?? [];
    let order = [...known];
    // Eight at a time: a batch of 50 is 50 reads, and one after another they add up on a remote Core.
    const unique = [...new Set(ids)];
    const fetched: (AdminEntry | null)[] = [];
    for (let i = 0; i < unique.length; i += 8) {
      fetched.push(...(await Promise.all(unique.slice(i, i + 8).map((id) => this.api.content.get(postType, id).catch(() => null)))));
    }
    for (const [n, id] of unique.entries()) {
      const a = fetched[n];
      if (!a) continue;
      if (a.status === "trashed" || a.status === "archived" || a.trashedAt) {
        this.entries.delete(id);
        order = order.filter((x) => x !== id);
        continue;
      }
      const cur = this.entries.get(id);
      if (cur) this.entries.set(id, this.withLocalEdits(cur, this.ingest(a, cur.singleton)));
      else {
        this.entries.set(id, this.ingest(a, false));
        order.push(id);
      }
    }
    this.order.set(postType, order);
    this.persistRemoved();
    this.emit();
  }

  // Media -----------------------------------------------------------------------------------

  uploads = new Map<string, { name: string; progress: number }>();
  /** Who else has an entry open, per entry id (polled while it is on screen). */
  presence = new Map<string, PresenceEditor[]>();

  async pollPresence(id: string) {
    const e = this.entries.get(id);
    if (!e) return;
    try {
      const editors = await this.api.content.presence(e.postType, e.id, e.singleton, this.loc(e));
      const before = JSON.stringify(this.presence.get(id) ?? []);
      if (JSON.stringify(editors) === before) return;
      this.presence.set(id, editors);
      this.emit();
    } catch {
      // Presence is a courtesy: without it, editing still works.
    }
  }

  /** Re-reads one entry from Core when there are no unsaved local edits (e.g. external MCP or teammate edit). */
  async refreshEntry(id: string) {
    const e = this.entries.get(id);
    if (!e || e.removed || this.saving.has(id) || this.timers.has(id) || !looseEqual(e.data, e.synced) || e.slug !== e.syncedSlug) return;
    try {
      const fresh = e.singleton ? await this.api.content.singleton(e.postType, this.loc(e)) : await this.api.content.get(e.postType, e.id, this.loc(e));
      const cur = this.entries.get(id);
      if (!cur || cur.removed || this.saving.has(id) || this.timers.has(id) || !looseEqual(cur.data, cur.synced) || cur.slug !== cur.syncedSlug) return;
      if (fresh.version === cur.version && fresh.updatedAt === cur.updatedAt && fresh.status === cur.status) return;
      this.adopt(fresh, false);
      this.emit();
    } catch {
      // Silent: refresh is best-effort.
    }
  }

  /**
   * Joins Core's `/collab` room for an entry so this Studio user registers in Core's live presence
   * hub, receives real-time editor presence updates, and detects external (MCP/teammate) version
   * changes immediately. Falls back gracefully to polling if WebSockets are unavailable.
   */
  joinPresence(id: string): () => void {
    let closed = false;
    let ws: WebSocket | null = null;
    let poll: ReturnType<typeof setInterval> | null = null;

    const startFallbackPoll = () => {
      if (closed || poll) return;
      void this.pollPresence(id);
      poll = setInterval(() => void this.pollPresence(id), 15000);
    };

    const connect = async () => {
      const e = this.entries.get(id);
      if (!e || closed) return;
      if (typeof WebSocket === "undefined") {
        startFallbackPoll();
        return;
      }
      try {
        const loc = this.loc(e);
        const [ticket, wsTicket] = await Promise.all([
          this.api.content.collabToken(e.postType, e.id, e.singleton, loc),
          isCloudMode() ? mintCloudWsTicket() : Promise.resolve(null),
        ]);
        if (closed || !ticket?.ticket) return;
        const url = this.api.content.collabSocketUrl(e.postType, e.id, e.singleton, ticket.ticket, loc, wsTicket ?? undefined);
        ws = new WebSocket(url);
        ws.onmessage = (ev) => {
          if (closed || typeof ev.data !== "string") return;
          try {
            const msg = JSON.parse(ev.data) as { type?: string; editors?: PresenceEditor[]; entryVersion?: number };
            if ((msg.type === "welcome" || msg.type === "presence") && Array.isArray(msg.editors)) {
              const before = JSON.stringify(this.presence.get(id) ?? []);
              if (JSON.stringify(msg.editors) !== before) {
                this.presence.set(id, msg.editors);
                this.emit();
              }
            }
            if (msg.type === "welcome" && typeof msg.entryVersion === "number") {
              const cur = this.entries.get(id);
              if (cur && msg.entryVersion > cur.version) void this.refreshEntry(id);
            }
          } catch {
            // Ignore non-JSON frames (e.g. Yjs binary frames).
          }
        };
        ws.onerror = () => {
          if (!closed) startFallbackPoll();
        };
        ws.onclose = () => {
          ws = null;
          if (!closed) startFallbackPoll();
        };
      } catch {
        startFallbackPoll();
      }
    };

    void connect();
    return () => {
      closed = true;
      if (poll) clearInterval(poll);
      if (ws) {
        try {
          ws.close();
        } catch {
          // Ignore close errors.
        }
        ws = null;
      }
    };
  }

  async upload(file: File): Promise<MediaAsset> {
    const key = `${file.name}:${file.size}:${Date.now()}`;
    this.uploads.set(key, { name: file.name, progress: 0 });
    this.emit();
    try {
      const progress = (p: number) => {
        this.uploads.set(key, { name: file.name, progress: p });
        this.emit();
      };
      // Large files go straight to storage (presigned); small ones through Core in one request.
      const asset =
        file.size > DIRECT_UPLOAD_LIMIT
          ? await this.api.media.uploadDirect(file, progress).catch((err: unknown) => {
              if (err instanceof ApiError && err.status >= 400 && err.status < 500 && err.code !== "upload_failed") return this.api.media.upload(file, progress);
              throw err;
            })
          : await this.api.media.upload(file, progress);
      rememberAssetUrls([asset]);
      this.assets = [asset, ...this.assets.filter((a) => a.id !== asset.id)];
      return asset;
    } finally {
      this.uploads.delete(key);
      this.emit();
    }
  }

  /** Uploads a new file and points every draft that used asset `id` at it (one undo step). */
  async replaceAsset(id: string, file: File): Promise<MediaAsset> {
    const asset = await this.upload(file);
    const updates: { id: string; data: Data }[] = [];
    for (const e of this.entries.values()) {
      if (e.removed || !this.canEdit(e)) continue;
      const data = swapAsset(e.data, id, asset.id);
      if (data !== e.data) updates.push({ id: e.id, data });
    }
    if (updates.length) this.edit("Replace file", updates);
    return asset;
  }

  async updateAsset(id: string, input: { alt?: string; caption?: string; title?: string; credit?: string; focalPoint?: { x: number; y: number } | null }) {
    const clear: string[] = [];
    const body: { defaultAlt?: string; defaultCaption?: string; defaultTitle?: string; credit?: string; focalPoint?: { x: number; y: number } } = {};
    if (input.alt !== undefined) input.alt ? (body.defaultAlt = input.alt) : clear.push("defaultAlt");
    if (input.caption !== undefined) input.caption ? (body.defaultCaption = input.caption) : clear.push("defaultCaption");
    if (input.title !== undefined) input.title ? (body.defaultTitle = input.title) : clear.push("defaultTitle");
    if (input.credit !== undefined) input.credit ? (body.credit = input.credit) : clear.push("credit");
    if (input.focalPoint !== undefined) input.focalPoint ? (body.focalPoint = input.focalPoint) : clear.push("focalPoint");
    const asset = await this.api.media.update(id, { ...body, clearFields: clear });
    rememberAssetUrls([asset]);
    this.assets = this.assets.map((a) => (a.id === id ? asset : a));
    this.emit();
  }

  /** Imports a file from a public address (Core fetches it, refusing private networks). */
  async importAsset(url: string, meta: { filename?: string; alt?: string; caption?: string; title?: string; credit?: string; focalPoint?: { x: number; y: number } } = {}): Promise<MediaAsset> {
    const asset = await this.api.media.sideload({ url, ...meta });
    rememberAssetUrls([asset]);
    this.assets = [asset, ...this.assets.filter((a) => a.id !== asset.id)];
    this.emit();
    return asset;
  }

  /** Deletes a file; `force` deletes one still in use (owners and admins). */
  async removeAsset(id: string, force = false) {
    await this.api.media.remove(id, { force });
    this.assets = this.assets.filter((a) => a.id !== id);
    if (this.ui.asset === id) this.ui = { ...this.ui, asset: null };
    this.emit();
  }

  // UI --------------------------------------------------------------------------------------

  setUi(patch: Partial<Ui>) {
    const next = { ...this.ui, ...patch };
    if (patch.drawer === undefined) {
      // In compact windows the properties panel slides over when something is selected, and
      // goes away again when a block on the page is deselected.
      if (patch.selection || patch.item || patch.asset || patch.focusField || patch.settingsSection !== undefined) next.drawer = true;
      else if (patch.selection === null && this.ui.selection && (next.tab === "pages" || next.tab === "layers")) next.drawer = false;
    }
    if (patch.pinned !== undefined && patch.pinned !== this.ui.pinned) {
      try {
        localStorage.setItem("studio:pinned", patch.pinned ? "1" : "0");
      } catch {
        // Storage unavailable: the pin lasts for this session.
      }
    }
    const before = this.ui;
    this.ui = next;
    if (before.tab !== next.tab || before.collection !== next.collection || before.item !== next.item || before.settingsSection !== next.settingsSection) this.onUiChange?.(before);
    this.emit();
  }

  /** Opens an entry where it is edited: its page, its Content item, or its Settings section. */
  open(e: Entry) {
    const m = this.model;
    if (m.pages && e.postType === m.pages.postType) this.setUi({ tab: "layers", view: { kind: "page", id: e.id }, selection: null });
    else if (e.singleton) this.setUi({ tab: "settings", settingsSection: m.settings.find((s) => s.singleton === e.postType)?.id ?? this.ui.settingsSection });
    else this.setUi({ tab: "content", collection: e.postType, item: e.id });
  }

  toast(text: string, tone: Toast["tone"] = "info", extra: Pick<Toast, "action" | "href"> = {}) {
    const id = ++this.toastId;
    // The same words again replace the message on screen instead of piling up.
    this.toasts = [...this.toasts.filter((t) => t.text !== text || t.tone !== tone).slice(-2), { id, text, tone, ...extra }];
    this.emit();
    setTimeout(() => this.dismiss(id), tone === "error" ? 9000 : extra.action ? 7000 : 4500);
  }

  dismiss(id: number) {
    this.toasts = this.toasts.filter((t) => t.id !== id);
    this.emit();
  }
}

export const store = new Store();

/** Re-renders the component whenever the store changes. */
export function useStore(): Store {
  useSyncExternalStore(store.subscribe, store.getTick);
  return store;
}

if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", (event) => {
    if (store.unsaved.length > 0 || store.saving.size > 0) event.preventDefault();
  });
}
