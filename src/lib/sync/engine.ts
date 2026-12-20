/**
 * Syncing a site on this computer with OvertCMS Cloud, and putting it live there.
 *
 * A site built here (a Core on this computer, the site's code in a folder) is linked once to a
 * Cloud project and site. From then on a sync:
 * 1. compares: this folder's files (`/workspace-api/v1/sync/manifest`), Cloud's (its export,
 *    unpacked by the app) and the base the link keeps (`plan.ts`);
 * 2. sends what changed here (text files through Cloud's workspace API, binary ones once Cloud
 *    takes them), brings what changed on Cloud here as one Undo step, and asks about the files
 *    both sides changed;
 * 3. optionally sends the site's content: this Core's export, checked by a dry run on Cloud's Core
 *    first, then imported;
 * 4. optionally publishes on Cloud, which builds the site there and puts it live.
 * The base is saved after every sync, so the next one only moves what changed since.
 */
import { useSyncExternalStore } from "react";
import { media, mediaSrc, portable, sites as sitesApi } from "../api";
import type { CloudProject } from "../cloud";
import { store } from "../store";
import { markWorkspaceCodeDirty, refreshPreview } from "../workspace";
import { call as desktopCall, DesktopError } from "../../desktop/desktop";
import { cloudLink, cloudLinkAvailable, type CloudCapabilities, type ContentImportResult } from "./cloudLink";
import {
  buildPortablePatch,
  nextContentBase,
  parsePortableNDJSON,
  planContentSync,
  resolveContent,
  summarizeContent,
  type ContentBase,
  type ContentSnapshot,
  type ContentSyncPlan,
} from "./contentPlan";
import { nextBase, planSync, resolve, summarize, type Base, type FileInfo, type Manifest, type Side, type SyncPlan } from "./plan";

export interface CloudLinkRecord {
  version: 1;
  orgId?: string;
  projectId: string;
  projectName: string;
  siteSlug: string;
  siteName: string;
  liveUrl?: string;
  deliveryUrl?: string;
  linkedAt: string;
  lastSyncAt?: string;
  lastPublishAt?: string;
  contentSyncedAt?: string;
  /** What both sides had at the last sync (path → SHA-256). */
  base: Base;
  /** What both Cores agreed on at the last content sync (record key → canonical SHA-256). */
  contentBase?: ContentBase;
}

export interface SyncCheck {
  link: CloudLinkRecord;
  here: Manifest;
  cloud: Manifest;
  /** Cloud's copy, unpacked by the app, to bring files here from. */
  snapshot: string;
  plan: SyncPlan;
  caps: CloudCapabilities;
  localContent: ContentSnapshot;
  cloudContent: ContentSnapshot;
  localContentRaw: string;
  contentPlan: ContentSyncPlan;
}

export interface SyncResult {
  pushed: string[];
  pulled: string[];
  failed: { path: string; reason: string }[];
  content?: ContentImportResult;
  contentPushed?: number;
  contentPulled?: number;
  contentPullError?: string;
  mediaUploaded?: number;
  mediaPulled?: number;
  mediaFailed?: number;
  liveUrl?: string;
  publishError?: string;
  builtLocally?: boolean;
}

export type SyncProgress = { step: "code" | "content" | "publish"; done: number; total: number; label: string };

// This computer -----------------------------------------------------------------------------------

async function local<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`/workspace-api/v1/sync${path}`, { credentials: "same-origin", ...init, headers: { Accept: "application/json", ...init.headers } });
  const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } } & T;
  if (!res.ok) throw new DesktopError(body.error?.message ?? `The app could not do that (${res.status}).`);
  return body;
}

const toManifest = (files: FileInfo[]): Manifest => Object.fromEntries(files.map((f) => [f.path, f]));

