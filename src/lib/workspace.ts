/**
 * Unified client for Studio's managed Astro client workspace & SSRF-safe web_fetch.
 *
 * Works identically in:
 * - OvertCMS Cloud mode (`https://api.overtcms.com/v1/studio/projects/{id}/workspace/*` & `/v1/studio/web/fetch`)
 * - Local dev/preview mode (`/workspace-api/v1/*` served by `scripts/workspace-middleware.ts`)
 */
import { hasDevServer, reloadCanvases } from "../desktop/browser";
import { isDesktop, saveDownload } from "../desktop/desktop";
import { useSyncExternalStore } from "react";
import { currentSite } from "./api";
import { activeCloudProject, cloudJson, cloudRequest, cloudState, isCloudMode, loadCloudStudioSites } from "./cloud";
import { store } from "./store";
import { isLocalDocPath } from "./workspaceRules";

export interface WorkspaceFileEntry {
  path: string;
  bytes: number;
}

export interface WorkspaceReadResult {
  path: string;
  content: string;
  startLine: number;
  endLine: number;
  totalLines: number;
}

export interface WorkspaceSearchHit {
  path: string;
  line: number;
  snippet: string;
  context?: string;
}

export interface WorkspaceFileEdit {
  target: string;
  replacement: string;
  replaceAll?: boolean;
}

export interface WorkspaceWriteResult {
  path: string;
  bytes: number;
  replacements?: number;
  commit?: string;
  prevCommit?: string;
}

export interface WorkspaceFileDiffResult {
  fromCommit: string;
  toCommit: string;
  path: string;
  diff: string;
  truncated: boolean;
}

export interface WorkspaceDiffSummaryResult {
  fromCommit: string;
  toCommit: string;
  fileCount: number;
  totalAdded: number;
  totalRemoved: number;
  files: Array<{ path: string; added: number; removed: number; binary?: boolean }>;
}

export interface WorkspaceBuildResult {
  ok: boolean;
  mode: string;
  promoted?: boolean;
  previewUrl?: string;
  liveUrl?: string;
  hasUnpublishedCode?: boolean;
  durationMs: number;
  pageCount?: number;
  jsBytes?: number;
  /** What is wrong across the built site (broken links, missing titles…): never a failed build. */
  problems?: string[];
  output?: string;
  error?: string;
}

export interface WorkspaceStatus {
  initialized: boolean;
  hasPreview: boolean;
  previewUrl?: string;
  published?: boolean;
  liveUrl?: string;
  headCommit?: string;
  publishedCommit?: string;
  hasUnpublishedCode?: boolean;
  changedFiles?: string[];
  fileCount: number;
}

export interface WebFetchDesignSignals {
  themeColor?: string;
  fonts?: string[];
  colors?: string[];
  headings?: string[];
  navLinks?: string[];
  og?: Record<string, string>;
  jsonLd?: unknown[];
  images?: Array<{ url: string; alt?: string }>;
}

export interface WebFetchResult {
  url: string;
  status: number;
  contentType: string;
  title: string;
  description: string;
  text: string;
  truncated: boolean;
  design?: WebFetchDesignSignals;
}

export interface WorkspacePreviewState {
  revision: number;
  building: boolean;
  siteKey: string | null;
  previewUrl: string | null;
  liveUrl: string | null;
  published: boolean;
  hasUnpublishedCode: boolean;
  needsRebuild: boolean;
  changedFiles: string[];
  files: string[];
  lastBuildMs: number | null;
  lastError: string | null;
}

let previewState: WorkspacePreviewState = {
  revision: 0,
  building: false,
  siteKey: null,
  previewUrl: null,
  liveUrl: null,
  published: false,
  hasUnpublishedCode: false,
  needsRebuild: false,
  changedFiles: [],
  files: [],
  lastBuildMs: null,
  lastError: null,
};

/** Per-site (`${projectId}:${siteSlug}`) Cloud rebuild-needed flag, preserved across site switches and resetWorkspacePreview(). */
const rebuildNeededSites = new Set<string>();
const revertListeners = new Set<() => void>();

export function onWorkspaceRevert(fn: () => void): () => void {
  revertListeners.add(fn);
  return () => revertListeners.delete(fn);
}

export function workspaceSiteKey(siteSlug?: string | null): string {
  const activeProjectId = isCloudMode() ? (activeCloudProject()?.id ?? "") : "local";
  const activeSite = (siteSlug ?? store.slug ?? currentSite()).trim() || "default";
  return `${activeProjectId}:${activeSite}`;
}

