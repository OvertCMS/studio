/**
 * Studio as a desktop app (src-tauri/): what changes when the window, not a browser tab, is
 * Studio's home. The app serves Studio from its own server on 127.0.0.1, which says so in
 * `/studio-config.json` (`desktop`), and answers `/desktop-api/v1/…` for what only the app can do:
 * the connections (a Core and the site's folder on this computer, or OvertCMS Cloud), the folder
 * picker, the person's browser, Downloads and the keychain. Everything else is the same Studio.
 */
import type { StudioConfig } from "../lib/api";

export interface DesktopConnection {
  id: string;
  kind: "core" | "cloud";
  name: string;
  builtin?: boolean;
  coreUrl?: string | null;
  workspaceDir?: string | null;
  folderName?: string | null;
}

export interface DesktopInfo {
  version: string;
  platform: string;
  connection: DesktopConnection | null;
  /** The site runs on a dev server on this computer: the Canvas is a real browser on it. */
  devServer: boolean;
  /** True when Studio Desktop is running its built-in local OvertCMS Core engine. */
  localCore: boolean;
  /** Why the built-in Core is not running (it failed to start, or stopped). */
  coreError?: string;
  /** Currently active site slug inside the active Core connection. */
  activeSite?: string;
  /**
   * For a site on this computer: OvertCMS publishing service in reach through the app.
   */
  cloud: { apiUrl: string; appUrl: string; connected: boolean } | null;
}

export interface DesktopState {
  version: string;
  platform: string;
  active: string | null;
  connections: DesktopConnection[];
}

export interface PickedFolder {
  path: string | null;
  folder: { name: string | null; isSite: boolean; packageName: string | null; installed: boolean } | null;
}

export interface PickedLocalFile {
  kind?: "file" | "folder" | "image";
  path: string;
  name: string;
  bytes: number;
  mimeType: string;
  dataUrl?: string;
}

export interface LocalFileReadResult {
  path: string;
  kind: "text" | "pdf";
  bytes: number;
  startLine: number;
  endLine: number;
  totalLines: number;
  truncated: boolean;
  content: string;
}

/** What the person let a chat read outside the site folder. */
export interface LocalAccess {
  /** Files, and folders with all they hold. */
  approved: string[];
  /** The chat runs with full access. */
  fullAccess?: boolean;
}

export interface LocalDirListResult {
  path: string;
  entries: Array<{ name: string; path: string; kind: "file" | "dir"; bytes: number }>;
  truncated: boolean;
}

export interface InspectReferenceScreenshot {
  viewport: "desktop" | "mobile";
  position: "top" | "mid";
  mimeType: "image/jpeg";
  dataBase64: string;
  width: number;
  height: number;
}

export interface InspectReferenceResult {
  ok: boolean;
  url: string;
  finalUrl?: string;
  title?: string;
  error?: string;
  tokens?: Record<string, unknown>;
  screenshots?: InspectReferenceScreenshot[];
}

let info: DesktopInfo | null = null;

/** Reads `desktop` from Studio's config: set when the app serves Studio. */
export function readDesktopInfo(raw: Record<string, unknown>): DesktopInfo | undefined {
  const d = raw.desktop;
  if (!d || typeof d !== "object") return undefined;
  const o = d as Record<string, unknown>;
  const c = o.connection && typeof o.connection === "object" ? (o.connection as DesktopConnection) : null;
  const cl = o.cloud && typeof o.cloud === "object" ? (o.cloud as Record<string, unknown>) : null;
  const cloud = cl && typeof cl.apiUrl === "string" ? { apiUrl: cl.apiUrl, appUrl: String(cl.appUrl ?? "https://app.overtcms.com"), connected: cl.connected === true } : null;
  return {
    version: String(o.version ?? ""),
    platform: String(o.platform ?? ""),
    connection: c,
    devServer: o.devServer === true,
    localCore: o.localCore === true,
    activeSite: typeof o.activeSite === "string" ? o.activeSite : undefined,
    cloud,
  };
}

export const isDesktop = () => info !== null;
export const isLocalCore = () => Boolean(info?.localCore);
export const desktopInfo = () => info;

export class DesktopError extends Error {
  constructor(
    message: string,
    readonly code = "desktop_error",
    /** The path the answer is about, with every link and ".." followed. */
    readonly path?: string,
  ) {
    super(message);
  }
}

export async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`/desktop-api/v1${path}`, {
    credentials: "same-origin",
    ...init,
    headers: { Accept: "application/json", ...(init.body && typeof init.body === "string" ? { "Content-Type": "application/json" } : {}), ...init.headers },
  });
  const body = (await res.json().catch(() => ({}))) as { error?: { code?: string; message?: string; path?: string } } & T;
  if (!res.ok) throw new DesktopError(body.error?.message ?? `The app could not do that (${res.status}).`, body.error?.code, body.error?.path);
  return body;
}