const here = {
  manifest: () => local<{ files: FileInfo[] }>("/manifest").then((r) => toManifest(r.files)),
  async raw(path: string): Promise<Blob> {
    const res = await fetch(`/workspace-api/v1/sync/raw?path=${encodeURIComponent(path)}`, { credentials: "same-origin" });
    if (!res.ok) throw new DesktopError(`Could not read ${path}.`);
    return res.blob();
  },
  remote: (zip: Blob) => local<{ snapshot: string; files: FileInfo[] }>("/remote", { method: "POST", body: zip, headers: { "Content-Type": "application/zip" } }),
  pull: (snapshot: string, paths: string[], remove: string[]) =>
    local<{ written: string[]; removed: string[]; skipped: { path: string; reason: string }[] }>("/pull", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ snapshot, paths, remove, message: "studio: sync from OvertCMS Cloud" }),
    }),
  async build(opts: { deliveryUrl?: string; siteSlug?: string } = {}): Promise<{ ok: boolean; error?: string; output?: string }> {
    const res = await fetch("/workspace-api/v1/build", {
      method: "POST",
      credentials: "same-origin",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "publish",
        ...(opts.deliveryUrl ? { deliveryUrl: opts.deliveryUrl } : {}),
        ...(opts.siteSlug ? { siteSlug: opts.siteSlug } : {}),
      }),
    });
    const body = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string | { message?: string }; output?: string };
    if (!res.ok) {
      const msg = typeof body.error === "string" ? body.error : body.error?.message;
      throw new DesktopError(msg ?? `Local build failed (${res.status}).`);
    }
    return {
      ok: body.ok === true,
      error: typeof body.error === "string" ? body.error : body.error?.message,
      output: body.output,
    };
  },
  async packDist(): Promise<Blob> {
    const res = await fetch("/workspace-api/v1/sync/pack-dist", {
      method: "POST",
      credentials: "same-origin",
      headers: { Accept: "application/zip, application/json" },
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
      throw new DesktopError(body.error?.message ?? `Could not package the built site (${res.status}).`);
    }
    return res.blob();
  },
  async backupContent(ndjson: string): Promise<void> {
    await fetch("/workspace-api/v1/sync/backup-content", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/x-ndjson" },
      body: ndjson,
    }).catch(() => undefined);
  },
};

export const linkStore = {
  get: () => desktopCall<{ link: CloudLinkRecord | null }>("/cloud-link").then((r) => r.link),
  save: (link: CloudLinkRecord) => desktopCall<{ link: CloudLinkRecord }>("/cloud-link", { method: "PUT", body: JSON.stringify(link) }).then((r) => r.link),
  remove: () => desktopCall<{ link: null }>("/cloud-link", { method: "DELETE" }),
};

/**
 * Provisions a brand-new Cloud project for a user who has none yet and waits until its managed
 * Core is running, so first-time publishers go live in one click without leaving Studio.
 */
export async function ensureCloudProject(input: { name: string; slug?: string; onStatus?: (label: string) => void }): Promise<CloudProject> {
  input.onStatus?.("Creating your hosting workspace…");
  const created = await cloudLink.createProject({ name: input.name, slug: input.slug });
  const targetId = created.project.id;
  if (created.project.status === "running") return created.project;

  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    input.onStatus?.("Starting your OvertCMS Cloud engine…");
    await new Promise((r) => setTimeout(r, 2000));
    const list = await cloudLink.projects().catch(() => [] as CloudProject[]);
    const found = list.find((p) => p.id === targetId);
    if (found?.status === "running") return found;
    if (found && (found.status === "failed" || found.status === "error" || found.status === "deleted")) {
      throw new DesktopError("Your Cloud workspace failed to start. Try again in a moment.");
    }
  }
  throw new DesktopError("Your Cloud workspace is still starting up. Click Publish again in a few seconds.");
}

// The sync ------------------------------------------------------------------------------------------

