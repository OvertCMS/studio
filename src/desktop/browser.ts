/**
 * The Canvas as a real browser, in the desktop app: each Canvas tab is a native browser view (WebKit
 * on macOS) that the app lays over the window where the Canvas pane is (src-tauri/src/canvas.rs),
 * showing the site from its dev server, which reloads a page the moment a file of the site changes.
 *
 * - `devServer`: the site's dev server (state, address, output; restart).
 * - `canvasApi`: one view per Canvas tab: place it, move it, read it, run scripts in it, take its
 *   picture. The AI's browser tools (src/ai/tools/browser.ts) use the same calls.
 * - `onDesktopEvent`: the app's events (Server-Sent Events): the dev server's state, each view's
 *   address, title and progress, and what its pages post: Studio's shortcuts pressed in the page,
 *   "Point to ask" picks, pages opened in a new window.
 */
import { useEffect, useSyncExternalStore } from "react";
import { call, desktopInfo, isDesktop } from "./desktop";

export interface DevStatus {
  state: "idle" | "starting" | "ready" | "error";
  url: string | null;
  port: number | null;
  folder: string | null;
  error: string | null;
  readyMs: number | null;
  /** Bumps on every start: a new server, so the Canvas loads its page again. */
  generation: number;
}

export interface DevLogLine {
  seq: number;
  stream: "out" | "err";
  text: string;
}

export interface CanvasState {
  url: string;
  title: string;
  loading: boolean;
  progress: number;
  canBack: boolean;
  canForward: boolean;
}

