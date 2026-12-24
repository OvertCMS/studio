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
import { content as contentApi, currentSite, media, mediaSrc, onCoreMutation, portable, sites as sitesApi } from "../api";
import type { CloudProject } from "../cloud";
import { store } from "../store";
import { getLocalSyncEnvVars } from "../siteEnv";
import { markWorkspaceCodeDirty, refreshPreview, setWorkspacePreviewStatus } from "../workspace";
import { call as desktopCall, DesktopError } from "../../desktop/desktop";
import { cloudLink, cloudLinkAvailable, isOfflineError, type CloudCapabilities, type ContentImportResult } from "./cloudLink";
import {
  buildPortablePatch,
  draftEntries,
  nextContentBase,
  importedKeys,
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
  /** Env var key names (never values) last synced by this link so local deletions also delete on Cloud. */
  syncedEnvKeys?: string[];
}

export interface SyncCheck {
  /** The site here that was compared: a sync never touches another one opened since. */
  site: string;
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
  /** Set when either local or Cloud content export failed; prevents overwriting edits against an empty export. */
  contentExportError?: string;
}

export interface SyncResult {
  pushed: string[];
  pulled: string[];
  failed: { path: string; reason: string }[];
  content?: ContentImportResult;
  contentPushed?: number;
  contentPulled?: number;
  draftsPublished?: number;
  contentPullError?: string;
  contentPullWarnings?: string[];
  mediaUploaded?: number;
  mediaPulled?: number;
  mediaFailed?: number;
  /** Media of the live content that could not be brought here. */
  mediaPullFailed?: number;
  /** Stopped by the person before it was done. */
  cancelled?: boolean;
  liveUrl?: string;
  publishError?: string;
  builtLocally?: boolean;
}

export type SyncProgress = { step: "code" | "content" | "publish"; done: number; total: number; label: string };

// This computer -----------------------------------------------------------------------------------

/** Names the site a request is for: the app refuses it once another site is open. */
const forSite = (site: string): Record<string, string> => (site ? { "X-OvertCMS-Site": site } : {});

async function local<T>(site: string, path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`/workspace-api/v1/sync${path}`, { credentials: "same-origin", ...init, headers: { Accept: "application/json", ...forSite(site), ...init.headers } });
  const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } } & T;
  if (!res.ok) throw new DesktopError(body.error?.message ?? `The app could not do that (${res.status}).`);
  return body;
}

const toManifest = (files: FileInfo[]): Manifest => Object.fromEntries(files.map((f) => [f.path, f]));