/** Compares this folder and local Core with the linked Cloud site (files + 3-way content). */
export async function checkSync(link: CloudLinkRecord, prefer?: Side): Promise<SyncCheck> {
  const [mine, zip, caps, localExport, cloudExport] = await Promise.all([
    here.manifest(),
    cloudLink.exportZip(link.projectId, link.siteSlug),
    cloudLink.capabilities(),
    portable.export().then((r) => r.blob.text()).catch(() => ""),
    cloudLink.exportContent(link.projectId, link.siteSlug).catch(() => ""),
  ]);
  const remote = await here.remote(zip);
  const cloud = toManifest(remote.files);
  const plan = planSync(mine, cloud, link.base, { prefer, binaryUpload: caps.workspaceRawUpload });
  const localContent = parsePortableNDJSON(localExport);
  const cloudContent = parsePortableNDJSON(cloudExport);
  const contentPlan = planContentSync(localContent, cloudContent, link.contentBase, { prefer });
  return { link, here: mine, cloud, snapshot: remote.snapshot, plan, caps, localContent, cloudContent, localContentRaw: localExport, contentPlan };
}

/** Runs `fn` over `items`, a few at a time. */
async function pool<T>(items: T[], n: number, fn: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) {
        const item = items[next++] as T;
        await fn(item);
      }
    }),
  );
}

const reason = (err: unknown) => (err instanceof Error ? err.message : String(err));