export interface Bounds {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** What a "Point to ask" click picked in the page. */
export interface PickedElement {
  url: string;
  path: string;
  title: string;
  selector: string;
  role: string;
  tag: string;
  name: string;
  text: string;
  html: string;
  section: string;
  /** Where in the site's code it comes from ("src/components/Hero.astro:12"), innermost first. */
  source: string[];
  box: { x: number; y: number; width: number; height: number };
  style: { color: string; background: string; font: string };
  elements?: PickedElement[];
  styleChanges?: Array<{ selector: string; source?: string | null; property: string; previousValue: string; value: string }>;
  region?: { x: number; y: number; width: number; height: number };
  note?: string;
  /** What was drawn over the page, line by line, in the window's coordinates. */
  strokes?: Array<Array<[number, number]>>;
  viewport?: { width: number; height: number };
}

export type DesktopEvent =
  | ({ type: "dev" } & DevStatus)
  | ({ type: "state"; canvas: string } & CanvasState)
  | { type: "load"; canvas: string; url: string; finished: boolean }
  | { type: "title"; canvas: string; title: string }
  | { type: "open"; canvas: string; url: string }
  | { type: "closed"; canvas: string }
  | { type: "page-key"; canvas: string; key: string; meta: boolean; ctrl: boolean; shift: boolean; alt: boolean }
  | { type: "page-point"; canvas: string; info: PickedElement }
  /** A Google or GitHub sign-in to Cloud came back from the browser (server/desktop.rs). */
  | { type: "cloud-auth" }
  /** An AI agent's own sign-in program ended (server/agents.rs). */
  | { type: "agent-sign-in"; id: string; exit: number }
  /** An AI agent's official CLI installer ended (server/agents.rs). */
  | { type: "agent-install"; id: string; exit: number }
  | { type: "page-point-cancel"; canvas: string }
  | { type: "page-nav"; canvas: string; url: string; title: string }
  | { type: "page-focus"; canvas: string }
  | { type: "page-error"; canvas: string; text: string }
  /** A native desktop application menu item was clicked (src-tauri/src/menu.rs). */
  | { type: "menu-action"; action: string }
  /** Agent browser tool requested switching Canvas viewport between desktop and mobile. */
  | { type: "canvas-device"; id: string; mobile: boolean }
  /** Host memory/disk resource warning emitted by the background watchdog. */
  | { type: "resource-warning"; kind: "memory" | "disk"; message: string }
  /** Built-in auto-updater state transition (src-tauri/src/updates.rs). */
  | {
      type: "update";
      status: "idle" | "checking" | "upToDate" | "available" | "downloading" | "ready" | "installing" | "error";
      currentVersion: string;
      version?: string | null;
      notes?: string | null;
      percent?: number | null;
      message?: string | null;
      releasesUrl?: string;
    };

/** The Canvas is a real browser here: the desktop app, on a computer it can show it on. */
export const hasNativeCanvas = () => {
  const d = desktopInfo();
  return Boolean(d && (d.platform === "macos" || d.platform === "windows"));
};
/** The site runs on its dev server here (a Core with the site's folder on this computer). */
export const hasDevServer = () => Boolean(desktopInfo()?.devServer);

// Events -------------------------------------------------------------------------------------------

const listeners = new Set<(e: DesktopEvent) => void>();
let source: EventSource | null = null;
let retry: ReturnType<typeof setTimeout> | null = null;
let retryDelayMs = 1000;

function connect() {
  if (source || !isDesktop() || typeof EventSource === "undefined") return;
  source = new EventSource("/desktop-api/v1/events", { withCredentials: true });
  source.onopen = () => {
    retryDelayMs = 1000;
  };
  source.onmessage = (m) => {
    let e: DesktopEvent;
    try {
      e = JSON.parse(m.data) as DesktopEvent;
    } catch {
      return;
    }
    if (e.type === "dev") setDev(e);
    else if (e.type === "state") setCanvas(e.canvas, e);
    else if (e.type === "page-nav") {
      const cur = canvases.get(e.canvas);
      if (cur && (cur.url !== e.url || (e.title && cur.title !== e.title))) {
        setCanvas(e.canvas, { ...cur, url: e.url, title: e.title || cur.title });
      }
    } else if (e.type === "closed") dropCanvas(e.canvas);
    for (const fn of listeners) fn(e);
  };
  source.onerror = () => {
    // Exponential backoff (1s → 30s) while the server restarts or the computer sleeps.
    source?.close();
    source = null;
    if (!retry) {
      const wait = retryDelayMs;
      retryDelayMs = Math.min(30_000, retryDelayMs * 2);
      retry = setTimeout(() => {
        retry = null;
        if (listeners.size || devSubs.size || canvasSubs.size) connect();
      }, wait);
    }
  };
}

export function onDesktopEvent(fn: (e: DesktopEvent) => void): () => void {
  listeners.add(fn);
  connect();
  return () => void listeners.delete(fn);
}

// The dev server ------------------------------------------------------------------------------------

let dev: DevStatus = { state: "idle", url: null, port: null, folder: null, error: null, readyMs: null, generation: 0 };
const devSubs = new Set<() => void>();
function setDev(e: DevStatus) {
  const { state, url, port, folder, error, readyMs, generation } = e;
  dev = { state, url, port, folder, error, readyMs, generation };
  for (const fn of devSubs) fn();
}

export const devServer = {
  status: () => call<DevStatus>("/dev/status"),
  start: () => call<DevStatus>("/dev/start", { method: "POST" }).then((s) => (setDev(s), s)),
  restart: () => call<DevStatus>("/dev/restart", { method: "POST" }).then((s) => (setDev(s), s)),
  logs: (since = 0) => call<{ lines: DevLogLine[]; status: DevStatus }>(`/dev/logs?since=${since}`),
  current: () => dev,
};

/** The dev server's state, live. Asks the app to start it if it is not running. */
export function useDevServer(enabled: boolean): DevStatus {
  const s = useSyncExternalStore(
    (fn) => {
      devSubs.add(fn);
      connect();
      return () => void devSubs.delete(fn);
    },
    () => dev,
  );
  useEffect(() => {
    if (!enabled) return;
    void devServer.start().catch(() => undefined);
  }, [enabled]);
  return s;
}

// The views -------------------------------------------------------------------------------------------

const canvases = new Map<string, CanvasState>();
const canvasSubs = new Set<() => void>();
function setCanvas(id: string, e: CanvasState) {
  const { url, title, loading, progress, canBack, canForward } = e;
  canvases.set(id, { url, title, loading, progress, canBack, canForward });
  for (const fn of canvasSubs) fn();
}
function dropCanvas(id: string) {
  canvases.delete(id);
  for (const fn of canvasSubs) fn();
}

/** A view's address, title, progress and history, live (null until it reports). */
export function useCanvasState(id: string | null): CanvasState | null {
  return useSyncExternalStore(
    (fn) => {
      canvasSubs.add(fn);
      connect();
      return () => void canvasSubs.delete(fn);
    },
    () => (id ? (canvases.get(id) ?? null) : null),
  );
}
export const canvasStateOf = (id: string) => canvases.get(id) ?? null;

const post = <T = { ok: boolean }>(path: string, body?: unknown) => call<T>(`/canvas/${path}`, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) });
const enc = encodeURIComponent;