export const desktop = {
  state: () => call<DesktopState>("/state"),
  /** Stops the built-in Core if it runs, and starts it again. Rejects with the reason when it can't. */
  restartCore: () => call<{ ok: boolean }>("/core/restart", { method: "POST" }),
  addCore: (coreUrl: string, workspaceDir?: string) => call<DesktopState>("/connections", { method: "POST", body: JSON.stringify({ kind: "core", coreUrl, workspaceDir: workspaceDir || undefined }) }),
  addCloud: () => call<DesktopState>("/connections", { method: "POST", body: JSON.stringify({ kind: "cloud" }) }),
  activate: (id: string) => call<DesktopState>(`/connections/${encodeURIComponent(id)}/activate`, { method: "POST" }),
  forget: (id: string) => call<DesktopState>(`/connections/${encodeURIComponent(id)}`, { method: "DELETE" }),
  pickFolder: () => call<PickedFolder>("/pick-folder", { method: "POST" }),
  pickLocalFolder: () => call<{ folder: { path: string; name: string } | null; skippedSecret?: boolean }>("/pick-local-folder", { method: "POST" }),
  pickFiles: () => call<{ files: PickedLocalFile[]; skippedSecrets?: number }>("/pick-files", { method: "POST" }),
  /** Reads a file of this computer. Outside the site folder only what `access` covers; anything else fails with `approval_required`. */
  readLocalFile: (path: string, access: LocalAccess, startLine?: number, endLine?: number) =>
    call<LocalFileReadResult>("/local-file/read", {
      method: "POST",
      body: JSON.stringify({ path, ...access, ...(startLine ? { startLine } : {}), ...(endLine ? { endLine } : {}) }),
    }),
  listLocalDir: (path: string, access: LocalAccess, limit?: number) =>
    call<LocalDirListResult>("/local-file/list", {
      method: "POST",
      body: JSON.stringify({ path, ...access, ...(limit ? { limit } : {}) }),
    }),
  setBusy: (busy: boolean) => call<{ ok: boolean; busy: boolean }>("/busy", { method: "POST", body: JSON.stringify({ busy }) }),
  openExternal: (url: string) => call<{ ok: boolean }>("/open-external", { method: "POST", body: JSON.stringify({ url }) }),
  inspectReference: (req: { url: string; viewports?: ("desktop" | "mobile")[] }) =>
    call<InspectReferenceResult>("/inspect-reference", {
      method: "POST",
      body: JSON.stringify(req),
    }),
  templates: () =>
    call<{
      templates: Array<{
        slug: string;
        name: string;
        summary: string;
        category?: string;
        tags?: string[];
        framework?: string;
        authorName?: string;
        authorUrl?: string;
        inspiredBy?: Array<{ name: string; url: string }>;
        demoUrl?: string;
      }>;
    }>("/templates").then((r) => r.templates ?? []),
  setActiveSite: (slug: string) => call<{ ok: boolean; slug: string; hasFolder: boolean; folder?: string }>("/active-site", { method: "POST", body: JSON.stringify({ slug }) }),
  createLocalSite: (input: { name: string; slug?: string; template?: string; dir?: string }) =>
    call<{ ok: boolean; slug: string; name: string; folder: string }>("/local-sites", { method: "POST", body: JSON.stringify(input) }),
  trashLocalSite: (slug: string) =>
    call<{ ok: boolean; slug: string }>(`/local-sites/${encodeURIComponent(slug)}/trash`, { method: "POST" }),
  restoreLocalSite: (slug: string) =>
    call<{ ok: boolean; slug: string }>(`/local-sites/${encodeURIComponent(slug)}/restore`, { method: "POST" }),
  purgeLocalSite: (slug: string) =>
    call<{ ok: boolean; purged: boolean; slug: string; chats: string[] }>(`/local-sites/${encodeURIComponent(slug)}`, { method: "DELETE" }),
  /** An import's first half: the site's code in a folder, and a new empty site for it in this computer's Core. */
  cloneSite: (
    params: {
      dir: string;
      siteSlug: string;
      siteName: string;
    },
    zip: Blob,
  ) => {
    const q = new URLSearchParams(params);
    return call<{ ok: boolean; folder: string; slug: string }>(`/clone-site?${q.toString()}`, {
      method: "POST",
      body: zip,
      headers: { "Content-Type": "application/zip" },
    });
  },
  /** Takes back an import that did not finish: its site, its folder's files, and what was open before. */
  discardClone: (slug: string) => call<{ ok: boolean }>(`/clone-site/${encodeURIComponent(slug)}`, { method: "DELETE" }),
};

/**
 * Google or GitHub sign-in to OvertCMS Cloud from the app: `start` opens the person's browser at
 * Cloud with a return address on this computer (`/__desktop/oauth`) and a PKCE challenge; `result`
 * is "pending" until the browser comes back, then hands over the one-time code and its verifier
 * once during Cloud OAuth sign-in.
 */
export interface CloudAuthResult {
  status: "idle" | "pending" | "done" | "error" | "expired";
  code?: string;
  codeVerifier?: string;
  redirectUri?: string;
  message?: string;
}
export const cloudAuth = {
  start: (provider: "google" | "github") => call<{ ok: boolean; redirectUri: string }>("/cloud-auth/start", { method: "POST", body: JSON.stringify({ provider }) }),
  result: () => call<CloudAuthResult>("/cloud-auth/result"),
  cancel: () => call<{ ok: boolean }>("/cloud-auth", { method: "DELETE" }),
};