export async function runSync(
  check: SyncCheck,
  opts: {
    choices?: Record<string, Side>;
    contentChoices?: Record<string, Side>;
    content?: boolean;
    publish?: boolean;
    onProgress?: (p: SyncProgress) => void;
  },
): Promise<SyncResult> {
  const { link } = check;
  const syncContent = opts.content ?? Boolean(opts.publish);
  const plan = resolve(check.plan, opts.choices ?? {}, check.here, check.cloud, { binaryUpload: check.caps.workspaceRawUpload });
  const contentPlan = resolveContent(check.contentPlan, opts.contentChoices ?? {}, check.localContent, check.cloudContent);
  const result: SyncResult = { pushed: [], pulled: [], failed: [] };
  const total = plan.push.length + plan.pull.length;
  let done = 0;
  const tick = (label: string) => opts.onProgress?.({ step: "code", done: ++done, total, label });

  // Here → Cloud.
  await pool(plan.push, 3, async (item) => {
    try {
      if (item.change === "removed") await cloudLink.removeFile(link.projectId, link.siteSlug, item.path);
      else if (item.binary) await cloudLink.writeRaw(link.projectId, link.siteSlug, item.path, await here.raw(item.path));
      else await cloudLink.writeFile(link.projectId, link.siteSlug, item.path, await (await here.raw(item.path)).text());
      result.pushed.push(item.path);
    } catch (err) {
      result.failed.push({ path: item.path, reason: reason(err) });
    }
    tick(item.path);
  });

  // Cloud → here, as one Undo step.
  if (plan.pull.length) {
    const take = plan.pull.filter((i) => i.change !== "removed").map((i) => i.path);
    const remove = plan.pull.filter((i) => i.change === "removed").map((i) => i.path);
    try {
      const res = await here.pull(check.snapshot, take, remove);
      result.pulled.push(...res.written, ...res.removed);
      result.failed.push(...res.skipped);
      if (res.written.length || res.removed.length) {
        markWorkspaceCodeDirty();
        void refreshPreview({ content: false });
      }
    } catch (err) {
      for (const p of [...take, ...remove]) result.failed.push({ path: p, reason: reason(err) });
    }
    done += plan.pull.length;
    opts.onProgress?.({ step: "code", done, total, label: "Bringing Cloud's changes here" });
  }

  const saved: CloudLinkRecord = { ...link, base: nextBase(link.base, check.here, check.cloud, result.pushed, result.pulled), lastSyncAt: new Date().toISOString() };

  // 3-way Content + Media-first sync:
  //   1. Push changed local records to Cloud (uploading missing media binaries FIRST so Core SHA-256 remaps IDs & R2 URLs).
  //   2. Pull changed Cloud records to local Core (saving a local NDJSON backup + downloading Cloud media FIRST).
  if (syncContent) {
    const pushedContentKeys: string[] = [];
    const pulledContentKeys: string[] = [];

    // 1. Push Local -> Cloud.
    if (contentPlan.push.length > 0) {
      opts.onProgress?.({ step: "content", done: 0, total: 2, label: "Syncing content and media to live…" });
      try {
        const pushKeys = contentPlan.push.map((i) => i.key);
        const patch = buildPortablePatch(check.localContent, pushKeys);

        // Upload missing local media binaries BEFORE NDJSON import so Core deduplicates by SHA-256 and remaps URLs.
        if (check.caps.mediaSync) {
          try {
            const [localAssets, cloudAssets] = await Promise.all([
              media.list().catch(() => []),
              cloudLink.listMedia(link.projectId, link.siteSlug).catch(() => []),
            ]);
            const shaOf = (a: { id: string; sha256?: string }, snap: ContentSnapshot) => a.sha256 || snap.mediaById[a.id]?.sha256 || "";
            const cloudBySha = new Set([
              ...Object.keys(check.cloudContent.mediaBySha256),
              ...cloudAssets.map((a) => shaOf(a as { id: string; sha256?: string }, check.cloudContent)).filter(Boolean),
            ]);
            const cloudByNameSize = new Set(cloudAssets.map((a) => `${a.filename}|${a.byteSize ?? 0}`));
            const neededIds = new Set(patch.mediaNeeded.map((m) => m.id));
            // On first sync, upload all local media; on incremental sync, upload any media referenced by pushed records or missing remotely.
            const candidates = contentPlan.firstSync
              ? localAssets
              : localAssets.filter((a) => {
                  const sha = shaOf(a as { id: string; sha256?: string }, check.localContent);
                  return neededIds.has(a.id) || !sha || !cloudBySha.has(sha);
                });
            const missing = candidates.filter((a) => {
              if (!a.filename) return false;
              const sha = shaOf(a as { id: string; sha256?: string }, check.localContent);
              if (sha && cloudBySha.has(sha)) return false;
              return !cloudByNameSize.has(`${a.filename}|${a.byteSize ?? 0}`);
            });
            if (missing.length) {
              let uploaded = 0;
              let failedMedia = 0;
              let idx = 0;
              await pool(missing, 3, async (asset) => {
                opts.onProgress?.({ step: "content", done: idx, total: missing.length, label: `Uploading media (${asset.filename})` });
                try {
                  const res = await fetch(mediaSrc(asset.id), { credentials: "same-origin" });
                  if (!res.ok) throw new Error(`HTTP ${res.status}`);
                  const bytes = await res.blob();
                  await cloudLink.uploadMedia(link.projectId, link.siteSlug, bytes, asset.filename);
                  uploaded++;
                } catch {
                  failedMedia++;
                } finally {
                  idx++;
                }
              });
              result.mediaUploaded = uploaded;
              if (failedMedia) result.mediaFailed = failedMedia;
            }
          } catch {
            // Non-fatal: proceed with NDJSON validation & import.
          }
        }

        const patchBlob = new Blob([patch.ndjson], { type: "application/x-ndjson" });
        const dry = await cloudLink.importContent(link.projectId, link.siteSlug, patchBlob, true);
        if (dry.errors?.length) {
          result.content = dry;
        } else {
          opts.onProgress?.({ step: "content", done: 1, total: 2, label: "Applying content updates to live…" });
          result.content = await cloudLink.importContent(link.projectId, link.siteSlug, patchBlob, false);
          if (!result.content.errors?.length) {
            pushedContentKeys.push(...pushKeys);
            result.contentPushed = pushKeys.length;
            saved.contentSyncedAt = new Date().toISOString();
          }
        }
      } catch (err) {
        result.content = { dryRun: true, siteSlug: link.siteSlug, components: 0, postTypes: 0, media: 0, entries: 0, redirects: 0, errors: [reason(err)] };
      }
    }

    // 2. Pull Cloud -> Local (never silently overwrites; backs up local NDJSON first).
    if (contentPlan.pull.length > 0) {
      opts.onProgress?.({ step: "content", done: 0, total: 2, label: "Bringing live content updates here…" });
      try {
        if (check.localContentRaw.trim()) {
          await here.backupContent(check.localContentRaw);
        }
        const pullKeys = contentPlan.pull.map((i) => i.key);
        const patch = buildPortablePatch(check.cloudContent, pullKeys);

        // Download any Cloud media referenced by pulled entries BEFORE importing NDJSON into local Core.
        const missingLocalMedia = patch.mediaNeeded.filter((m) => !(m.sha256 && check.localContent.mediaBySha256[m.sha256]) && !check.localContent.mediaById[m.id]);
        if (missingLocalMedia.length > 0) {
          let pulledMedia = 0;
          await pool(missingLocalMedia, 3, async (asset) => {
            try {
              const bytes = await cloudLink.downloadMedia(link.projectId, link.siteSlug, asset);
              const file = new File([bytes], asset.filename || `${asset.id}.bin`, { type: asset.mimeType || bytes.type || "application/octet-stream" });
              await media.upload(file);
              pulledMedia++;
            } catch {
              // Non-fatal: entry import still proceeds.
            }
          });
          if (pulledMedia) result.mediaPulled = pulledMedia;
        }

        const patchBlob = new Blob([patch.ndjson], { type: "application/x-ndjson" });
        const dryRes = await portable.import(patchBlob, { dryRun: true });
        if (!dryRes.valid || dryRes.summary?.errors?.length) {
          result.contentPullError = dryRes.summary?.errors?.join(" ") || "Could not validate live content for local import.";
        } else {
          const liveRes = await portable.import(patchBlob, { dryRun: false });
          if (!liveRes.valid || liveRes.summary?.errors?.length) {
            result.contentPullError = liveRes.summary?.errors?.join(" ") || "Could not import live content locally.";
          } else {
            pulledContentKeys.push(...pullKeys);
            result.contentPulled = pullKeys.length;
            saved.contentSyncedAt = new Date().toISOString();
            if (store.slug) void store.openSite(store.slug).catch(() => undefined);
          }
        }
      } catch (err) {
        result.contentPullError = reason(err);
      }
    }

    saved.contentBase = nextContentBase(link.contentBase, check.localContent, check.cloudContent, pushedContentKeys, pulledContentKeys);
  }

  // Live on Cloud: build locally on this computer and upload the validated static bundle.
  if (opts.publish) {
    if (check.caps.staticPublish) {
      opts.onProgress?.({ step: "publish", done: 0, total: 2, label: "Building the site on this computer…" });
      try {
        let deliveryUrl = saved.deliveryUrl;
        if (!deliveryUrl && (opts.content || saved.contentSyncedAt)) {
          const sites = await cloudLink.sites().catch(() => []);
          const matched = sites.find((s) => s.projectId === link.projectId && s.siteSlug === link.siteSlug);
          if (matched?.deliveryUrl) {
            deliveryUrl = matched.deliveryUrl;
            saved.deliveryUrl = deliveryUrl;
          }
        }
        const useCloudDelivery = Boolean(deliveryUrl && (syncContent || saved.contentSyncedAt));
        const built = await here.build({
          deliveryUrl: useCloudDelivery ? deliveryUrl : undefined,
          siteSlug: useCloudDelivery ? link.siteSlug : undefined,
        });
        if (!built.ok) {
          result.publishError = built.error || built.output || "Local site build failed.";
        } else {
          opts.onProgress?.({ step: "publish", done: 1, total: 2, label: "Publishing your site…" });
          const zip = await here.packDist();
          const res = await cloudLink.publishStatic(link.projectId, link.siteSlug, zip);
          if (res.ok) {
            result.builtLocally = true;
            result.liveUrl = res.liveUrl?.replace(/\/+$/, "") || link.liveUrl;
            saved.liveUrl = result.liveUrl;
            saved.lastPublishAt = new Date().toISOString();
            // Auto-populate local site's baseUrl on first publish so Search & AI (sitemap/robots/llms.txt)
            // immediately uses the real live address.
            if (result.liveUrl && store.site && !store.site.baseUrl) {
              void sitesApi
                .update({ baseUrl: result.liveUrl, clearFields: [] })
                .then((next) => {
                  store.site = next;
                  store.emit();
                })
                .catch(() => undefined);
            }
          } else {
            result.publishError = res.error || res.output || "Could not publish the site bundle.";
          }
        }
      } catch (err) {
        result.publishError = reason(err);
      }
    } else {
      opts.onProgress?.({ step: "publish", done: 0, total: 1, label: "Building and publishing on Cloud" });
      try {
        const res = await cloudLink.publish(link.projectId, link.siteSlug);
        if (res.ok) {
          result.liveUrl = res.liveUrl?.replace(/\/+$/, "") || link.liveUrl;
          saved.liveUrl = result.liveUrl;
          saved.lastPublishAt = new Date().toISOString();
        } else result.publishError = res.error || res.output || "Cloud's build did not finish.";
      } catch (err) {
        result.publishError = reason(err);
      }
    }
  }

  await linkStore.save(saved).catch(() => undefined);
  setState({ link: saved });
  void refreshSyncStatus();
  return result;
}