/** This computer's copy of `site`. */
const hereFor = (site: string) => ({
  manifest: () => local<{ files: FileInfo[] }>(site, "/manifest").then((r) => toManifest(r.files)),
  async raw(path: string): Promise<Blob> {
    const res = await fetch(`/workspace-api/v1/sync/raw?path=${encodeURIComponent(path)}`, { credentials: "same-origin", headers: forSite(site) });
    if (!res.ok) throw new DesktopError(`Could not read ${path}.`);
    return res.blob();
  },
  remote: (zip: Blob) => local<{ snapshot: string; files: FileInfo[] }>(site, "/remote", { method: "POST", body: zip, headers: { "Content-Type": "application/zip" } }),
  pull: (snapshot: string, paths: string[], remove: string[], expected: Record<string, string | null>) =>
    local<{ written: string[]; removed: string[]; skipped: { path: string; reason: string }[] }>(site, "/pull", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ snapshot, paths, remove, expected, message: "studio: sync from OvertCMS Cloud" }),
    }),
  async build(opts: { deliveryUrl?: string; siteSlug?: string; siteUrl?: string } = {}): Promise<{ ok: boolean; error?: string; output?: string }> {
    const res = await fetch("/workspace-api/v1/build", {
      method: "POST",
      credentials: "same-origin",
      headers: { Accept: "application/json", "Content-Type": "application/json", ...forSite(site) },
      body: JSON.stringify({
        mode: "publish",
        ...(opts.deliveryUrl ? { deliveryUrl: opts.deliveryUrl } : {}),
        ...(opts.siteSlug ? { siteSlug: opts.siteSlug } : {}),
        ...(opts.siteUrl ? { siteUrl: opts.siteUrl } : {}),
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
      headers: { Accept: "application/zip, application/json", ...forSite(site) },
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
      throw new DesktopError(body.error?.message ?? `Could not package the built site (${res.status}).`);
    }
    return res.blob();
  },
  async backupContent(ndjson: string): Promise<void> {
    const res = await fetch("/workspace-api/v1/sync/backup-content", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/x-ndjson", ...forSite(site) },
      body: ndjson,
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
      throw new DesktopError(body.error?.message ?? `Could not save local content backup before pulling (${res.status}).`);
    }
  },
});

export const linkStore = {
  get: () => desktopCall<{ link: CloudLinkRecord | null }>("/cloud-link").then((r) => r.link),
  /** `site`: the site here the link belongs to. */
  save: (link: CloudLinkRecord, site: string) => desktopCall<{ link: CloudLinkRecord }>("/cloud-link", { method: "PUT", headers: forSite(site), body: JSON.stringify(link) }).then((r) => r.link),
  remove: (site: string) => desktopCall<{ link: null }>("/cloud-link", { method: "DELETE", headers: forSite(site) }),
};

let pendingProjectId: string | null = null;

/**
 * Provisions a brand-new Cloud project for a user who has none yet and waits until its managed
 * Core is running, so first-time publishers go live in one click without leaving Studio.
 */
export async function ensureCloudProject(input: { name: string; slug?: string; existingProjectId?: string; onStatus?: (label: string) => void }): Promise<CloudProject> {
  let targetId = input.existingProjectId || pendingProjectId;
  if (!targetId) {
    // Reuse any already-provisioning project before creating a new one so retries never double-create.
    const existing = await cloudLink.projects().catch(() => [] as CloudProject[]);
    const inProgress = existing.find((p) => p.status === "provisioning" || p.status === "starting" || p.status === "running");
    if (inProgress) {
      if (inProgress.status === "running") return inProgress;
      targetId = inProgress.id;
    } else {
      input.onStatus?.("Creating your hosting workspace…");
      const created = await cloudLink.createProject({ name: input.name, slug: input.slug });
      targetId = created.project.id;
      if (created.project.status === "running") return created.project;
    }
  }
  pendingProjectId = targetId;

  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    input.onStatus?.("Starting your OvertCMS Cloud engine…");
    await new Promise((r) => setTimeout(r, 2000));
    const list = await cloudLink.projects().catch(() => [] as CloudProject[]);
    const found = list.find((p) => p.id === targetId);
    if (found?.status === "running") {
      pendingProjectId = null;
      return found;
    }
    if (found && (found.status === "failed" || found.status === "error" || found.status === "deleted")) {
      pendingProjectId = null;
      throw new DesktopError("Your Cloud workspace failed to start. Try again in a moment.");
    }
  }
  throw new DesktopError("Your Cloud workspace is still starting up. Click Publish again in a few seconds.");
}

// The sync ------------------------------------------------------------------------------------------

let activeSyncs = 0;
/** True while a Cloud sync/publish is actively mutating files or content. */
export const isSyncRunning = () => activeSyncs > 0;