const navListeners = new Set<(id: string, url: string) => void>();
/** Notifies listeners (e.g. NativeCanvas) immediately when Studio initiates a Canvas navigation. */
export function onCanvasNavigate(fn: (id: string, url: string) => void): () => void {
  navListeners.add(fn);
  return () => void navListeners.delete(fn);
}
export function notifyCanvasNavigate(id: string, url: string) {
  for (const fn of navListeners) fn(id, url);
}

export const canvasApi = {
  /** Opens a view (`existing`: it was open already, on whatever page it showed). */
  open: (id: string, url: string, bounds: Bounds, visible: boolean) => post<{ ok: boolean; existing?: boolean }>(`${enc(id)}/open`, { url, bounds, visible }),
  place: (id: string, bounds: Bounds, visible: boolean) => post(`${enc(id)}/place`, { bounds, visible }),
  navigate: (id: string, url: string) => {
    notifyCanvasNavigate(id, url);
    return post(`${enc(id)}/navigate`, { url });
  },
  back: (id: string) => post(`${enc(id)}/back`),
  forward: (id: string) => post(`${enc(id)}/forward`),
  reload: (id: string, hard = false) => post(`${enc(id)}/reload`, { hard }),
  stop: (id: string) => post(`${enc(id)}/stop`),
  zoom: (id: string, zoom: number) => post(`${enc(id)}/zoom`, { zoom }),
  device: (id: string, mobile: boolean) => post(`${enc(id)}/device`, { mobile }),
  theme: (id: string, theme: "dark" | "light" | null) => post(`${enc(id)}/theme`, { theme }),
  pick: (id: string, picking: boolean) => post(`${enc(id)}/pick`, { picking }),
  devtools: (id: string) => post(`${enc(id)}/devtools`),
  focus: (id: string) => post(`${enc(id)}/focus`),
  close: (id: string) => call<{ ok: boolean }>(`/canvas/${enc(id)}`, { method: "DELETE" }),
  hideAll: () => post("hide-all"),
  reset: () => post("reset"),
  state: (id: string) => call<CanvasState>(`/canvas/${enc(id)}/state`),
  /** A script's value (an expression, run at once). */
  eval: async <T = unknown>(id: string, expr: string, timeoutMs = 10_000): Promise<T> => {
    const r = await post<{ value?: T; error?: string }>(`${enc(id)}/eval`, { expr, timeoutMs });
    if (r.error) throw new Error(r.error);
    return r.value as T;
  },
  /** An async function body (`await`, `return`) run in the page, and its value. */
  run: async <T = unknown>(id: string, body: string, timeoutMs = 15_000): Promise<T> => {
    const r = await post<{ value?: T; error?: string }>(`${enc(id)}/eval`, { body, timeoutMs });
    if (r.error) throw new Error(r.error);
    return r.value as T;
  },
  /** A JPEG of what the view shows, base64. */
  screenshot: (id: string, maxWidth = 1280, quality = 0.8) => call<{ mediaType: string; data: string }>(`/canvas/${enc(id)}/screenshot?as=json&maxWidth=${maxWidth}&quality=${quality}`),
  /** A picture of the view, then the view hidden: Studio shows the picture while its menus are open. */
  cover: async (id: string): Promise<string | null> => {
    const res = await fetch(`/desktop-api/v1/canvas/${enc(id)}/cover`, { method: "POST", credentials: "same-origin" });
    if (!res.ok) return null;
    return URL.createObjectURL(await res.blob());
  },
};