/** A file into Downloads, shown in the Finder: what a browser does with a download. */
export async function saveDownload(blob: Blob, filename: string): Promise<string> {
  const res = await call<{ filename?: string }>(`/save-download?name=${encodeURIComponent(filename)}`, {
    method: "POST",
    body: blob,
    headers: { "Content-Type": "application/octet-stream" },
  });
  return res.filename ?? filename;
}

const connectListeners = new Set<() => void>();
/** App listens: "Switch connection" shows the connections screen. */
export function onShowConnect(fn: () => void) {
  connectListeners.add(fn);
  return () => void connectListeners.delete(fn);
}
export function showConnect() {
  for (const fn of connectListeners) fn();
}

/** Starts over with another connection: every place, store and session belongs to the old one. */
export function restartStudio() {
  location.replace("/");
}

// The keychain -----------------------------------------------------------------------------------
// The AI keys a person saves go to the system keychain, not the page's storage. Studio reads them
// synchronously, so they are loaded once before it starts and written through on every change.

const KEYCHAIN = "ai-keys";
let keychainValue: string | null = null;
let keychainUnreadable = false;
let keychainWrite: Promise<unknown> = Promise.resolve();

/** True when the initial macOS Keychain read was refused or failed, so writes must not overwrite existing keys. */
export const isKeychainUnreadable = () => keychainUnreadable;

async function loadKeychain() {
  try {
    const res = await call<{ value: string | null }>(`/secrets/${KEYCHAIN}`);
    keychainValue = res.value ?? null;
    keychainUnreadable = false;
  } catch {
    keychainValue = null;
    keychainUnreadable = true;
  }
}

function persistKeychain() {
  if (keychainUnreadable) return;
  const value = keychainValue;
  keychainWrite = keychainWrite.then(() =>
    (value === null ? call(`/secrets/${KEYCHAIN}`, { method: "DELETE" }) : call(`/secrets/${KEYCHAIN}`, { method: "PUT", body: JSON.stringify({ value }) })).catch(() => undefined),
  );
}

/** A Storage for the saved AI keys, kept in the keychain. Refuses writes when the keychain could not be read. */
export const keychainStorage: Pick<Storage, "getItem" | "setItem" | "removeItem"> = {
  getItem: () => keychainValue,
  setItem: (_key, value) => {
    if (keychainUnreadable) {
      throw new DesktopError("Could not save AI keys because system keychain access was denied or unavailable. Unlock your keychain and restart Studio.", "keychain_unreadable");
    }
    keychainValue = value;
    persistKeychain();
  },
  removeItem: () => {
    if (keychainUnreadable) {
      throw new DesktopError("Could not clear AI keys because system keychain access was denied or unavailable.", "keychain_unreadable");
    }
    keychainValue = null;
    persistKeychain();
  },
};

// The window ---------------------------------------------------------------------------------------

type TauriInternals = { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> };
const tauri = () => (globalThis as { __TAURI_INTERNALS__?: TauriInternals }).__TAURI_INTERNALS__;

/** The traffic lights are hidden in full screen, and so is the room Studio keeps for them. */
function watchFullScreen() {
  const root = document.documentElement;
  let pending = 0;
  const check = () => {
    const t = tauri();
    if (!t) return;
    window.clearTimeout(pending);
    pending = window.setTimeout(() => {
      void t.invoke("plugin:window|is_fullscreen", { label: "main" }).then(
        (full) => root.classList.toggle("desktop-fullscreen", full === true),
        () => undefined,
      );
    }, 60);
  };
  window.addEventListener("resize", check);
  check();
}

/** Links that leave Studio open in the person's browser, as a new tab would on the web. */
function openLinksOutside() {
  document.addEventListener(
    "click",
    (e) => {
      if (e.defaultPrevented || e.button !== 0) return;
      const a = e.target instanceof Element ? e.target.closest<HTMLAnchorElement>("a[href]") : null;
      if (!a || a.hasAttribute("download")) return;
      let url: URL;
      try {
        url = new URL(a.href, location.href);
      } catch {
        return;
      }
      if (url.origin === location.origin || !/^(https?|mailto):$/.test(url.protocol)) return;
      e.preventDefault();
      void desktop.openExternal(url.href).catch(() => undefined);
    },
    true,
  );
}

/**
 * Called once Studio's config is read: marks the page as the desktop app (`html.desktop`, with the
 * platform), loads the keychain, and watches the window. Returns whether Studio runs in the app.
 */
export async function startDesktop(config: StudioConfig): Promise<boolean> {
  if (!config.desktop) return false;
  const first = info === null;
  info = config.desktop;
  if (!first) return true;
  const root = document.documentElement;
  root.classList.add("desktop", `desktop-${info.platform === "macos" ? "mac" : info.platform}`);
  await loadKeychain();
  watchFullScreen();
  openLinksOutside();
  return true;
}