/** Compares this folder and local Core with the linked Cloud site (files + 3-way content). */
export async function checkSync(link: CloudLinkRecord, prefer?: Side): Promise<SyncCheck> {
  const site = currentSite();
  const here = hereFor(site);
  const [mine, zip, caps, localExportRes, cloudExportRes] = await Promise.all([
    here.manifest(),
    cloudLink.exportZip(link.projectId, link.siteSlug),
    cloudLink.capabilities(),
    portable
      .export()
      .then((r) => r.blob.text())
      .then((text) => ({ ok: true as const, text }))
      .catch((err) => ({ ok: false as const, error: reason(err) })),
    cloudLink
      .exportContent(link.projectId, link.siteSlug)
      .then((text) => ({ ok: true as const, text }))
      .catch((err) => ({ ok: false as const, error: reason(err) })),
  ]);
  const remote = await here.remote(zip);
  const cloud = toManifest(remote.files);
  const codePrefer = prefer ?? (!link.lastPublishAt && !link.lastSyncAt ? "here" : undefined);
  const contentPrefer = prefer ?? (!link.lastPublishAt && !link.contentSyncedAt ? "here" : undefined);
  const plan = planSync(mine, cloud, link.base, { prefer: codePrefer, binaryUpload: caps.workspaceRawUpload });
  if (!localExportRes.ok || !cloudExportRes.ok) {
    const which = !localExportRes.ok && !cloudExportRes.ok ? "this Mac and Cloud" : !localExportRes.ok ? "this Mac" : "Cloud";
    const empty = parsePortableNDJSON("");
    const emptyPlan: ContentSyncPlan = {
      firstSync: false,
      push: [],
      pull: [],
      conflicts: [],
      unchanged: 0,
    };
    return {
      site,
      link,
      here: mine,
      cloud,
      snapshot: remote.snapshot,
      plan,
      caps,
      localContent: empty,
      cloudContent: empty,
      localContentRaw: "",
      contentPlan: emptyPlan,
      contentExportError: `Could not read content from ${which}; only code files were compared so no edits are overwritten.`,
    };
  }
  const localContent = parsePortableNDJSON(localExportRes.text);
  const cloudContent = parsePortableNDJSON(cloudExportRes.text);
  const contentPlan = planContentSync(localContent, cloudContent, link.contentBase, { prefer: contentPrefer });
  return { site, link, here: mine, cloud, snapshot: remote.snapshot, plan, caps, localContent, cloudContent, localContentRaw: localExportRes.text, contentPlan };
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
    publishDrafts?: boolean | string[];
    signal?: AbortSignal;
    onProgress?: (p: SyncProgress) => void;
  },
): Promise<SyncResult> {
  activeSyncs++;
  try {
    return await runSyncInner(check, opts);
  } finally {
    activeSyncs = Math.max(0, activeSyncs - 1);
  }
}