// The status the shell shows -------------------------------------------------------------------------

export interface SyncStatus {
  /** "unavailable": not a site on this computer. */
  phase: "unavailable" | "loading" | "unlinked" | "signed-out" | "checking" | "ready" | "error";
  link: CloudLinkRecord | null;
  summary: ReturnType<typeof summarize> | null;
  error: string | null;
  checkedAt: number | null;
}

let state: SyncStatus = { phase: "loading", link: null, summary: null, error: null, checkedAt: null };
const listeners = new Set<() => void>();
function setState(patch: Partial<SyncStatus>) {
  state = { ...state, ...patch };
  for (const fn of listeners) fn();
}

/** The saved link, read once (from this computer, no Cloud call): what Settings shows before any check. */
let linkRead = false;
function readLinkOnce() {
  if (linkRead || !cloudLinkAvailable()) return;
  linkRead = true;
  void linkStore
    .get()
    .then((link) => {
      if (state.link || checking) return;
      setState(link ? { link } : { link: null, phase: "unlinked" });
    })
    .catch(() => undefined);
}

export function useSyncStatus(): SyncStatus {
  readLinkOnce();
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => state,
  );
}

let checking: Promise<void> | null = null;

/** Looks again: the link, the Cloud session, and what would move. Cheap enough to run on demand. */
export function refreshSyncStatus(): Promise<void> {
  if (!cloudLinkAvailable()) {
    setState({ phase: "unavailable" });
    return Promise.resolve();
  }
  checking ??= (async () => {
    try {
      const link = await linkStore.get();
      if (!link) return setState({ phase: "unlinked", link: null, summary: null, error: null });
      setState({ link, phase: "checking" });
      if (!(await cloudLink.session())) return setState({ phase: "signed-out", summary: null, error: null });
      const check = await checkSync(link);
      const codeSum = summarize(check.plan);
      const contentSum = summarizeContent(check.contentPlan);
      const toCloud = codeSum.toCloud + contentSum.toCloud;
      const toHere = codeSum.toHere + contentSum.toHere;
      const conflicts = codeSum.conflicts + contentSum.conflicts;
      const combinedState = conflicts || (toCloud && toHere) ? "diverged" : toCloud ? "ahead" : toHere ? "behind" : "in-sync";
      setState({ phase: "ready", summary: { toCloud, toHere, conflicts, state: combinedState }, error: null, checkedAt: Date.now() });
    } catch (err) {
      setState({ phase: "error", error: reason(err) });
    } finally {
      checking = null;
    }
  })();
  return checking;
}

/** Links this folder to a Cloud site (new or existing). The base starts empty: the first sync decides. */
export async function linkSite(input: { orgId?: string; projectId: string; projectName: string; siteSlug: string; siteName: string; liveUrl?: string; deliveryUrl?: string }): Promise<CloudLinkRecord> {
  const link: CloudLinkRecord = { version: 1, ...input, linkedAt: new Date().toISOString(), base: {} };
  const saved = await linkStore.save(link);
  setState({ link: saved, phase: "ready", summary: null });
  return saved;
}

export async function unlinkSite() {
  await linkStore.remove();
  setState({ link: null, phase: "unlinked", summary: null, error: null });
}