export function isWorkspaceForSite(ws: WorkspacePreviewState, siteSlug?: string | null): boolean {
  if (!ws.siteKey || siteSlug === null) return false;
  const slug = (siteSlug ?? store.slug ?? "").trim();
  if (!slug) return false;
  const expected = isCloudMode()
    ? `${activeCloudProject()?.id ?? ""}:${slug}`
    : `local:${slug}`;
  return ws.siteKey === expected;
}

export function isCloudRebuildNeeded(ws: WorkspacePreviewState, siteSlug?: string | null): boolean {
  if (!isCloudMode() || siteSlug === null) return false;
  const project = activeCloudProject();
  const slug = (siteSlug ?? store.slug ?? "").trim();
  if (!project || !slug) return false;
  const key = `${project.id}:${slug}`;
  return (ws.siteKey === key && ws.needsRebuild) || rebuildNeededSites.has(key);
}

export function markCloudRebuildNeeded(siteSlug?: string): boolean {
  if (!isCloudMode()) return false;
  const project = activeCloudProject();
  if (!project) return false;
  const slug = (siteSlug ?? store.slug ?? currentSite()).trim() || "default";
  const key = `${project.id}:${slug}`;
  const studioSite = cloudState().studioSites.find((x) => x.projectId === project.id && x.siteSlug === slug);
  const published =
    (previewState.siteKey === key && previewState.published) ||
    Boolean(studioSite?.liveSiteUrl) ||
    (!studioSite && slug === "default" && Boolean(project.liveSiteUrl));
  if (!published) return false;
  rebuildNeededSites.add(key);
  previewState =
    previewState.siteKey === key || !previewState.siteKey
      ? { ...previewState, needsRebuild: true }
      : { ...previewState };
  emit();
  return true;
}

const listeners = new Set<() => void>();
function emit() {
  for (const fn of listeners) fn();
}