async function runSyncInner(
  check: SyncCheck,
  opts: {
    choices?: Record<string, Side>;
    contentChoices?: Record<string, Side>;
    content?: boolean;
    publish?: boolean;
    publishDrafts?: boolean | string[];
    signal?: AbortSignal;
    onProgress?: (p: SyncProgress) => void;
  },
): Promise<SyncResult> {
  const { link } = check;
  const here = hereFor(check.site);
  const syncContent = !check.contentExportError && (opts.content ?? Boolean(opts.publish));
  const plan = resolve(check.plan, opts.choices ?? {}, check.here, check.cloud, { binaryUpload: check.caps.workspaceRawUpload });
  let localContent = check.localContent;
  let localContentRaw = check.localContentRaw;
  let contentPlan = resolveContent(check.contentPlan, opts.contentChoices ?? {}, localContent, check.cloudContent);
  const result: SyncResult = { pushed: [], pulled: [], failed: [] };
  if (check.contentExportError && (opts.content ?? Boolean(opts.publish))) {
    result.contentPullError = check.contentExportError;
  }
  const total = plan.push.length + plan.pull.length;
  let done = 0;
  const tick = (label: string) => opts.onProgress?.({ step: "code", done: ++done, total, label });

  // Here → Cloud.
  await pool(plan.push, 3, async (item) => {
    if (opts.signal?.aborted) {
      result.failed.push({ path: item.path, reason: "Cancelled." });
      return;
    }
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
  if (plan.pull.length && !opts.signal?.aborted) {
    const take = plan.pull.filter((i) => i.change !== "removed").map((i) => i.path);
    const remove = plan.pull.filter((i) => i.change === "removed").map((i) => i.path);
    try {
      const expected = Object.fromEntries([...take, ...remove].map((p) => [p, check.here[p]?.sha256 ?? null]));
      const res = await here.pull(check.snapshot, take, remove, expected);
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

  /** Keeps what was agreed on, however far the sync came. */
  const finish = async () => {
    if (opts.signal?.aborted && !result.liveUrl) result.cancelled = true;
    await linkStore.save(saved, check.site).catch(() => undefined);
    if (currentSite() === check.site) {
      setState({ link: saved });
      void refreshSyncStatus();
    }
    return result;
  };

  // 3-way Content + Media-first sync:
  //   1. Push changed local records to Cloud (uploading missing media binaries FIRST so Core SHA-256 remaps IDs & R2 URLs).
  //   2. Pull changed Cloud records to local Core (saving a local NDJSON backup + downloading Cloud media FIRST).
  if (syncContent && !opts.signal?.aborted) {
    const pushedContentKeys: string[] = [];
    const pulledContentKeys: string[] = [];

    // 0. Optionally publish selected local drafts before syncing so they appear on the public Delivery API.
    if (opts.publishDrafts === true || (Array.isArray(opts.publishDrafts) && opts.publishDrafts.length > 0)) {
      const selected = Array.isArray(opts.publishDrafts) ? new Set(opts.publishDrafts) : null;
      const drafts = draftEntries(localContent).filter((d) => !selected || selected.has(d.id));
      if (drafts.length > 0) {
        opts.onProgress?.({
          step: "content",
          done: 0,
          total: drafts.length,
          label: `Publishing ${drafts.length === 1 ? "1 draft entry" : `${drafts.length} draft entries`}…`,
        });
        try {
          let publishedNow = 0;
          for (const d of drafts) {
            if (opts.signal?.aborted) break;
            const current = await contentApi.get(d.postType, d.id, d.locale);
            if (current.status === "draft" || current.status === "published") {
              await contentApi.publish(d.postType, d.id, current.version, { commitMessage: "Publish entry with site" }, d.locale);
              publishedNow++;
            }
          }
          if (publishedNow > 0 && !opts.signal?.aborted) {
            result.draftsPublished = publishedNow;
            localContentRaw = await (await portable.export()).blob.text();
            localContent = parsePortableNDJSON(localContentRaw);
            const contentPrefer = !link.lastPublishAt && !link.contentSyncedAt ? "here" : undefined;
            contentPlan = resolveContent(
              planContentSync(localContent, check.cloudContent, link.contentBase, { prefer: contentPrefer }),
              opts.contentChoices ?? {},
              localContent,
              check.cloudContent,
            );
            if (store.slug === check.site) await store.refreshInPlace().catch(() => undefined);
          }
        } catch (err) {
          result.content = { dryRun: true, siteSlug: link.siteSlug, components: 0, postTypes: 0, media: 0, entries: 0, redirects: 0, forms: 0, errors: [`Could not publish local drafts: ${reason(err)}`] };
        }
      }
    }

    // 1. Push Local -> Cloud.
    if (contentPlan.push.length > 0 && !result.content?.errors?.length && !opts.signal?.aborted) {
      opts.onProgress?.({ step: "content", done: 0, total: 2, label: "Syncing content and media to live…" });
      try {
        const pushKeys = contentPlan.push.map((i) => i.key);
        const patch = buildPortablePatch(localContent, pushKeys);

        // Upload missing local media binaries BEFORE NDJSON import so Core deduplicates by SHA-256 and remaps URLs.
        if (check.caps.mediaSync) {
          {
            const [localAssets, cloudAssets] = await Promise.all([
              media.list(),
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
                  const sha = shaOf(a as { id: string; sha256?: string }, localContent);
                  return neededIds.has(a.id) || !sha || !cloudBySha.has(sha);
                });
            const missing = candidates.filter((a) => {
              if (!a.filename) return false;
              const sha = shaOf(a as { id: string; sha256?: string }, localContent);
              if (sha && cloudBySha.has(sha)) return false;
              return !cloudByNameSize.has(`${a.filename}|${a.byteSize ?? 0}`);
            });
            if (missing.length) {
              let uploaded = 0;
              const failedMediaReasons: string[] = [];
              let idx = 0;
              const localSite = currentSite();
              await pool(missing, 3, async (asset) => {
                opts.onProgress?.({ step: "content", done: idx, total: missing.length, label: `Uploading media (${asset.filename})` });
                try {
                  if (opts.signal?.aborted) return;
                  const headers: Record<string, string> = localSite ? { "X-OvertCMS-Site": localSite } : {};
                  const res = await fetch(mediaSrc(asset.id), { credentials: "same-origin", headers });
                  if (!res.ok) throw new Error(`HTTP ${res.status}`);
                  const bytes = await res.blob();
                  await cloudLink.uploadMedia(link.projectId, link.siteSlug, bytes, asset.filename);
                  uploaded++;
                } catch (err) {
                  failedMediaReasons.push(`${asset.filename}: ${reason(err)}`);
                } finally {
                  idx++;
                }
              });
              result.mediaUploaded = uploaded;
              if (failedMediaReasons.length) {
                result.mediaFailed = failedMediaReasons.length;
                throw new Error(
                  `${failedMediaReasons.length === 1 ? "1 media file" : `${failedMediaReasons.length} media files`} could not be uploaded (${failedMediaReasons.slice(0, 2).join("; ")}), so the content that uses them was not sent.`,
                );
              }
            }
          }
        }
        // Content that points at images Cloud does not have would show them broken: it waits for them.
        if (result.mediaFailed) throw new Error(`${result.mediaFailed === 1 ? "1 media file" : `${result.mediaFailed} media files`} could not be uploaded, so the content that uses them was not sent.`);
        if (opts.signal?.aborted) throw new Error("Cancelled.");

        const patchBlob = new Blob([patch.ndjson], { type: "application/x-ndjson" });
        const dry = await cloudLink.importContent(link.projectId, link.siteSlug, patchBlob, true);
        if (dry.errors?.length) {
          result.content = dry;
        } else {
          opts.onProgress?.({ step: "content", done: 1, total: 2, label: "Applying content updates to live…" });
          result.content = await cloudLink.importContent(link.projectId, link.siteSlug, patchBlob, false);
          if (!result.content.errors?.length) {
            const taken = importedKeys(pushKeys, result.content.forms);
            pushedContentKeys.push(...taken);
            result.contentPushed = taken.length;
            saved.contentSyncedAt = new Date().toISOString();
          }
        }
      } catch (err) {
        result.content = { dryRun: true, siteSlug: link.siteSlug, components: 0, postTypes: 0, media: 0, entries: 0, redirects: 0, forms: 0, errors: [reason(err)] };
      }
    }

    // 2. Pull Cloud -> Local (never silently overwrites; backs up local NDJSON first).
    if (contentPlan.pull.length > 0 && !opts.signal?.aborted) {
      opts.onProgress?.({ step: "content", done: 0, total: 2, label: "Bringing live content updates here…" });
      try {
        if (localContentRaw.trim()) {
          await here.backupContent(localContentRaw);
        }
        const pullKeys = contentPlan.pull.map((i) => i.key);
        const patch = buildPortablePatch(check.cloudContent, pullKeys);

        // Download any Cloud media referenced by pulled entries BEFORE importing NDJSON into local Core.
        const missingLocalMedia = patch.mediaNeeded.filter((m) => !(m.sha256 && localContent.mediaBySha256[m.sha256]) && !localContent.mediaById[m.id]);
        if (missingLocalMedia.length > 0) {
          let pulledMedia = 0;
          await pool(missingLocalMedia, 3, async (asset) => {
            try {
              const bytes = await cloudLink.downloadMedia(link.projectId, link.siteSlug, asset);
              const file = new File([bytes], asset.filename || `${asset.id}.bin`, { type: asset.mimeType || bytes.type || "application/octet-stream" });
              await media.upload(file);
              pulledMedia++;
            } catch {
              // The entries still come; the person is told which files did not.
              result.mediaPullFailed = (result.mediaPullFailed ?? 0) + 1;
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
            const taken = importedKeys(pullKeys, liveRes.summary?.forms);
            pulledContentKeys.push(...taken);
            result.contentPulled = taken.length;
            result.contentPullWarnings = liveRes.summary?.warnings ?? [];
            saved.contentSyncedAt = new Date().toISOString();
            if (store.slug === check.site) await store.refreshInPlace().catch(() => undefined);
          }
        }
      } catch (err) {
        result.contentPullError = reason(err);
      }
    }

    saved.contentBase = nextContentBase(link.contentBase, localContent, check.cloudContent, pushedContentKeys, pulledContentKeys);
  }

  // Live on Cloud: sync encrypted user env vars first (including deleting keys removed locally)
  // so Cloud auto-rebuilds match local builds, then build locally and upload the static bundle.
  if (opts.publish && !opts.signal?.aborted) result.publishError = notReadyToPublish(result);
  if (opts.publish && !opts.signal?.aborted && !result.publishError) {
    if (check.caps.siteEnvVars) {
      try {
        const localVars = await getLocalSyncEnvVars();
        const localKeys = new Set(localVars.map((v) => v.key));
        const prevSynced = new Set(link.syncedEnvKeys ?? []);
        const removedKeys = [...prevSynced].filter((k) => !localKeys.has(k));
        // Delete removed keys FIRST so renaming a variable at the 50-variable limit succeeds (N12).
        const remainingFailedDeletes: string[] = [];
        for (const removed of removedKeys) {
          try {
            await cloudLink.deleteSiteEnvVar(link.projectId, link.siteSlug, removed);
            prevSynced.delete(removed);
          } catch (delErr) {
            remainingFailedDeletes.push(removed);
            saved.syncedEnvKeys = [...new Set([...prevSynced, ...localKeys])].sort();
            throw delErr;
          }
        }
        if (localVars.length > 0) {
          await cloudLink.syncSiteEnvVars(link.projectId, link.siteSlug, localVars);
        }
        saved.syncedEnvKeys = [...new Set([...localKeys, ...remainingFailedDeletes])].sort();
      } catch (err) {
        result.publishError = `Could not sync site environment variables: ${reason(err)}`;
      }
    }
    if (opts.signal?.aborted) {
      // Cancelled while the variables went: nothing goes live.
    } else if (result.publishError) {
      // Skip publishing if env sync failed so live site doesn't publish with missing keys.
    } else if (check.caps.staticPublish) {
      opts.onProgress?.({ step: "publish", done: 0, total: 2, label: "Building the site on this computer…" });
      try {
        let deliveryUrl = saved.deliveryUrl;
        let siteUrl = saved.liveUrl;
        if (!siteUrl || (!deliveryUrl && (opts.content || saved.contentSyncedAt))) {
          const sites = await cloudLink.sites().catch(() => []);
          const matched = sites.find((s) => s.projectId === link.projectId && s.siteSlug === link.siteSlug);
          siteUrl ||= matched?.liveSiteUrl;
          if (!deliveryUrl && matched?.deliveryUrl) {
            deliveryUrl = matched.deliveryUrl;
            saved.deliveryUrl = deliveryUrl;
          }
        }
        const useCloudDelivery = Boolean(deliveryUrl && (syncContent || saved.contentSyncedAt));
        const built = await here.build({
          deliveryUrl: useCloudDelivery ? deliveryUrl : undefined,
          siteSlug: useCloudDelivery ? link.siteSlug : undefined,
          siteUrl,
        });
        if (opts.signal?.aborted) {
          // Cancelled during the build: it is never uploaded.
        } else if (!built.ok) {
          result.publishError = built.error || built.output || "Local site build failed.";
        } else {
          opts.onProgress?.({ step: "publish", done: 1, total: 2, label: "Publishing your site…" });
          const zip = await here.packDist();
          if (opts.signal?.aborted) return await finish();
          const res = await cloudLink.publishStatic(link.projectId, link.siteSlug, zip);
          if (res.ok) {
            result.builtLocally = true;
            result.liveUrl = res.liveUrl?.replace(/\/+$/, "") || link.liveUrl;
            saved.liveUrl = result.liveUrl;
            saved.lastPublishAt = new Date().toISOString();
            setWorkspacePreviewStatus(check.site, { liveUrl: result.liveUrl, published: true, hasUnpublishedCode: false });
            // Auto-populate local site's baseUrl on first publish so Search & AI (sitemap/robots/llms.txt)
            // immediately uses the real live address.
            if (result.liveUrl && currentSite() === check.site && store.site && !store.site.baseUrl) {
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

  return finish();
}

/** Why what was just sent must not go live yet; undefined when everything went through. */
export function notReadyToPublish(r: SyncResult): string | undefined {
  const kept = "Your live site was left as it was. Fix this and publish again.";
  if (r.failed.length) return `${r.failed.length === 1 ? `${r.failed[0]!.path} did not go through` : `${r.failed.length} files did not go through`}. ${kept}`;
  if (r.content?.errors?.length) return `The content did not go through. ${kept}`;
  if (r.contentPullError) return `The content could not be synced. ${kept}`;
  return undefined;
}

// The status the shell shows -------------------------------------------------------------------------

export interface SyncStatus {
  /** "unavailable": not a site on this computer. */
  phase: "unavailable" | "loading" | "unlinked" | "signed-out" | "checking" | "ready" | "offline" | "error";
  link: CloudLinkRecord | null;
  summary: ReturnType<typeof summarize> | null;
  error: string | null;
  checkedAt: number | null;
}

const OFFLINE_POLL_MS = 10_000;

let state: SyncStatus = { phase: "loading", link: null, summary: null, error: null, checkedAt: null };
const listeners = new Set<() => void>();
let offlinePollTimer: ReturnType<typeof setInterval> | null = null;
let netListenersBound = false;

function stopOfflinePoll() {
  if (offlinePollTimer) {
    clearInterval(offlinePollTimer);
    offlinePollTimer = null;
  }
}

function startOfflinePoll() {
  if (offlinePollTimer || !cloudLinkAvailable()) return;
  offlinePollTimer = setInterval(() => {
    if (state.phase !== "offline") {
      stopOfflinePoll();
      return;
    }
    if (typeof document !== "undefined" && document.hidden) return;
    if (isSyncRunning()) return;
    void refreshSyncStatus({ silent: true });
  }, OFFLINE_POLL_MS);
}

function ensureNetListeners() {
  if (netListenersBound || typeof window === "undefined" || !cloudLinkAvailable()) return;
  netListenersBound = true;
  window.addEventListener("offline", () => {
    if (!cloudLinkAvailable() || state.phase === "unavailable") return;
    setState({ phase: "offline", error: null });
  });
  window.addEventListener("online", () => {
    if (!cloudLinkAvailable() || isSyncRunning()) return;
    void refreshSyncStatus({ silent: state.phase === "offline" });
  });
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && state.phase === "offline" && !isSyncRunning()) {
        void refreshSyncStatus({ silent: true });
      }
    });
  }
}

function setState(patch: Partial<SyncStatus>) {
  state = { ...state, ...patch };
  if (state.phase === "offline") startOfflinePoll();
  else stopOfflinePoll();
  for (const fn of listeners) fn();
}

/** Marks Cloud connectivity as offline and starts automatic reconnection polling. */
export function markSyncOffline() {
  if (!cloudLinkAvailable()) return;
  ensureNetListeners();
  setState({ phase: "offline", error: null });
}

/** The saved link, read once (from this computer, no Cloud call): what Settings shows before any check. */
let linkRead = false;
function readLinkOnce() {
  if (linkRead || !cloudLinkAvailable()) return;
  linkRead = true;
  void linkStore
    .get()
    .then((link) => {
      if (state.link || checkingByKey.size > 0) return;
      setState(link ? { link } : { link: null, phase: "unlinked" });
    })
    .catch(() => undefined);
}

export function getSyncStatus(): SyncStatus {
  return state;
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

const checkingByKey = new Map<string, Promise<void>>();
let syncCheckEpoch = 0;

/** Looks again: the link, the Cloud session, and what would move. Keyed per site so switching sites drops stale checks. */
export function refreshSyncStatus(opts: { silent?: boolean } = {}): Promise<void> {
  if (!cloudLinkAvailable()) {
    setState({ phase: "unavailable" });
    return Promise.resolve();
  }
  ensureNetListeners();
  const siteKey = store.slug || "default";
  const existing = checkingByKey.get(siteKey);
  if (existing) return existing;
  const epoch = ++syncCheckEpoch;
  let run!: Promise<void>;
  run = (async () => {
    try {
      const link = await linkStore.get();
      if (epoch !== syncCheckEpoch) return;
      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        setState({ link, phase: "offline", error: null });
        return;
      }
      if (!link) {
        // When polling back from offline on an unlinked site, verify Cloud reachability before clearing Offline.
        if (state.phase === "offline") {
          await cloudLink.session();
          if (epoch !== syncCheckEpoch) return;
        }
        return setState({ phase: "unlinked", link: null, summary: null, error: null });
      }
      if (!opts.silent) setState({ link, phase: "checking" });
      if (!(await cloudLink.session())) {
        if (epoch === syncCheckEpoch) setState({ link, phase: "signed-out", summary: null, error: null });
        return;
      }
      const check = await checkSync(link);
      if (epoch !== syncCheckEpoch) return;
      const codeSum = summarize(check.plan);
      const contentSum = summarizeContent(check.contentPlan);
      const pushContentKeys = new Set(check.contentPlan.push.map((i) => i.key));
      const unpublishedDrafts = draftEntries(check.localContent).filter((d) => !pushContentKeys.has(d.key)).length;
      let envChanges = 0;
      if (check.caps.siteEnvVars) {
        const localEnv = await getLocalSyncEnvVars().catch(() => []);
        const localKeys = new Set(localEnv.map((v) => v.key));
        const syncedKeys = new Set(link.syncedEnvKeys ?? []);
        for (const k of localKeys) if (!syncedKeys.has(k)) envChanges++;
        for (const k of syncedKeys) if (!localKeys.has(k)) envChanges++;
      }
      const toCloud = codeSum.toCloud + contentSum.toCloud + unpublishedDrafts + envChanges;
      const toHere = codeSum.toHere + contentSum.toHere;
      const conflicts = codeSum.conflicts + contentSum.conflicts;
      const combinedState = conflicts || (toCloud && toHere) ? "diverged" : toCloud ? "ahead" : toHere ? "behind" : "in-sync";
      setState({ link, phase: "ready", summary: { toCloud, toHere, conflicts, state: combinedState }, error: check.contentExportError ?? null, checkedAt: Date.now() });
    } catch (err) {
      if (epoch !== syncCheckEpoch) return;
      if (isOfflineError(err)) setState({ phase: "offline", error: null });
      else setState({ phase: "error", error: reason(err) });
    } finally {
      if (checkingByKey.get(siteKey) === run) checkingByKey.delete(siteKey);
    }
  })();
  checkingByKey.set(siteKey, run);
  return run;
}

/** Links this folder to a Cloud site (new or existing). The base starts empty: the first sync decides. */
export async function linkSite(site: string, input: { orgId?: string; projectId: string; projectName: string; siteSlug: string; siteName: string; liveUrl?: string; deliveryUrl?: string }): Promise<CloudLinkRecord> {
  const link: CloudLinkRecord = { version: 1, ...input, linkedAt: new Date().toISOString(), base: {} };
  const saved = await linkStore.save(link, site);
  setState({ link: saved, phase: "ready", summary: null });
  return saved;
}

let syncRefreshTimer: ReturnType<typeof setTimeout> | null = null;

/** Debounced Cloud sync status re-check after local settings, content, env var, or code edits. */
export function scheduleSyncRefresh(delayMs = 400): void {
  if (!cloudLinkAvailable() || isSyncRunning()) return;
  if (syncRefreshTimer) clearTimeout(syncRefreshTimer);
  syncRefreshTimer = setTimeout(() => {
    syncRefreshTimer = null;
    if (!isSyncRunning()) void refreshSyncStatus();
  }, delayMs);
}

onCoreMutation(() => {
  scheduleSyncRefresh();
});

export async function unlinkSite() {
  await linkStore.remove(currentSite());
  setState({ link: null, phase: "unlinked", summary: null, error: null });
}