const reloaders = new Set<() => void>();
/** Loads the Canvas's pages again (content changed in Core: the dev server reloads only for code). */
export function reloadCanvases() {
  for (const fn of reloaders) fn();
}
export function onReloadCanvases(fn: () => void): () => void {
  reloaders.add(fn);
  return () => void reloaders.delete(fn);
}

// What the AI's browser tools drive -------------------------------------------------------------------

/** The Canvas pane, as the AI's browser tools see it (registered by PreviewBrowser while it shows). */
export interface CanvasController {
  /** The browser view of the canvas in front, once it is open; null otherwise. */
  view(): string | null;
  /** Brings the browser to the front (not Changes or Files; on a narrow window, the Canvas side). */
  reveal(): void;
  mobile(): boolean;
  setMobile(mobile: boolean): void;
}

let controller: CanvasController | null = null;
export function registerCanvasController(c: CanvasController): () => void {
  controller = c;
  return () => {
    if (controller === c) controller = null;
  };
}
export const canvasController = () => controller;

const openViews = new Set<string>();
export const setViewOpen = (id: string, open: boolean) => void (open ? openViews.add(id) : openViews.delete(id));
export const isViewOpen = (id: string) => openViews.has(id);

/** Why a view could not show its page, while that lasts (the Canvas says it, and the AI's tools). */
const failures = new Map<string, string>();
export const setViewFailure = (id: string, why: string | null) => void (why ? failures.set(id, why) : failures.delete(id));
export const viewFailure = (id: string) => failures.get(id) ?? null;

/** The chat beside the Canvas shows it again when asked (the person had closed it, a tool needs it). */
const openers = new Set<() => void>();
export function onOpenCanvas(fn: () => void): () => void {
  openers.add(fn);
  return () => void openers.delete(fn);
}
export function openCanvas() {
  for (const fn of openers) fn();
}

/**
 * The views Studio has open or kept hidden. Those no tab shows any more are closed, whichever pane
 * opened them, and the next view waits for that: the app keeps a few views at most.
 */
let keptViews = new Set<string>();
let closing: Promise<unknown> = Promise.resolve();
export function keepViews(ids: readonly string[]) {
  const gone = [...keptViews].filter((id) => !ids.includes(id));
  keptViews = new Set(ids);
  if (gone.length) closing = Promise.all([closing, ...gone.map((id) => canvasApi.close(id).catch(() => undefined))]);
}

/** Views left from before this page loaded (Studio reloaded): closed once, before the first opens. */
let fresh: Promise<unknown> | null = null;
export function freshStart(): Promise<unknown> {
  if (!fresh) fresh = canvasApi.reset().catch(() => undefined);
  return fresh.then(() => closing);
}

/** Studio's own view takes the keyboard back (after a key pressed in the page opened a menu). */
export const focusStudio = () => call<{ ok: boolean }>("/focus", { method: "POST" }).catch(() => undefined);

/** Where the views are on screen now: tooltips keep out of them (nothing of Studio's draws over a view). */
const rects = new Map<string, DOMRect>();
export const setViewRect = (id: string, r: DOMRect | null) => void (r ? rects.set(id, r) : rects.delete(id));
export const viewRects = () => [...rects.values()];
