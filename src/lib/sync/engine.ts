/**
 * Syncing a site on this computer with OvertCMS Cloud, and putting it live there.
 *
 * A site built here (a Core on this computer, the site's code in a folder) is linked once to a
 * Cloud project and site. From then on a sync:
 * 1. compares: this folder's files (`/workspace-api/v1/sync/manifest`), Cloud's (its export,
 *    unpacked by the app) and the base the link keeps (`plan.ts`);
 * 2. looks again just before it writes: what changed since the comparison, on either side, stops the
 *    sync and is the person's to see first;
 * 3. sends what changed here (text files through Cloud's workspace API, binary ones once Cloud
 *    takes them), brings what changed on Cloud here as one Undo step, and asks about the files
 *    both sides changed;
 * 4. optionally sends the site's content: this Core's export, checked by a dry run on Cloud's Core
 *    first, then imported;
 * 5. optionally publishes on Cloud, which builds the site there and puts it live.
 * The base is saved after every sync, so the next one only moves what changed since.
 */
import { useSyncExternalStore } from "react";
import { configureApiTransport, content as contentApi, currentSite, media, mediaSrc, onCoreMutation, portable, siteApi, sites as sitesApi } from "../api";
import { CloudApiError, type CloudProject, type CloudStudioSite, type CloudUser } from "../cloud";
import { DIRECT_UPLOAD_LIMIT, store } from "../store";
import { getLocalSyncEnvVars, type SyncEnvVar } from "../siteEnv";
import { markWorkspaceCodeDirty, onWorkspaceRevert, refreshPreview, setWorkspacePreviewStatus, workspacePreviewState } from "../workspace";
import { call as desktopCall, desktop, DesktopError } from "../../desktop/desktop";
import { cloudLink, cloudLinkAvailable, cloudLinkUser, isOfflineError, type CloudCapabilities, type CloudMedia, type ContentImportResult } from "./cloudLink";
import {
  buildPortablePatch,
  canDeleteLive,
  draftEntries,
  idForSite,
  invertIds,
  isTakenDown,
  matchEntryIds,
  nextContentBase,
  importedKeys,
  parsePortableNDJSON,
  planContentSync,
  repairableMedia,
  replacedMedia,
  resolveContent,
  summarizeContent,
  translateIds,
  withoutTakedowns,
  type ContentBase,
  type ContentSnapshot,
  type PortableMediaRecord,
  type ContentSyncPlan,
  type EntryIds,
} from "./contentPlan";
import { repairMedia, type MediaSide } from "./mediaRepair";
import { nextBase, planSync, resolve, summarize, type Base, type FileInfo, type Manifest, type Side, type SyncPlan } from "./plan";

export interface CloudLinkRecord {
  version: 1;
  orgId?: string;
  projectId: string;
  projectName: string;
  siteSlug: string;
  siteName: string;
  /** Cloud account that published or linked this site, so signing into another account explains the mismatch. */
  accountEmail?: string;
  accountUserId?: string;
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
  /**
   * Env var key -> digest of the value last synced, to see an edit. Made by the app with a key only
   * the keychain holds, so a value cannot be guessed from this file. Absent in older links.
   */
  envDigests?: Record<string, string>;
  /**
   * How the two came together. "new": the Cloud site was made for this one, so until its first
   * publish what is here wins. "existing" and "cloud" (imported from Cloud): the live site has work of
   * its own, so nothing wins by itself. Absent in older links: treated like "existing".
   */
  origin?: "new" | "existing" | "cloud";
  /** Entry id here -> entry id on Cloud, where they differ (see `matchEntryIds`). */
  entryIds?: EntryIds;
  /**
   * The media that came with an import or a pull was looked at: a file that could not be fetched is
   * marked in Core since. Absent in older links, whose files are looked at once.
   */
  mediaChecked?: boolean;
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
  /** The export as this computer's Core gave it. The snapshots and the plan name entries by their Cloud ids. */
  localContentRaw: string;
  entryIds?: EntryIds;
  contentPlan: ContentSyncPlan;
  /** Media (file names) an earlier sync could not fetch from Cloud: a sync tries them again. */
  mediaMissing?: string[];
  /** Media (file names) of the live site whose file did not get there in an earlier sync: a sync sends them again. */
  mediaLost?: string[];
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
  /** Changed on both sides (names), so nothing was published: the person has to choose. */
  conflicts?: string[];
  /** Redirects deleted on the live site, as the person confirmed. */
  redirectsDeleted?: number;
  /** The environment variables on Cloud are not the ones here; the rest went on. */
  envWarning?: string;
  /** Stopped by the person before it was done. */
  cancelled?: boolean;
  /** Stopped, or cut off, when Cloud already had the build: it may be live. */
  maybeLive?: boolean;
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

/** The sites on this computer that are online, by slug, each with its live address when it is known. */
export type PublishedSites = Record<string, string | null>;

let publishedAsked = 0;
let publishedTaken = 0;
/** Asks the app; every answer says which sites are online. One that a later answer overtook is dropped. */
async function askPublished<T>(path: string, init?: RequestInit): Promise<T> {
  const nth = ++publishedAsked;
  const res = await desktopCall<T & { published?: PublishedSites }>(path, init);
  if (res.published && nth > publishedTaken) {
    publishedTaken = nth;
    const same = (a: PublishedSites, b: PublishedSites) => Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([slug, url]) => slug in b && b[slug] === url);
    if (!same(res.published, state.published)) setState({ published: res.published });
  }
  return res;
}

/** Looks again which sites on this computer are online (from this computer, no Cloud call). */
export async function refreshPublishedSites(): Promise<void> {
  if (cloudLinkAvailable()) await askPublished("/published-sites").catch(() => undefined);
}