export function subscribeWorkspace(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function useWorkspacePreview(): WorkspacePreviewState {
  return useSyncExternalStore(subscribeWorkspace, () => previewState);
}

export function workspacePreviewState(): WorkspacePreviewState {
  return previewState;
}

export function setWorkspacePreviewUrl(url: string | null) {
  const clean = url ? url.trim().replace(/\/+$/, "") : null;
  if (clean === previewState.previewUrl) return;
  previewState = { ...previewState, previewUrl: clean };
  emit();
}

export function setWorkspacePreviewStatus(
  siteKey: string,
  status: { previewUrl?: string | null; liveUrl?: string | null; published?: boolean; hasUnpublishedCode?: boolean; changedFiles?: string[]; files?: string[] },
) {
  const cleanPreview = status.previewUrl ? status.previewUrl.trim().replace(/\/+$/, "") : null;
  const cleanLive = status.liveUrl ? status.liveUrl.trim().replace(/\/+$/, "") : null;
  const published = Boolean(status.published);
  const hasUnpublishedCode = status.hasUnpublishedCode ?? (previewState.siteKey === siteKey ? previewState.hasUnpublishedCode : false);
  const needsRebuild = rebuildNeededSites.has(siteKey);
  const changedFiles = status.changedFiles ?? (previewState.siteKey === siteKey ? previewState.changedFiles : []);
  const files = status.files ?? (previewState.siteKey === siteKey ? previewState.files : []);
  if (
    previewState.siteKey === siteKey &&
    previewState.previewUrl === cleanPreview &&
    previewState.liveUrl === cleanLive &&
    previewState.published === published &&
    previewState.hasUnpublishedCode === hasUnpublishedCode &&
    previewState.needsRebuild === needsRebuild &&
    previewState.changedFiles === changedFiles &&
    previewState.files === files
  ) {
    return;
  }
  previewState = {
    ...previewState,
    siteKey,
    previewUrl: cleanPreview,
    liveUrl: cleanLive,
    published,
    hasUnpublishedCode,
    needsRebuild,
    changedFiles,
    files,
  };
  emit();
}

export function setWorkspaceFiles(siteKey: string, files: string[]) {
  if (previewState.siteKey && previewState.siteKey !== siteKey) return;
  previewState = { ...previewState, siteKey, files };
  emit();
}

let lastCodeChange = 0;
/** When the site's code last changed through Studio (a write, an edit, a delete, an undo): the dev server reloads the Canvas just after. */
export const lastWorkspaceCodeChange = () => lastCodeChange;

export function markWorkspaceCodeDirty(changedPath?: { add?: string; remove?: string; edited?: string; siteCodeChanged?: boolean; docs?: string[] }) {
  lastCodeChange = Date.now();
  let nextFiles = previewState.files;
  if (changedPath?.add && !nextFiles.includes(changedPath.add)) {
    nextFiles = [...nextFiles, changedPath.add].sort();
  } else if (changedPath?.remove && nextFiles.includes(changedPath.remove)) {
    nextFiles = nextFiles.filter((f) => f !== changedPath.remove);
  }
  if (changedPath?.docs?.length) {
    const merged = new Set(nextFiles);
    for (const d of changedPath.docs) {
      if (d) merged.add(d);
    }
    nextFiles = [...merged].sort();
  }
  const touched = changedPath?.edited ?? changedPath?.add ?? changedPath?.remove;
  const affectsPublishedSite =
    changedPath?.siteCodeChanged !== undefined
      ? changedPath.siteCodeChanged
      : touched
        ? !isLocalDocPath(touched)
        : true;
  let nextChanged = previewState.changedFiles;
  if (affectsPublishedSite && touched && !nextChanged.includes(touched)) {
    nextChanged = [...nextChanged, touched].sort();
  }
  // Always bump revision so open Canvas Markdown tabs auto-refresh after CLI or tool edits,
  // but only flip `hasUnpublishedCode` when actual publishable site code changed (not local .md docs).
  previewState = {
    ...previewState,
    revision: previewState.revision + 1,
    hasUnpublishedCode: affectsPublishedSite ? true : previewState.hasUnpublishedCode,
    changedFiles: nextChanged,
    files: nextFiles,
  };
  emit();
}

export function resetWorkspacePreview() {
  previewState = {
    revision: 0,
    building: false,
    siteKey: null,
    previewUrl: null,
    liveUrl: null,
    published: false,
    hasUnpublishedCode: false,
    needsRebuild: false,
    changedFiles: [],
    files: [],
    lastBuildMs: null,
    lastError: null,
  };
  emit();
}

store.onSiteChange(() => resetWorkspacePreview());

export function bumpWorkspacePreview(url?: string | null) {
  const nextUrl = url !== undefined ? (url ? url.trim().replace(/\/+$/, "") : null) : previewState.previewUrl;
  previewState = { ...previewState, revision: previewState.revision + 1, previewUrl: nextUrl };
  emit();
}

export function isWorkspaceAvailable(): boolean {
  if (isCloudMode()) return Boolean(activeCloudProject());
  return store.config.workspaceEnabled === true;
}

async function localJson<T>(path: string, init: RequestInit = {}, chat?: string): Promise<T> {
  const site = (store.slug || currentSite()).trim();
  const res = await fetch(`/workspace-api/v1${path}`, {
    ...init,
    credentials: "same-origin",
    headers: {
      Accept: "application/json",
      ...(site ? { "X-OvertCMS-Site": site } : {}),
      ...(chat ? { "X-OvertCMS-Chat": chat } : {}),
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...(init.headers as Record<string, string> | undefined),
    },
  });
  if (!res.ok) {
    let msg = `Workspace request failed (${res.status}).`;
    let code: string | undefined;
    try {
      const j = (await res.json()) as { error?: { code?: string; message?: string } };
      if (j.error?.message) msg = j.error.message;
      code = j.error?.code;
    } catch {
      // Ignore parse errors.
    }
    throw Object.assign(new Error(msg), { code });
  }
  return (await res.json()) as T;
}

function withSiteQuery(subpath: string, siteSlug?: string): string {
  const site = (siteSlug ?? currentSite()).trim() || "default";
  const sep = subpath.includes("?") ? "&" : "?";
  return `${subpath}${sep}site=${encodeURIComponent(site)}`;
}

/** `chat` is the chat a change is made for: this computer notes it, so rewinding one chat never undoes another's work. */
async function wsRequest<T>(subpath: string, init: RequestInit = {}, chat?: string): Promise<T> {
  if (isCloudMode()) {
    const project = activeCloudProject();
    if (!project) throw new Error("No active Cloud project selected.");
    return cloudJson<T>(`/v1/studio/projects/${encodeURIComponent(project.id)}/workspace${withSiteQuery(subpath)}`, {
      ...init,
      headers: {
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...(init.headers as Record<string, string> | undefined),
      },
    });
  }
  return localJson<T>(subpath, init, chat);
}

export const workspaceApi = {
  status: () => wsRequest<WorkspaceStatus>("/status"),
  init: () => wsRequest<WorkspaceStatus>("/init", { method: "POST" }),
  listFiles: (dir?: string, pattern?: string) => {
    const q = new URLSearchParams();
    if (dir) q.set("dir", dir);
    if (pattern) q.set("pattern", pattern);
    const qs = q.toString();
    return wsRequest<{ files: WorkspaceFileEntry[] }>(`/files${qs ? `?${qs}` : ""}`).then((r) => r.files ?? []);
  },
  readFile: (path: string, startLine?: number, endLine?: number) => {
    const q = new URLSearchParams({ path });
    if (startLine) q.set("startLine", String(startLine));
    if (endLine) q.set("endLine", String(endLine));
    return wsRequest<WorkspaceReadResult>(`/file?${q.toString()}`);
  },
  /** Reads raw, unnumbered file text (no 600-line AI cap) for Canvas document previews. */
  readFileRaw: (path: string) => {
    const q = new URLSearchParams({ path, raw: "1" });
    return wsRequest<WorkspaceReadResult>(`/file?${q.toString()}`);
  },
  writeFile: (path: string, content: string, chat?: string) =>
    wsRequest<WorkspaceWriteResult>("/file", {
      method: "PUT",
      body: JSON.stringify({ path, content }),
    }, chat).then((res) => {
      markWorkspaceCodeDirty({ add: res.path });
      return res;
    }),
  editFile: (path: string, target: string, replacement: string, replaceAll = false, chat?: string) =>
    wsRequest<WorkspaceWriteResult>("/file", {
      method: "PATCH",
      body: JSON.stringify({ path, target, replacement, replaceAll }),
    }, chat).then((res) => {
      markWorkspaceCodeDirty({ edited: res.path });
      return res;
    }),
  editFileBatch: (path: string, edits: WorkspaceFileEdit[], chat?: string) =>
    wsRequest<WorkspaceWriteResult>("/file", {
      method: "PATCH",
      body: JSON.stringify({ path, edits }),
    }, chat).then((res) => {
      markWorkspaceCodeDirty({ edited: res.path });
      return res;
    }),
  deleteFile: (path: string, chat?: string) =>
    wsRequest<WorkspaceWriteResult>(`/file?path=${encodeURIComponent(path)}`, {
      method: "DELETE",
    }, chat).then((res) => {
      markWorkspaceCodeDirty({ remove: res.path });
      return res;
    }),
  search: (query: string, dir?: string, options?: { glob?: string; contextLines?: number }) =>
    wsRequest<{ hits: WorkspaceSearchHit[] }>("/search", {
      method: "POST",
      body: JSON.stringify({
        query,
        ...(dir ? { dir } : {}),
        ...(options?.glob ? { glob: options.glob } : {}),
        ...(options?.contextLines ? { contextLines: options.contextLines } : {}),
      }),
    }).then((r) => r.hits ?? []),
  diffSummary: (fromCommit: string, toCommit: string) => {
    const q = new URLSearchParams({ from: fromCommit, to: toCommit });
    return wsRequest<WorkspaceDiffSummaryResult>(`/diff?${q.toString()}`);
  },
  fileDiff: (fromCommit: string, toCommit: string, path: string) => {
    const q = new URLSearchParams({ from: fromCommit, to: toCommit, path });
    return wsRequest<WorkspaceFileDiffResult>(`/diff?${q.toString()}`);
  },
  revert: (commit: string, afterCommit?: string | null, force = false, keep: string[] = [], chat?: string) =>
    wsRequest<WorkspaceStatus>("/revert", {
      method: "POST",
      body: JSON.stringify({ commit, ...(afterCommit ? { afterCommit } : {}), ...(force ? { force: true } : {}), ...(keep.length ? { keep } : {}) }),
    }, chat).then((st) => {
      lastCodeChange = Date.now();
      previewState = {
        ...previewState,
        hasUnpublishedCode: st.hasUnpublishedCode !== undefined ? Boolean(st.hasUnpublishedCode) : previewState.hasUnpublishedCode,
      };
      emit();
      for (const fn of revertListeners) fn();
      return st;
    }),
  async build(mode: "preview" | "publish" = "preview", options?: { forceRebuild?: boolean }): Promise<WorkspaceBuildResult> {
    const activeProjectId = isCloudMode() ? (activeCloudProject()?.id ?? "") : "local";
    const activeSite = currentSite().trim() || "default";
    const siteKey = `${activeProjectId}:${activeSite}`;
    previewState = { ...previewState, building: true, siteKey, lastError: null };
    emit();
    try {
      const res = await wsRequest<WorkspaceBuildResult>("/build", {
        method: "POST",
        body: JSON.stringify({ mode, ...(options?.forceRebuild ? { forceRebuild: true } : {}) }),
      });
      if (mode === "publish" && res.ok) rebuildNeededSites.delete(siteKey);
      // When instant-promoting an already-built draft preview to live, Canvas is already showing
      // that exact build — keep revision and previewUrl untouched so the Canvas never reloads or flickers.
      const keepCurrentFrame = Boolean(res.ok && res.promoted && previewState.previewUrl);
      previewState = {
        ...previewState,
        revision: res.ok && !keepCurrentFrame ? previewState.revision + 1 : previewState.revision,
        building: false,
        siteKey,
        previewUrl: keepCurrentFrame
          ? previewState.previewUrl
          : res.previewUrl
            ? res.previewUrl.replace(/\/+$/, "")
            : previewState.previewUrl,
        liveUrl: res.liveUrl ? res.liveUrl.replace(/\/+$/, "") : previewState.liveUrl,
        published: mode === "publish" && res.ok ? true : previewState.published,
        hasUnpublishedCode: mode === "publish" && res.ok ? false : (res.hasUnpublishedCode ?? previewState.hasUnpublishedCode),
        needsRebuild: mode === "publish" && res.ok ? false : rebuildNeededSites.has(siteKey),
        changedFiles: mode === "publish" && res.ok ? [] : previewState.changedFiles,
        lastBuildMs: res.durationMs,
        lastError: res.ok ? null : res.output || res.error || "Build failed",
      };
      emit();
      // The site lists show whether it is live, and where.
      if (mode === "publish" && res.ok && isCloudMode()) void loadCloudStudioSites().catch(() => undefined);
      return res;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      previewState = { ...previewState, building: false, lastError: msg };
      emit();
      throw err;
    }
  },
  webFetch: (url: string) => {
    if (isCloudMode()) {
      return Promise.reject(new Error("Web fetch is only available in OvertCMS Studio desktop mode."));
    }
    return localJson<WebFetchResult>("/web-fetch", {
      method: "POST",
      body: JSON.stringify({ url }),
    });
  },
  /** Downloads the full static Astro site source code as a clean `.zip` archive (zero lock-in). */
  /** Downloads the site's code as a .zip: the active Cloud project/site's, or another one by id/site. */
  async downloadExportZip(fallbackSlug = "site", projectId?: string, siteSlug?: string): Promise<string> {
    const res = isCloudMode()
      ? (() => {
          const id = projectId ?? activeCloudProject()?.id;
          if (!id) throw new Error("No active Cloud project selected.");
          return cloudRequest(`/v1/studio/projects/${encodeURIComponent(id)}/workspace${withSiteQuery("/export", siteSlug)}`, {
            method: "GET",
            headers: { Accept: "application/zip" },
          });
        })()
      : fetch("/workspace-api/v1/export", { credentials: "same-origin", headers: { Accept: "application/zip" } });
    const response = await res;
    if (!response.ok) throw new Error(`Could not export site code (${response.status}).`);
    const cd = response.headers.get("Content-Disposition") ?? "";
    const match = /filename="([^"]+)"/.exec(cd);
    const filename = match?.[1] || `${fallbackSlug}-site.zip`;
    const blob = await response.blob();
    // The desktop app saves it to Downloads and shows it in the Finder.
    if (isDesktop()) return saveDownload(blob, filename);
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    return filename;
  },
};

/**
 * After a change, the Canvas catches up: the static preview builds again, unless the Canvas shows
 * the site's dev server (the desktop app with the site's folder), which has already reloaded the page.
 */
export function refreshPreview(_opts: { content?: boolean } = {}): Promise<unknown> {
  if (hasDevServer() && !isCloudMode()) {
    // Reload the browser canvas cleanly after code or content updates.
    reloadCanvases();
    return Promise.resolve();
  }
  // Without the site's code there is nothing here to build.
  if (!isWorkspaceAvailable()) return Promise.resolve();
  return workspaceApi
    .build("preview")
    .then((res) => {
      if (res.ok) reloadCanvases();
    })
    .catch(() => undefined);
}