export const linkStore = {
  get: () => askPublished<{ link: CloudLinkRecord | null }>("/cloud-link").then((r) => r.link),
  /** `site`: the site here the link belongs to. */
  save: (link: CloudLinkRecord, site: string) => askPublished<{ link: CloudLinkRecord }>("/cloud-link", { method: "PUT", headers: forSite(site), body: JSON.stringify(link) }).then((r) => r.link),
  remove: (site: string) => askPublished<{ link: null }>("/cloud-link", { method: "DELETE", headers: forSite(site) }),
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

/** Entries that are new to a side get ids of their own there, so sites made from one another can share a Core. */
const ownIds = (link: CloudLinkRecord, site: string) =>
  link.origin ? { toCloud: link.contentSyncedAt ? undefined : `${link.projectId}/${link.siteSlug}`, toHere: `here/${site}` } : undefined;

/** Ensures editor changes are flushed to Core and no unsaved errors or deferred deletions block sync. */
export async function ensureStoreFlushedForSync(site = currentSite()): Promise<void> {
  if (store.slug && store.slug !== site) return;
  const flushed = await store.flush().catch(() => false);
  if (!flushed || store.unsaved.length > 0) {
    throw new DesktopError(store.unsavedReason);
  }
  const removed = [...store.entries.values()].filter((e) => e.removed);
  if (removed.length > 0) {
    const names = removed.slice(0, 3).map((e) => store.label(e)).join(", ");
    const more = removed.length > 3 ? ` and ${removed.length - 3} more` : "";
    throw new DesktopError(
      `${names}${more} ${removed.length === 1 ? "was" : "were"} deleted in the editor and ${removed.length === 1 ? "is" : "are"} waiting to be trashed. Publish or restore ${removed.length === 1 ? "it" : "them"} in Changes before syncing with Cloud.`,
    );
  }
}

/** Compares this folder and local Core with the linked Cloud site (files + 3-way content). */
export async function checkSync(link: CloudLinkRecord): Promise<SyncCheck> {
  const site = currentSite();
  await ensureStoreFlushedForSync(site);
  const [{ mine, cloud, snapshot }, caps, localExportRes, cloudExportRes] = await Promise.all([
    readCode(link, site),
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
  const plan = planSync(mine, cloud, link.base, { prefer: firstSide(link), binaryUpload: caps.workspaceRawUpload });
  if (!localExportRes.ok || !cloudExportRes.ok) {
    const which = !localExportRes.ok && !cloudExportRes.ok ? "this computer and Cloud" : !localExportRes.ok ? "this computer" : "Cloud";
    const empty = parsePortableNDJSON("");
    const emptyPlan: ContentSyncPlan = {
      firstSync: false,
      push: [],
      pull: [],
      conflicts: [],
      deletedHere: [],
      unchanged: 0,
    };
    return {
      site,
      link,
      here: mine,
      cloud,
      snapshot,
      plan,
      caps,
      localContent: empty,
      cloudContent: empty,
      localContentRaw: "",
      contentPlan: emptyPlan,
      contentExportError: `Could not read content from ${which}; only code files were compared so no edits are overwritten.`,
    };
  }
  const cloudContent = parsePortableNDJSON(cloudExportRes.text);
  const known = link.entryIds ?? {};
  const entryIds = matchEntryIds(parsePortableNDJSON(translateIds(localExportRes.text, known)), cloudContent, known, ownIds(link, site));
  const localContent = parsePortableNDJSON(translateIds(localExportRes.text, entryIds));
  const contentPlan = planContentSync(localContent, cloudContent, link.contentBase, { prefer: firstSide(link) });
  const names = (list: PortableMediaRecord[]) => list.map((m) => m.filename || m.id);
  const [toMove, replaced] = [repairableMedia(localContent, cloudContent), replacedMedia(localContent)];
  const mediaMissing = names(Object.values(localContent.mediaById).filter((m) => toMove.includes(m) || (m.missing && !replaced.includes(m) && onCloud(m, cloudContent))));
  const mediaLost = names(repairableMedia(cloudContent, localContent));
  return { site, link, here: mine, cloud, snapshot, plan, caps, localContent, cloudContent, localContentRaw: localExportRes.text, entryIds, contentPlan, mediaMissing, mediaLost };
}

/** The site's files, here and on Cloud, as they are now. */
async function readCode(link: CloudLinkRecord, site: string): Promise<{ mine: Manifest; cloud: Manifest; snapshot: string }> {
  const here = hereFor(site);
  const [mine, zip] = await Promise.all([here.manifest(), cloudLink.exportZip(link.projectId, link.siteSlug)]);
  const remote = await here.remote(zip);
  return { mine, cloud: toManifest(remote.files), snapshot: remote.snapshot };
}

const exportHere = async () => (await portable.export()).blob.text();
/** The live site's content as it is now. */
const readCloud = async (link: CloudLinkRecord) => parsePortableNDJSON(await cloudLink.exportContent(link.projectId, link.siteSlug));

/** Names of the records among `keys` that are no longer what they were. */
const movedSince = (then: ContentSnapshot, now: ContentSnapshot, keys: readonly string[]) =>
  keys.filter((k) => then.hashes[k] !== now.hashes[k]).map((k) => (now.records[k] ?? then.records[k])?.label ?? k);

/** Cloud's record of a file, when Cloud has the file. */
const onCloud = (m: PortableMediaRecord, cloud: ContentSnapshot) => {
  const there = m.sha256 ? cloud.mediaBySha256[m.sha256] : undefined;
  return there?.missing ? undefined : there;
};

/** False when this computer's Core has no file for the media record. */
async function hasFileHere(site: string, id: string): Promise<boolean> {
  const res = await fetch(`/delivery/v1/media/${encodeURIComponent(id)}?${new URLSearchParams({ site }).toString()}`, { credentials: "same-origin", cache: "no-store", headers: { ...forSite(site), Range: "bytes=0-0" } });
  void res.body?.cancel().catch(() => undefined);
  return res.status !== 404;
}

const asFile = (bytes: Blob, m: PortableMediaRecord) => new File([bytes], m.filename || `${m.id}.bin`, { type: m.mimeType || bytes.type || "application/octet-stream" });

const localSide: MediaSide = {
  export: exportHere,
  import: async (ndjson) => {
    const res = await portable.import(ndjson);
    if (!res.valid || res.summary?.errors?.length) throw new DesktopError(res.summary?.errors?.join(" ") || "This computer's Core did not take the media records.");
  },
  upload: (bytes, m) => media.upload(asFile(bytes, m)),
  remove: async (id) => void (await media.remove(id)),
};

/** `made`: gets the records of the files it uploads. */
const cloudSide = (link: CloudLinkRecord, made: CloudMedia[], signal?: AbortSignal): MediaSide => ({
  export: () => cloudLink.exportContent(link.projectId, link.siteSlug),
  import: async (ndjson) => {
    const res = await cloudLink.importContent(link.projectId, link.siteSlug, ndjson, false);
    if (res.errors?.length) throw new DesktopError(res.errors.join(" "));
  },
  upload: async (bytes, m) => {
    const asset = await cloudLink.uploadMedia(link.projectId, link.siteSlug, bytes, m.filename || m.id, signal);
    made.push(asset);
    return asset;
  },
  remove: (id) => cloudLink.deleteMedia(link.projectId, link.siteSlug, id),
});

/** Which side wins where the two differ and have no common past yet: only ever for a site made on Cloud from this one. */
const firstSide = (link: CloudLinkRecord): Side | undefined => (link.origin === "new" && !link.lastPublishAt ? "here" : undefined);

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

export interface SyncOptions {
  choices?: Record<string, Side>;
  contentChoices?: Record<string, Side>;
  content?: boolean;
  publish?: boolean;
  /**
   * Local drafts to publish first (all, or by the ids in `check.localContent`). Only when `publish` is
   * on. An entry that was taken down is not a draft: it goes, or stays, offline, unless it is named by its id.
   */
  publishDrafts?: boolean | string[];
  /** Keys of `contentPlan.deletedHere` the person confirmed to delete on the live site too. */
  deleteLive?: string[];
  signal?: AbortSignal;
  onProgress?: (p: SyncProgress) => void;
}

export async function runSync(check: SyncCheck, opts: SyncOptions): Promise<SyncResult> {
  // Two at once would send and record each other's half-done work.
  if (activeSyncs > 0) throw new DesktopError("A publish is still running. Wait for it to finish, then try again.");
  activeSyncs++;
  try {
    return await runSyncInner(check, opts);
  } finally {
    activeSyncs = Math.max(0, activeSyncs - 1);
  }
}

async function runSyncInner(check: SyncCheck, opts: SyncOptions): Promise<SyncResult> {
  await ensureStoreFlushedForSync(check.site);
  const { link } = check;
  const { signal } = opts;
  const entryIds = check.entryIds ?? link.entryIds ?? {};
  const idsHere = invertIds(entryIds);
  const here = hereFor(check.site);
  const syncContent = !check.contentExportError && (opts.content ?? Boolean(opts.publish));
  const plan = resolve(check.plan, opts.choices ?? {}, check.here, check.cloud, { binaryUpload: check.caps.workspaceRawUpload });
  let localContent = check.localContent;
  let contentPlan = resolveContent(check.contentPlan, opts.contentChoices ?? {}, localContent, check.cloudContent);
  // Only publishing the site takes a page offline: until then it is still the person's to choose.
  if (!opts.publish) contentPlan = withoutTakedowns(contentPlan, localContent, check.cloudContent);
  const result: SyncResult = { pushed: [], pulled: [], failed: [] };
  if (check.contentExportError && (opts.content ?? Boolean(opts.publish))) {
    result.contentPullError = check.contentExportError;
  }
  if (opts.publish) {
    const open = [...plan.conflicts.map((c) => c.path), ...(syncContent ? contentPlan.conflicts.map((c) => c.label) : [])];
    if (open.length) result.conflicts = open;
    result.publishError = open.length ? notReadyToPublish(result) : plan.unpublishable.length ? `${plan.unpublishable.join(", ")}: larger than 10 MB, the most Cloud takes for one file. Your live site was left as it was.` : undefined;
    if (result.publishError) return result;
  }
  const deletions = syncContent ? contentPlan.deletedHere.filter((i) => canDeleteLive(i) && opts.deleteLive?.includes(i.key)) : [];
  // Never without publishing the site, and never a draft whose live version replaces it.
  const drafts = syncContent && opts.publish && opts.publishDrafts ? draftsToPublish(localContent, check.cloudContent, contentPlan, opts.publishDrafts) : [];

  // The comparison may be minutes old (a review left open): what changed since, on either side, is
  // the person's to see first. Nothing is touched then.
  const codePaths = [...plan.push, ...plan.pull].map((i) => i.path);
  const contentKeys = [...new Set([...contentPlan.push, ...contentPlan.pull, ...deletions, ...drafts].map((i) => i.key))];
  let snapshot = check.snapshot;
  // Where the site goes live: without it the build would take this computer's addresses.
  const address: { deliveryUrl?: string; siteUrl?: string } | null = opts.publish && check.caps.staticPublish ? await liveAddress(link) : {};
  if (!address) {
    result.publishError = "Could not get your live site's address from OvertCMS Cloud, so nothing was published. Check your connection and publish again.";
    return result;
  }
  const [code, hereNow, cloudNow] = await Promise.all([
    codePaths.length ? readCode(link, check.site) : null,
    contentKeys.length ? exportHere().then((text) => parsePortableNDJSON(translateIds(text, entryIds))) : null,
    contentKeys.length ? readCloud(link) : null,
  ]);
  const moved = [
    ...(code ? codePaths.filter((p) => code.mine[p]?.sha256 !== check.here[p]?.sha256 || code.cloud[p]?.sha256 !== check.cloud[p]?.sha256) : []),
    ...new Set([...(hereNow ? movedSince(localContent, hereNow, contentKeys) : []), ...(cloudNow ? movedSince(check.cloudContent, cloudNow, contentKeys) : [])]),
  ];
  if (moved.length) {
    result.conflicts = moved;
    if (opts.publish) result.publishError = notReadyToPublish(result);
    return result;
  }
  if (code) snapshot = code.snapshot;
  if (opts.signal?.aborted) return { ...result, cancelled: true };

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
      if (item.change === "removed") await cloudLink.removeFile(link.projectId, link.siteSlug, item.path, signal);
      else if (item.binary) await cloudLink.writeRaw(link.projectId, link.siteSlug, item.path, await here.raw(item.path), signal);
      else await cloudLink.writeFile(link.projectId, link.siteSlug, item.path, await (await here.raw(item.path)).text(), signal);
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
      const res = await here.pull(snapshot, take, remove, expected);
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

  const me = cloudLinkUser();
  const saved: CloudLinkRecord = {
    ...link,
    ...(me && !link.accountEmail ? { accountEmail: me.email } : {}),
    ...(me && !link.accountUserId ? { accountUserId: me.id } : {}),
    base: nextBase(link.base, check.here, check.cloud, result.pushed, result.pulled),
    lastSyncAt: new Date().toISOString(),
  };
  if (address.deliveryUrl) saved.deliveryUrl = address.deliveryUrl;
  if (Object.keys(entryIds).length) saved.entryIds = entryIds;

  /** Keeps what was agreed on, however far the sync came. */
  const finish = async () => {
    if (opts.signal?.aborted && !result.liveUrl) {
      result.cancelled = true;
      if (result.maybeLive) delete result.publishError;
    }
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
    const deletedContentKeys: string[] = [];

    await finishRepairs(check, opts);

    // 0. Optionally publish selected local drafts before syncing so they appear on the public Delivery API.
    if (drafts.length > 0) {
      opts.onProgress?.({
        step: "content",
        done: 0,
        total: drafts.length,
        label: `Publishing ${drafts.length === 1 ? "1 draft entry" : `${drafts.length} draft entries`}…`,
      });
      let publishedNow = 0;
      try {
        for (const d of drafts) {
          if (opts.signal?.aborted) break;
          const id = idsHere[d.id] ?? d.id;
          const current = await contentApi.get(d.postType, id, d.locale);
          if (current.status === "draft" || current.status === "published") {
            await contentApi.publish(d.postType, id, current.version, { commitMessage: "Publish entry with site" }, d.locale);
            publishedNow++;
          }
        }
        if (publishedNow > 0 && !opts.signal?.aborted) {
          localContent = parsePortableNDJSON(translateIds(await exportHere(), entryIds));
          contentPlan = resolveContent(
            planContentSync(localContent, check.cloudContent, link.contentBase, { prefer: firstSide(link) }),
            opts.contentChoices ?? {},
            localContent,
            check.cloudContent,
          );
          // Something else was edited here since the comparison, and on the live site too.
          if (contentPlan.conflicts.length) result.conflicts = contentPlan.conflicts.map((c) => c.label);
        }
      } catch (err) {
        result.content = { dryRun: true, siteSlug: link.siteSlug, components: 0, postTypes: 0, media: 0, entries: 0, redirects: 0, forms: 0, errors: [`Could not publish local drafts: ${reason(err)}`] };
      } finally {
        if (publishedNow > 0) {
          result.draftsPublished = publishedNow;
          if (store.slug === check.site) await store.refreshInPlace().catch(() => undefined);
        }
      }
    }

    // 1. Push Local -> Cloud.
    if (contentPlan.push.length > 0 && !result.conflicts && !result.content?.errors?.length && !opts.signal?.aborted) {
      opts.onProgress?.({ step: "content", done: 0, total: 2, label: "Syncing content and media to live…" });
      try {
        const pushKeys = contentPlan.push.map((i) => i.key);
        let patch = buildPortablePatch(localContent, pushKeys);
        let mediaUrls: Record<string, string> = {};

        // The files this content uses go BEFORE the NDJSON import, so Core deduplicates by SHA-256 and remaps URLs.
        if (check.caps.mediaSync && patch.mediaNeeded.length) {
          const cloudAssets = await cloudLink.listMedia(link.projectId, link.siteSlug, signal).catch(() => [] as CloudMedia[]);
          const cloudBySha = new Map([...Object.values(check.cloudContent.mediaBySha256), ...cloudAssets].map((a) => [a.sha256, a.id]));
          const missing: PortableMediaRecord[] = [];
          // Cloud's record, for a file it lost.
          const lost = new Map<string, Blob>();
          await pool(patch.mediaNeeded, 3, async (asset) => {
            const there = asset.sha256 && cloudBySha.get(asset.sha256);
            if (!there || !(await cloudLink.hasMediaFile(link.projectId, link.siteSlug, there, signal))) missing.push(asset);
          });
          if (missing.length) {
            let uploaded = 0;
            let idx = 0;
            const failedMediaReasons: string[] = [];
            // Large files one at a time: Cloud gives each request only so long.
            await pool(missing, missing.some((m) => m.byteSize > DIRECT_UPLOAD_LIMIT) ? 1 : 3, async (asset) => {
              opts.onProgress?.({ step: "content", done: idx, total: missing.length, label: `Uploading media (${asset.filename})` });
              try {
                if (opts.signal?.aborted) return;
                const bytes = await fileHere(check, asset);
                const there = asset.sha256 && cloudBySha.get(asset.sha256);
                if (there) lost.set(there, bytes);
                else cloudAssets.push(await cloudLink.uploadMedia(link.projectId, link.siteSlug, bytes, asset.filename || asset.id, signal));
                uploaded++;
              } catch (err) {
                failedMediaReasons.push(`${asset.filename || asset.id}: ${reason(err)}`);
              } finally {
                idx++;
              }
            });
            if (lost.size && !opts.signal?.aborted) {
              const failed = await repairMedia(cloudSide(link, cloudAssets, signal), lost);
              uploaded -= failed;
              if (failed) failedMediaReasons.push(`${failed === 1 ? "1 file" : `${failed} files`} the live site lost could not be sent again`);
            }
            result.mediaUploaded = uploaded;
            if (failedMediaReasons.length) {
              result.mediaFailed = failedMediaReasons.length;
              throw new Error(
                `${failedMediaReasons.length === 1 ? "1 media file" : `${failedMediaReasons.length} media files`} could not be uploaded (${failedMediaReasons.slice(0, 2).join("; ")}), so the content that uses them was not sent.`,
              );
            }
          }
        }
        if (opts.signal?.aborted) throw new Error("Cancelled.");
        // With the media as it is there now.
        const there = await readCloud(link);
        if (check.caps.mediaSync) mediaUrls = mediaUrlsThere(patch.mediaNeeded, Object.values(there.mediaById));
        patch = buildPortablePatch(localContent, pushKeys, { mediaUrls, target: there });

        const patchBlob = new Blob([patch.ndjson], { type: "application/x-ndjson" });
        const dry = await cloudLink.importContent(link.projectId, link.siteSlug, patchBlob, true, signal);
        if (dry.errors?.length) {
          result.content = dry;
        } else {
          opts.onProgress?.({ step: "content", done: 1, total: 2, label: "Applying content updates to live…" });
          // Sending media can take long: an edit made on the live site meanwhile is not written over.
          const target = await readCloud(link);
          const edited = movedSince(check.cloudContent, target, pushKeys);
          if (edited.length) throw new EditedMeanwhile(edited);
          const now = buildPortablePatch(localContent, pushKeys, { mediaUrls, target });
          result.content = await cloudLink.importContent(link.projectId, link.siteSlug, new Blob([now.ndjson], { type: "application/x-ndjson" }), false, signal);
          if (!result.content.errors?.length) {
            const taken = importedKeys(pushKeys, result.content.forms);
            pushedContentKeys.push(...taken);
            result.contentPushed = taken.length;
            saved.contentSyncedAt = new Date().toISOString();
          }
        }
      } catch (err) {
        if (err instanceof EditedMeanwhile) result.conflicts = err.names;
        else result.content = { dryRun: true, siteSlug: link.siteSlug, components: 0, postTypes: 0, media: 0, entries: 0, redirects: 0, forms: 0, errors: [reason(err)] };
      }
    }

    // Redirects deleted here that the person wants gone from the live site too.
    if (deletions.length > 0 && !result.conflicts && !result.content?.errors?.length && !opts.signal?.aborted) {
      try {
        const edited = movedSince(check.cloudContent, await readCloud(link), deletions.map((i) => i.key));
        if (edited.length) throw new EditedMeanwhile(edited);
        for (const item of deletions) {
          await cloudLink.deleteRedirect(link.projectId, link.siteSlug, String(check.cloudContent.records[item.key]?.raw.data.id ?? ""), signal);
          deletedContentKeys.push(item.key);
        }
      } catch (err) {
        if (err instanceof EditedMeanwhile) result.conflicts = err.names;
        else result.content = { dryRun: false, siteSlug: link.siteSlug, components: 0, postTypes: 0, media: 0, entries: 0, redirects: 0, forms: 0, ...result.content, errors: [`Could not delete a redirect on the live site: ${reason(err)}`] };
      }
      if (deletedContentKeys.length) result.redirectsDeleted = deletedContentKeys.length;
    }

    // 2. Pull Cloud -> Local (never silently overwrites; backs up local NDJSON first).
    if (contentPlan.pull.length > 0 && !result.conflicts && !opts.signal?.aborted) {
      opts.onProgress?.({ step: "content", done: 0, total: 2, label: "Bringing live content updates here…" });
      try {
        const pullKeys = contentPlan.pull.map((i) => i.key);
        const patch = buildPortablePatch(check.cloudContent, pullKeys);
        let mediaUrls: Record<string, string> = {};
        const missing = new Set<string>();

        // Download any Cloud media referenced by pulled entries BEFORE importing NDJSON into local Core.
        const missingLocalMedia = patch.mediaNeeded.filter((m) => {
          const mine = localContent.mediaBySha256[m.sha256] ?? localContent.mediaById[m.id];
          return !mine || mine.missing;
        });
        if (missingLocalMedia.length > 0) {
          let pulledMedia = 0;
          await pool(missingLocalMedia, 3, async (asset) => {
            try {
              const bytes = await cloudLink.downloadMedia(link.projectId, link.siteSlug, asset, signal);
              await media.upload(asFile(bytes, asset));
              pulledMedia++;
            } catch {
              // The entries still come; the file is tried again with the next sync.
              missing.add(asset.id);
              result.mediaPullFailed = (result.mediaPullFailed ?? 0) + 1;
            }
          });
          if (pulledMedia) result.mediaPulled = pulledMedia;
        }
        if (opts.signal?.aborted) return await finish();
        if (patch.mediaNeeded.length) {
          const mine = [...Object.values(localContent.mediaById), ...(await media.list().catch(() => []))];
          mediaUrls = mediaUrlsThere(patch.mediaNeeded, mine);
        }

        // A missing file keeps its place in the content, under an id no other site here has.
        const ids = { ...idsHere, ...missingIds(missing, check.site) };
        const patchFor = (target: ContentSnapshot) => new Blob([translateIds(buildPortablePatch(check.cloudContent, pullKeys, { mediaUrls, missing, target }).ndjson, ids)], { type: "application/x-ndjson" });
        const dryRes = await portable.import(patchFor(localContent), { dryRun: true });
        if (!dryRes.valid || dryRes.summary?.errors?.length) {
          result.contentPullError = dryRes.summary?.errors?.join(" ") || "Could not validate live content for local import.";
        } else {
          // An edit made here meanwhile is neither written over nor left out of the backup.
          const raw = await exportHere();
          const target = parsePortableNDJSON(translateIds(raw, entryIds));
          const edited = movedSince(localContent, target, pullKeys);
          if (edited.length) throw new EditedMeanwhile(edited);
          await here.backupContent(raw);
          const liveRes = await portable.import(patchFor(target), { dryRun: false });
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
        if (err instanceof EditedMeanwhile) result.conflicts = err.names;
        else result.contentPullError = reason(err);
      }
    }

    // 3. Files that did not come with the content before.
    if (!result.conflicts && !opts.signal?.aborted) {
      const brought = await bringMissingMedia(check, contentPlan.pull.map((i) => i.key), saved, opts).catch(() => null);
      if (brought?.pulled) {
        result.mediaPulled = (result.mediaPulled ?? 0) + brought.pulled;
        if (store.slug === check.site) await store.refreshInPlace().catch(() => undefined);
      }
      // It tried the ones above again, too.
      if (brought?.failed) result.mediaPullFailed = brought.failed;
      else if (brought) delete result.mediaPullFailed;
    }

    saved.contentBase = nextContentBase(link.contentBase, localContent, check.cloudContent, pushedContentKeys, pulledContentKeys, deletedContentKeys);
  }

  // Live on Cloud: sync encrypted user env vars first (including deleting keys removed locally)
  // so Cloud auto-rebuilds match local builds, then build locally and upload the static bundle.
  if (opts.publish && !opts.signal?.aborted) result.publishError = notReadyToPublish(result);
  if (opts.publish && !opts.signal?.aborted && !result.publishError) {
    if (check.caps.siteEnvVars) {
      try {
        const { vars, removed, stale } = envDiff(await getLocalSyncEnvVars(check.site), link);
        const synced = new Set(link.syncedEnvKeys ?? []);
        const digests = { ...link.envDigests };
        // Recorded one by one: what did not go through is still to do next time.
        const record = () => {
          saved.syncedEnvKeys = [...synced].sort();
          saved.envDigests = digests;
        };
        // Delete removed keys FIRST so renaming a variable at the 50-variable limit succeeds.
        for (const key of removed) {
          await cloudLink.deleteSiteEnvVar(link.projectId, link.siteSlug, key, signal);
          synced.delete(key);
          delete digests[key];
          record();
        }
        if (stale.length > 0) {
          await cloudLink.syncSiteEnvVars(link.projectId, link.siteSlug, vars.map(({ key, value }) => ({ key, value })), signal);
          for (const v of vars) {
            synced.add(v.key);
            if (v.digest) digests[v.key] = v.digest;
          }
          record();
        }
      } catch (err) {
        // Only an Owner or Admin may change them. A Member still publishes: the site is built here, with the values here.
        if (err instanceof CloudApiError && err.status === 403) {
          result.envWarning = "The environment variables on Cloud were not updated: only an Owner or Admin of the workspace can change them. Ask one of them to publish, or to update them in the live site's settings.";
        } else result.publishError = `Could not sync site environment variables: ${reason(err)}`;
      }
    }
    if (opts.signal?.aborted) {
      // Cancelled while the variables went: nothing goes live.
    } else if (result.publishError) {
      // Skip publishing if env sync failed so live site doesn't publish with missing keys.
    } else if (check.caps.staticPublish) {
      opts.onProgress?.({ step: "publish", done: 0, total: 2, label: "Building the site on this computer…" });
      let sent = false;
      try {
        const built = await here.build({ ...address, siteSlug: link.siteSlug });
        if (opts.signal?.aborted) {
          // Cancelled during the build: it is never uploaded.
        } else if (!built.ok) {
          result.publishError = built.error || built.output || "Local site build failed.";
        } else {
          opts.onProgress?.({ step: "publish", done: 1, total: 2, label: "Publishing your site…" });
          const zip = await here.packDist();
          if (opts.signal?.aborted) return await finish();
          sent = true;
          const res = await cloudLink.publishStatic(link.projectId, link.siteSlug, zip, signal);
          if (res.ok) {
            result.builtLocally = true;
            result.liveUrl = res.liveUrl?.replace(/\/+$/, "") || link.liveUrl;
            saved.liveUrl = result.liveUrl;
            saved.lastPublishAt = new Date().toISOString();
            const siteKey = `local:${check.site}`;
            const curWs = workspacePreviewState();
            setWorkspacePreviewStatus(siteKey, {
              previewUrl: curWs.siteKey === siteKey ? curWs.previewUrl : null,
              liveUrl: result.liveUrl,
              published: true,
              hasUnpublishedCode: false,
            });
            // Auto-populate local site's baseUrl on first publish so Search & AI (sitemap/robots/llms.txt)
            // immediately uses the real live address.
            if (result.liveUrl && currentSite() === check.site && store.site && !store.site.baseUrl) {
              void sitesApi
                .update({ baseUrl: result.liveUrl, clearFields: [] })
                .then((next) => {
                  if (currentSite() !== check.site) return;
                  store.site = next;
                  store.sites = store.sites.map((s) => (s.slug === next.slug ? { ...s, baseUrl: next.baseUrl } : s));
                  store.emit();
                })
                .catch(() => undefined);
            }
          } else {
            result.publishError = res.error || res.output || "Could not publish the site bundle.";
          }
        }
      } catch (err) {
        result.publishError = sent ? unsure(result, err) : reason(err);
      }
    } else {
      opts.onProgress?.({ step: "publish", done: 0, total: 1, label: "Building and publishing on Cloud" });
      try {
        const res = await cloudLink.publish(link.projectId, link.siteSlug, signal);
        if (res.ok) {
          result.liveUrl = res.liveUrl?.replace(/\/+$/, "") || link.liveUrl;
          saved.liveUrl = result.liveUrl;
          saved.lastPublishAt = new Date().toISOString();
        } else result.publishError = res.error || res.output || "Cloud's build did not finish.";
      } catch (err) {
        result.publishError = unsure(result, err);
      }
    }
  }

  return finish();
}

/** The live site's address and the one its content is read from; null when Cloud cannot say. */
async function liveAddress(link: CloudLinkRecord): Promise<{ deliveryUrl: string; siteUrl: string } | null> {
  let { deliveryUrl, liveUrl: siteUrl } = link;
  if (!deliveryUrl || !siteUrl) {
    const sites = await cloudLink.sites().catch(() => []);
    const matched = sites.find((s) => s.projectId === link.projectId && s.siteSlug === link.siteSlug);
    deliveryUrl ||= matched?.deliveryUrl;
    siteUrl ||= matched?.liveSiteUrl;
  }
  return deliveryUrl && siteUrl ? { deliveryUrl, siteUrl } : null;
}

/** Content changed between the comparison and the moment it would have been written over. */
class EditedMeanwhile extends Error {
  constructor(readonly names: string[]) {
    super("Edited meanwhile.");
  }
}

/** The drafts to publish with the site: those named, or all but what was taken down. */
function draftsToPublish(here: ContentSnapshot, cloud: ContentSnapshot, plan: ContentSyncPlan, which: true | string[]) {
  const replaced = new Set(plan.pull.map((i) => i.key));
  return draftEntries(here, cloud).filter((d) => (which === true ? !isTakenDown(d) : which.includes(d.id)) && !replaced.has(d.key));
}

/** The bytes of a media file of this site, also when its record was replaced by one that has the file. */
async function fileHere(check: SyncCheck, m: PortableMediaRecord): Promise<Blob> {
  const { id } = check.localContent.mediaBySha256[m.sha256] ?? m;
  const res = await fetch(mediaSrc(id), { credentials: "same-origin", headers: forSite(check.site) });
  if (!res.ok) throw new Error(res.status === 404 ? "the file is missing on this computer. Upload it again where it is used" : `HTTP ${res.status}`);
  return res.blob();
}

/** Media repairs that broke off in an earlier sync, on both sides. What cannot be done now is tried again with the next one. */
async function finishRepairs(check: SyncCheck, opts: SyncOptions): Promise<void> {
  const { link, localContent, cloudContent } = check;
  if (replacedMedia(localContent).length) await repairMedia(localSide, new Map()).catch(() => undefined);
  const replaced = replacedMedia(cloudContent);
  const files = new Map<string, Blob>();
  if (check.caps.mediaSync) {
    await pool(repairableMedia(cloudContent, localContent).filter((m) => !replaced.includes(m)), 3, async (m) => {
      if (opts.signal?.aborted) return;
      const bytes = await fileHere(check, m).catch(() => null);
      if (bytes) files.set(m.id, bytes);
    });
  }
  if ((replaced.length || files.size) && !opts.signal?.aborted) await repairMedia(cloudSide(link, [], opts.signal), files).catch(() => undefined);
}

const missingIds = (ids: Iterable<string>, site: string) => Object.fromEntries([...ids].map((id) => [id, idForSite(id, `here/${site}`)]));

/**
 * Fetches the files this computer's Core has a record of but not the bytes, from Cloud. Those are
 * marked; the media of what was just pulled (and, once, of a link from before the marks) is looked at.
 */
async function bringMissingMedia(check: SyncCheck, pulled: readonly string[], saved: CloudLinkRecord, opts: SyncOptions): Promise<{ pulled: number; failed: number }> {
  const { link, cloudContent } = check;
  const { signal } = opts;
  const look = (saved.mediaChecked ? pulled : Object.keys(check.localContent.records)).length > 0;
  if (!look && !check.mediaMissing?.length) {
    saved.mediaChecked = true;
    return { pulled: 0, failed: 0 };
  }
  const now = parsePortableNDJSON(translateIds(await exportHere(), check.entryIds ?? link.entryIds ?? {}));
  const used = new Set((saved.mediaChecked ? pulled : Object.keys(now.records)).flatMap((k) => now.records[k]?.mediaIds ?? []));
  const missing: PortableMediaRecord[] = [];
  const replaced = replacedMedia(now);
  await pool(Object.values(now.mediaById).filter((m) => onCloud(m, cloudContent) && !replaced.includes(m)), 3, async (m) => {
    if (m.missing || (used.has(m.id) && !(await hasFileHere(check.site, m.id)))) missing.push(m);
  });
  const files = new Map<string, Blob>();
  let done = 0;
  await pool(missing, 3, async (m) => {
    if (signal?.aborted) return;
    opts.onProgress?.({ step: "content", done: done++, total: missing.length, label: `Downloading media (${m.filename})` });
    const bytes = await cloudLink.downloadMedia(link.projectId, link.siteSlug, onCloud(m, cloudContent)!, signal).catch(() => null);
    if (bytes) files.set(m.id, bytes);
  });
  if (signal?.aborted) return { pulled: 0, failed: 0 };
  const failed = files.size ? await repairMedia(localSide, files) : 0;
  const left = missing.length - files.size + failed;
  // Files found missing without a mark, and still missing, are looked at again next time.
  if (!left) saved.mediaChecked = true;
  return { pulled: files.size - failed, failed: left };
}

/** Cloud had the build when the answer was lost (stopped, or no connection): it may have gone live. */
function unsure(result: SyncResult, err: unknown): string {
  if (!isOfflineError(err) && !(err instanceof DOMException && err.name === "AbortError")) return reason(err);
  result.maybeLive = true;
  return "The connection was lost after your site was sent, so it may already be live. Check the live site, then publish again.";
}

/** Asset id on the sending side -> the same file's address on the other side, of the record that has the file if there are two. */
function mediaUrlsThere(needed: { id: string; sha256: string }[], there: { id: string; sha256?: string; url?: string; missing?: boolean }[]): Record<string, string> {
  const bySha = new Map([...there.filter((a) => a.missing), ...there.filter((a) => !a.missing)].filter((a) => a.sha256 && a.url).map((a) => [a.sha256!, a.url!]));
  return Object.fromEntries(needed.flatMap((m) => (m.sha256 && bySha.has(m.sha256) ? [[m.id, bySha.get(m.sha256)!]] : [])));
}

/** What the environment variables here need on Cloud. `changed`: what the person sees as unpublished. */
export function envDiff(vars: SyncEnvVar[], link: Pick<CloudLinkRecord, "syncedEnvKeys" | "envDigests">) {
  const here = new Set(vars.map((v) => v.key));
  const synced = new Set(link.syncedEnvKeys ?? []);
  const last = link.envDigests ?? {};
  const removed = [...synced].filter((k) => !here.has(k));
  // A link from before digests cannot tell: those are sent again, but not shown as an edit.
  const stale = vars.filter((v) => !synced.has(v.key) || !v.digest || last[v.key] !== v.digest).map((v) => v.key);
  const edited = vars.filter((v) => !synced.has(v.key) || (last[v.key] && v.digest && last[v.key] !== v.digest));
  return { vars, removed, stale, changed: edited.length + removed.length };
}

/** Why what was just sent must not go live yet; undefined when everything went through. */
export function notReadyToPublish(r: SyncResult): string | undefined {
  const kept = "Your live site was left as it was. Fix this and publish again.";
  if (r.conflicts?.length) return `${r.conflicts.length === 1 ? `${r.conflicts[0]} was` : `${r.conflicts.length} items were`} changed both here and on your live site. Nothing was published: compare again and choose which version to keep.`;
  if (r.failed.length) return `${r.failed.length === 1 ? `${r.failed[0]!.path} did not go through` : `${r.failed.length} files did not go through`}. ${kept}`;
  if (r.content?.errors?.length) return `The content did not go through. ${kept}`;
  if (r.contentPullError) return `The content could not be synced. ${kept}`;
  return undefined;
}

/** True when the saved link belongs to a different Cloud account than the one currently signed in. */
export function isAccountMismatch(
  link: Pick<CloudLinkRecord, "accountUserId" | "accountEmail"> | null | undefined,
  user: Pick<CloudUser, "id" | "email"> | null | undefined,
): boolean {
  if (!link || !user) return false;
  if (link.accountUserId && user.id && link.accountUserId !== user.id) return true;
  if (link.accountEmail && user.email && link.accountEmail.trim().toLowerCase() !== user.email.trim().toLowerCase()) return true;
  return false;
}

/** True when Cloud rejected access because the signed-in account does not belong to the linked project's organization. */
export function isAccessDeniedError(err: unknown): boolean {
  return err instanceof CloudApiError && err.status === 403 && err.code === "not_org_member";
}

/** Plain explanation shown when a local site is linked to another Cloud account. */
export function accountMismatchText(link: Pick<CloudLinkRecord, "siteName" | "accountEmail">, currentEmail?: string): string {
  const site = link.siteName || "This site";
  if (link.accountEmail) {
    return `${site} is published under ${link.accountEmail}.${currentEmail ? ` You are signed in as ${currentEmail}.` : ""} You can keep editing locally, or switch accounts to publish and manage domains.`;
  }
  return `${currentEmail ? `${currentEmail} does` : "This account does"} not have access to ${site} on OvertCMS Cloud. You can keep editing locally, or switch to the account that owns it.`;
}

/** Signs out of the current Cloud account and opens the sign-in modal to switch accounts. */
export async function switchCloudAccount(): Promise<void> {
  await cloudLink.logout().catch(() => undefined);
  void refreshSyncStatus();
  store.setUi({ signInOpen: true });
}

// The status the shell shows -------------------------------------------------------------------------

export interface SyncStatus {
  /** "unavailable": not a site on this computer. */
  phase: "unavailable" | "loading" | "unlinked" | "signed-out" | "wrong-account" | "checking" | "ready" | "offline" | "error";
  siteKey: string;
  link: CloudLinkRecord | null;
  /** The sites on this computer that are online, whichever is open. */
  published: PublishedSites;
  summary: ReturnType<typeof summarize> | null;
  error: string | null;
  checkedAt: number | null;
}

const OFFLINE_POLL_MS = 10_000;
const activeSyncSiteKey = () => store.slug || currentSite() || "default";

let state: SyncStatus = { phase: "loading", siteKey: "", link: null, published: {}, summary: null, error: null, checkedAt: null };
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
  const startSlug = store.slug;
  const startKey = activeSyncSiteKey();
  void linkStore
    .get()
    .then((link) => {
      if (store.slug !== startSlug || activeSyncSiteKey() !== startKey) return;
      if (state.link || checkingByKey.size > 0) return;
      setState(link ? { siteKey: startKey, link } : { siteKey: startKey, link: null, phase: "unlinked" });
    })
    .catch(() => undefined);
}

export function getSyncStatus(): SyncStatus {
  return state;
}

/** Calls `fn` when the status changes; answers with how to stop. */
export function onSyncStatus(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

export function useSyncStatus(): SyncStatus {
  readLinkOnce();
  return useSyncExternalStore(onSyncStatus, () => state);
}

const checkingByKey = new Map<string, { epoch: number; promise: Promise<void> }>();
let syncCheckEpoch = 0;

/** Looks again: the link, the Cloud session, and what would move. Keyed per site so switching sites drops stale checks. */
export function refreshSyncStatus(opts: { silent?: boolean } = {}): Promise<void> {
  const siteKey = activeSyncSiteKey();
  if (!cloudLinkAvailable()) {
    setState({ siteKey, phase: "unavailable" });
    return Promise.resolve();
  }
  ensureNetListeners();
  const switched = state.siteKey !== siteKey;
  if (switched) {
    syncCheckEpoch++;
    setState({
      siteKey,
      phase: "loading",
      link: null,
      summary: null,
      error: null,
      checkedAt: null,
    });
  }
  const existing = checkingByKey.get(siteKey);
  if (existing && existing.epoch === syncCheckEpoch) return existing.promise;
  const epoch = switched ? syncCheckEpoch : ++syncCheckEpoch;
  let run!: Promise<void>;
  run = (async () => {
    try {
      const link = await linkStore.get();
      if (epoch !== syncCheckEpoch) return;
      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        setState({ siteKey, link, phase: "offline", error: null });
        return;
      }
      if (!link) {
        // When polling back from offline on an unlinked site, verify Cloud reachability before clearing Offline.
        if (state.phase === "offline") {
          await cloudLink.session();
          if (epoch !== syncCheckEpoch) return;
        }
        return setState({ siteKey, phase: "unlinked", link: null, summary: null, error: null });
      }
      if (!opts.silent) setState({ siteKey, link, phase: "checking" });
      const me = await cloudLink.session();
      if (epoch !== syncCheckEpoch) return;
      if (!me) {
        setState({ siteKey, link, phase: "signed-out", summary: null, error: null });
        return;
      }
      if (isAccountMismatch(link, me)) {
        setState({ siteKey, link, phase: "wrong-account", summary: null, error: null });
        return;
      }
      const check = await checkSync(link);
      if (epoch !== syncCheckEpoch) return;
      let effectiveLink = link;
      if (!link.accountEmail || !link.accountUserId) {
        effectiveLink = { ...link, accountEmail: link.accountEmail ?? me.email, accountUserId: link.accountUserId ?? me.id };
        void linkStore.save(effectiveLink, siteKey).catch(() => undefined);
      }
      const codeSum = summarize(check.plan);
      const contentSum = summarizeContent(check.contentPlan);
      const pushContentKeys = new Set(check.contentPlan.push.map((i) => i.key));
      const pullContentKeys = new Set(check.contentPlan.pull.map((i) => i.key));
      const unpublishedDrafts = draftEntries(check.localContent, check.cloudContent).filter((d) => !isTakenDown(d) && !pushContentKeys.has(d.key) && !pullContentKeys.has(d.key)).length;
      const deletions = check.contentPlan.deletedHere.filter(canDeleteLive).length;
      let envChanges = 0;
      if (check.caps.siteEnvVars) {
        envChanges = await getLocalSyncEnvVars().then((v) => envDiff(v, effectiveLink).changed, () => 0);
      }
      const toCloud = codeSum.toCloud + contentSum.toCloud + unpublishedDrafts + deletions + envChanges + (check.mediaLost?.length ?? 0);
      const toHere = codeSum.toHere + contentSum.toHere + (check.mediaMissing?.length ?? 0);
      const conflicts = codeSum.conflicts + contentSum.conflicts;
      const combinedState = conflicts || (toCloud && toHere) ? "diverged" : toCloud ? "ahead" : toHere ? "behind" : "in-sync";
      setState({ siteKey, link: effectiveLink, phase: "ready", summary: { toCloud, toHere, conflicts, state: combinedState }, error: check.contentExportError ?? null, checkedAt: Date.now() });
    } catch (err) {
      if (epoch !== syncCheckEpoch) return;
      if (isOfflineError(err)) setState({ siteKey, phase: "offline", error: null });
      else if (isAccessDeniedError(err)) setState({ siteKey, phase: "wrong-account", summary: null, error: null });
      else setState({ siteKey, phase: "error", error: reason(err) });
    } finally {
      if (checkingByKey.get(siteKey)?.promise === run) checkingByKey.delete(siteKey);
    }
  })();
  checkingByKey.set(siteKey, { epoch, promise: run });
  return run;
}

/** Links this folder to a Cloud site. The base starts empty; `origin` says who wins at the first sync. */
export async function linkSite(
  site: string,
  input: { origin: "new" | "existing"; orgId?: string; projectId: string; projectName: string; siteSlug: string; siteName: string; accountEmail?: string; accountUserId?: string; liveUrl?: string; deliveryUrl?: string },
): Promise<CloudLinkRecord> {
  const me = cloudLinkUser();
  const link: CloudLinkRecord = {
    version: 1,
    ...input,
    accountEmail: input.accountEmail ?? me?.email,
    accountUserId: input.accountUserId ?? me?.id,
    linkedAt: new Date().toISOString(),
    base: {},
  };
  const saved = await linkStore.save(link, site);
  setState({ link: saved, phase: "ready", summary: null });
  return saved;
}

/**
 * Imports a published site: its code into a folder, its content and media into a new site of its own
 * in this computer's Core, next to the ones already here. The link is written last, with what both
 * sides now have in common, so an import that fails or is cut off leaves nothing that could publish
 * over the live site. Answers with the new site, and the media files Cloud would not give.
 */
export async function importCloudSite(from: CloudStudioSite, dir: string, onStatus?: (label: string) => void): Promise<{ slug: string; mediaFailed: string[] }> {
  if (activeSyncs > 0) throw new DesktopError("A publish is still running. Wait for it to finish, then try again.");
  activeSyncs++;
  try {
    return await importInner(from, dir, onStatus);
  } finally {
    activeSyncs = Math.max(0, activeSyncs - 1);
  }
}

async function importInner(from: CloudStudioSite, dir: string, onStatus?: (label: string) => void): Promise<{ slug: string; mediaFailed: string[] }> {
  onStatus?.("Downloading site files…");
  const [zip, cloudText] = await Promise.all([cloudLink.exportZip(from.projectId, from.siteSlug), cloudLink.exportContent(from.projectId, from.siteSlug)]);
  onStatus?.("Setting up the site on this computer…");
  const { slug } = await desktop.cloneSite({ dir, siteSlug: from.siteSlug, siteName: from.name }, zip);
  // From here on this computer's Core answers, also when Studio was on a Cloud connection.
  const transport = configureApiTransport(null);
  try {
    const api = siteApi(slug);
    const cloud = parsePortableNDJSON(cloudText);
    // Its entries may also be in the site here it was published from: they get ids of their own.
    const entryIds = matchEntryIds(parsePortableNDJSON(""), cloud, {}, { toHere: `here/${slug}` });

    const assets = Object.values(cloud.mediaById);
    const mediaFailed: PortableMediaRecord[] = [];
    let done = 0;
    await pool(assets, 3, async (asset) => {
      onStatus?.(`Downloading media (${++done} of ${assets.length})…`);
      const fetchIt = async () => {
        const bytes = await cloudLink.downloadMedia(from.projectId, from.siteSlug, asset);
        await api.media.upload(asFile(bytes, asset));
      };
      await fetchIt().catch(fetchIt).catch(() => void mediaFailed.push(asset));
    });

    onStatus?.("Bringing the content here…");
    const mine = await api.media.list();
    // A missing file keeps its place in the content, under an id no other site here has, until a sync gets it.
    const missing = new Set(mediaFailed.map((m) => m.id));
    const patch = buildPortablePatch(cloud, Object.keys(cloud.records), { mediaUrls: mediaUrlsThere(assets, mine), missing });
    const ndjson = new Blob([translateIds(patch.ndjson, { ...invertIds(entryIds), ...missingIds(missing, slug) })], { type: "application/x-ndjson" });
    for (const dryRun of [true, false]) {
      const res = await api.portable.import(ndjson, { dryRun });
      if (!res.valid || res.summary?.errors?.length) throw new DesktopError(res.summary?.errors?.join(" ") || "This computer's Core did not take the site's content.");
    }

    onStatus?.("Checking the import…");
    const here = hereFor(slug);
    const [files, theirs, text] = await Promise.all([here.manifest(), here.remote(zip).then((r) => toManifest(r.files)), api.portable.export().then((r) => r.blob.text())]);
    const now = new Date().toISOString();
    const me = cloudLinkUser();
    await linkStore.save(
      {
        version: 1,
        projectId: from.projectId,
        projectName: from.projectName,
        siteSlug: from.siteSlug,
        siteName: from.name,
        accountEmail: me?.email,
        accountUserId: me?.id,
        liveUrl: from.liveSiteUrl,
        deliveryUrl: from.deliveryUrl,
        origin: "cloud",
        linkedAt: now,
        lastSyncAt: now,
        contentSyncedAt: now,
        lastPublishAt: from.liveSiteUrl ? now : undefined,
        base: nextBase({}, files, theirs, [], []),
        contentBase: nextContentBase({}, parsePortableNDJSON(translateIds(text, entryIds)), cloud, [], []),
        entryIds,
        mediaChecked: true,
      },
      slug,
    );
    return { slug, mediaFailed: mediaFailed.map((m) => m.filename || m.id) };
  } catch (err) {
    await desktop.discardClone(slug).catch(() => undefined);
    configureApiTransport(transport);
    throw err;
  }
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

store.onSiteChange((slug) => {
  if (slug === null) {
    syncCheckEpoch++;
    setState({ siteKey: "", phase: cloudLinkAvailable() ? "loading" : "unavailable", link: null, summary: null, error: null, checkedAt: null });
    return;
  }
  void refreshSyncStatus();
});

onWorkspaceRevert(() => {
  scheduleSyncRefresh();
});

export async function unlinkSite() {
  await linkStore.remove(currentSite());
  setState({ siteKey: activeSyncSiteKey(), link: null, phase: "unlinked", summary: null, error: null });
  await refreshSyncStatus();
}
