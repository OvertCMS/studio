/**
 * OvertCMS Cloud, seen from a site on this computer (the desktop app with a Core and the site's
 * folder). Studio is not in Cloud mode then, so this keeps its own small Cloud session: the app
 * sends `/cloud-api` to the saved Cloud connection, whose refresh cookie it keeps, so a person who
 * signed in to Cloud once in the app is already signed in here.
 *
 * What a sync needs from Cloud, all on Cloud's existing Studio API except where noted:
 * - the projects and Studio sites, and a new site in a project (`POST /v1/studio/projects/{id}/sites`)
 * - the site's code: its export (a .zip), writing and removing a file, publishing (`/workspace/build`)
 * - the site's content: Core's import, through Cloud's Core proxy (with a dry run first)
 * - binary files (`PUT /workspace/raw`) and the capability list (`GET /v1/studio/capabilities`):
 *   not on Cloud yet. Until they are, binary files wait, and the sync says so.
 */
import { useSyncExternalStore } from "react";
import {
  CloudApiError,
  completeDesktopCloudOAuth,
  fetchCloudOAuthProviders,
  parseError,
  type CloudCustomDomain,
  type CloudDomainDNSSetup,
  type CloudProject,
  type CloudProjectDomainsOverview,
  type CloudStudioSite,
  type CloudUser,
} from "../cloud";
import { desktopInfo, isDesktop } from "../../desktop/desktop";
import type { MediaAsset } from "../types";

export interface CloudCapabilities {
  /** `PUT /v1/studio/projects/{id}/workspace/raw?site=&path=` takes a file's bytes (images, fonts). */
  workspaceRawUpload: boolean;
  /** Media files travel with the content. */
  mediaSync: boolean;
  /** `POST /v1/studio/projects/{id}/workspace/publish-static?site=` takes a locally built static site `.zip`. */
  staticPublish: boolean;
  /** `PUT /v1/studio/projects/{id}/workspace/env?site=` stores encrypted per-site build env vars. */
  siteEnvVars?: boolean;
}

/** A media record as Core lists it, with the hash of its file. */
export type CloudMedia = MediaAsset & { sha256?: string };

export interface CloudBuildResult {
  ok: boolean;
  liveUrl?: string;
  previewUrl?: string;
  output?: string;
  error?: string;
}

export interface ContentImportResult {
  dryRun: boolean;
  siteSlug: string;
  components: number;
  postTypes: number;
  media: number;
  entries: number;
  redirects: number;
  /** 0 from a Core older than 0.4, which has no forms. */
  forms: number;
  warnings?: string[];
  errors?: string[];
}

let token: string | null = null;
let user: CloudUser | null = null;
let refreshing: Promise<boolean> | null = null;

/** True when a Cloud call failed because the user is offline or Cloud could not be reached. */
export function isOfflineError(err: unknown): boolean {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return true;
  if (err instanceof CloudApiError) {
    if (err.status === 0 || err.status === 502 || err.status === 503 || err.status === 504) return true;
    if (err.code === "offline" || err.code === "upstream_unreachable") return true;
  }
  if (err instanceof TypeError) return true;
  if (typeof DOMException !== "undefined" && err instanceof DOMException && err.name === "TimeoutError") return true;
  if (err instanceof Error && /failed to fetch|networkerror|load failed|timed out|not reachable|can't reach|you're offline/i.test(err.message)) {
    return true;
  }
  return false;
}
const userSubs = new Set<() => void>();
function setUser(next: CloudUser | null) {
  if (user === next || (user && next && user.id === next.id && user.email === next.email && user.name === next.name)) return;
  user = next;
  for (const fn of userSubs) fn();
}

const base = () => {
  const c = desktopInfo()?.cloud;
  if (c) return c.apiUrl.replace(/\/+$/, "");
  if (isDesktop()) return `${location.origin}/cloud-api`;
  throw new CloudApiError("OvertCMS Cloud is not in reach from this site.", 0, "no_cloud");
};

/** Cloud can be reached from this site (the desktop app, with the site's folder here). */
export const cloudLinkAvailable = () => Boolean(desktopInfo()?.cloud);
export const cloudLinkAppUrl = () => desktopInfo()?.cloud?.appUrl ?? "https://app.overtcms.com";
export const cloudLinkUser = () => user;
export function useCloudLinkUser(): CloudUser | null {
  return useSyncExternalStore(
    (fn) => {
      userSubs.add(fn);
      return () => void userSubs.delete(fn);
    },
    () => user,
  );
}

async function refresh(): Promise<boolean> {
  refreshing ??= (async () => {
    try {
      const { signal, cleanup } = timeoutSignal(10_000);
      let res: Response;
      try {
        res = await fetch(`${base()}/v1/auth/refresh`, { method: "POST", credentials: "include", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: "{}", signal });
      } catch (err) {
        throw new CloudApiError("You're offline.", 0, isOfflineError(err) ? "offline" : "network");
      } finally {
        cleanup();
      }
      if (res.status === 502 || res.status === 503 || res.status === 504) {
        throw await parseError(res);
      }
      if (!res.ok) {
        token = null;
        setUser(null);
        return false;
      }
      const data = (await res.json()) as { accessToken?: string; user?: CloudUser };
      token = data.accessToken ?? null;
      if (data.user) setUser(data.user);
      return Boolean(token);
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

function timeoutSignal(ms: number, external?: AbortSignal | null): { signal: AbortSignal; cleanup: () => void } {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new DOMException("Request timed out.", "TimeoutError")), ms);
  const onAbort = () => ctrl.abort(external?.reason);
  if (external) {
    if (external.aborted) onAbort();
    else external.addEventListener("abort", onAbort, { once: true });
  }
  return {
    signal: ctrl.signal,
    cleanup: () => {
      clearTimeout(timer);
      external?.removeEventListener("abort", onAbort);
    },
  };
}

async function request(path: string, init: RequestInit = {}, retry = true, timeoutMs = 45_000): Promise<Response> {
  const isBuild = /\/workspace\/build(?:\?|$)/.test(path);
  const isTransfer = path.includes("/export") || path.includes("/publish") || path.includes("/media") || path.includes("/import");
  const limit = isBuild ? Math.max(timeoutMs, 600_000) : isTransfer ? Math.max(timeoutMs, 300_000) : timeoutMs;
  const go = async () => {
    const headers = new Headers(init.headers);
    if (!headers.has("Accept")) headers.set("Accept", "application/json");
    if (token) headers.set("Authorization", `Bearer ${token}`);
    const { signal, cleanup } = timeoutSignal(limit, init.signal);
    try {
      return await fetch(`${base()}${path}`, { ...init, credentials: "include", headers, signal });
    } finally {
      cleanup();
    }
  };
  let res = await go();
  if (res.status === 401 && retry && (await refresh())) res = await go();
  // Cloud's rate limits: wait as long as it asks (briefly), once.
  if (res.status === 429 && retry) {
    const wait = Math.min(10, Number(res.headers.get("Retry-After")) || 2);
    await new Promise((r) => setTimeout(r, wait * 1000));
    res = await request(path, init, false, timeoutMs);
  }
  return res;
}

async function json<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await request(path, init);
  if (!res.ok) throw await parseError(res);
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

const ws = (projectId: string, site: string, sub: string, extra: Record<string, string> = {}) => {
  const q = new URLSearchParams({ site, ...extra });
  return `/v1/studio/projects/${encodeURIComponent(projectId)}/workspace${sub}?${q.toString()}`;
};

/** A media file of a site. The address names the site: Cloud's proxy passes the query on to Core, not the header. */
const mediaFile = (projectId: string, site: string, id: string) =>
  `/v1/studio/projects/${encodeURIComponent(projectId)}/core/delivery/v1/media/${encodeURIComponent(id)}?${new URLSearchParams({ site }).toString()}`;
const MEDIA_UPLOAD_MS = 900_000;
const mb = (bytes: number) => `${Number((bytes / 1024 / 1024).toFixed(1))} MB`;

export const cloudLink = {
  /** The signed-in OvertCMS account, or null. Throws when offline / Cloud is unreachable. */
  async session(): Promise<CloudUser | null> {
    if (!token && !(await refresh())) return null;
    try {
      const res = await json<{ user: CloudUser }>("/v1/auth/me");
      setUser(res.user);
      return res.user;
    } catch (err) {
      // Only a refusal means "signed out": Cloud having trouble does not.
      if (err instanceof CloudApiError && (err.status === 401 || err.status === 403)) return null;
      throw err;
    }
  },
  async login(email: string, password: string): Promise<CloudUser> {
    const res = await fetch(`${base()}/v1/auth/login`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ email: email.trim(), password }),
    });
    if (!res.ok) throw await parseError(res);
    const data = (await res.json()) as { accessToken: string; user: CloudUser };
    token = data.accessToken;
    setUser(data.user);
    return data.user;
  },
  async completeOAuth(code: string, verifier: string, redirectUri: string): Promise<CloudUser> {
    const res = await completeDesktopCloudOAuth(code, verifier, redirectUri, base());
    token = res.accessToken;
    setUser(res.user);
    return res.user;
  },
  /**
   * Signs out here even when Cloud cannot be reached: the app drops the saved session cookie itself
   * then (`proxy.rs`), so the account does not come back by itself once the connection does.
   */
  async logout(): Promise<void> {
    try {
      await fetch(`${base()}/v1/auth/logout`, {
        method: "POST",
        credentials: "include",
        headers: token ? { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } : { "Content-Type": "application/json" },
        body: "{}",
      });
    } catch {
      // Clear local state regardless.
    }
    token = null;
    setUser(null);
  },
  providers: () => fetchCloudOAuthProviders(base()),
  async capabilities(): Promise<CloudCapabilities> {
    const res = await request("/v1/studio/capabilities");
    // Only a Cloud that answers can say what it takes: a failed request is not "nothing".
    if (!res.ok && res.status !== 404) throw await parseError(res);
    if (!res.ok) return { workspaceRawUpload: false, mediaSync: false, staticPublish: false, siteEnvVars: false };
    const data = (await res.json().catch(() => ({}))) as Partial<CloudCapabilities>;
    return {
      workspaceRawUpload: data.workspaceRawUpload === true,
      mediaSync: data.mediaSync === true,
      staticPublish: data.staticPublish === true,
      siteEnvVars: data.siteEnvVars === true,
    };
  },
  listSiteEnvVars: (projectId: string, site: string) =>
    json<{ vars?: { key: string; isPublic: boolean; masked: string }[] }>(ws(projectId, site, "/env")).then((r) => r.vars ?? []),
  syncSiteEnvVars: (projectId: string, site: string, vars: { key: string; value: string }[], signal?: AbortSignal) =>
    json<{ vars: { key: string; isPublic: boolean; masked: string }[] }>(ws(projectId, site, "/env"), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ site, vars }),
      signal,
    }),
  deleteSiteEnvVar: (projectId: string, site: string, key: string, signal?: AbortSignal) =>
    json<{ ok: boolean }>(ws(projectId, site, `/env/${encodeURIComponent(key)}`), { method: "DELETE", signal }),

  projects: () => json<{ projects: CloudProject[] }>("/v1/studio/projects").then((r) => r.projects ?? []),
  createProject: (input: { name: string; slug?: string }) =>
    json<{ project: CloudProject; job?: { id: string; status: string } }>("/v1/studio/projects", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...input, starterBlueprint: "blank" }),
    }),
  sites: () => json<{ sites: CloudStudioSite[] }>("/v1/studio/sites").then((r) => r.sites ?? []),
  createSite: (projectId: string, input: { name: string; slug: string }) =>
    json<{ site: Record<string, unknown> }>(`/v1/studio/projects/${encodeURIComponent(projectId)}/sites`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...input, starterBlueprint: "blank" }),
    }),

  /** The site's code as Cloud has it. */
  async exportZip(projectId: string, site: string): Promise<Blob> {
    const res = await request(ws(projectId, site, "/export"), { headers: { Accept: "application/zip" } });
    if (!res.ok) throw await parseError(res);
    return res.blob();
  },
  writeFile: (projectId: string, site: string, path: string, content: string, signal?: AbortSignal) =>
    json<{ path: string }>(ws(projectId, site, "/file"), { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path, content }), signal }),
  /** A binary file (an image, a font): needs Cloud's raw upload (see `capabilities`). */
  writeRaw: (projectId: string, site: string, path: string, bytes: Blob, signal?: AbortSignal) =>
    json<{ path: string }>(ws(projectId, site, "/raw", { path }), { method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: bytes, signal }),
  removeFile: (projectId: string, site: string, path: string, signal?: AbortSignal) => json<{ path: string }>(ws(projectId, site, "/file", { path }), { method: "DELETE", signal }),
  publish: (projectId: string, site: string, signal?: AbortSignal) =>
    json<CloudBuildResult>(ws(projectId, site, "/build"), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mode: "publish" }), signal }),
  /** Publishes a locally compiled static site `.zip` directly to OvertCMS Cloud (no server build). */
  publishStatic: (projectId: string, site: string, zip: Blob, signal?: AbortSignal) =>
    json<CloudBuildResult>(ws(projectId, site, "/publish-static"), {
      method: "POST",
      headers: { "Content-Type": "application/zip" },
      body: zip,
      signal,
    }),

  /** Lists media assets in Cloud's Core for a site (used to skip already-uploaded files). */
  async listMedia(projectId: string, site: string, signal?: AbortSignal): Promise<CloudMedia[]> {
    const out: CloudMedia[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 50; page++) {
      const q = new URLSearchParams({ limit: "100" });
      if (cursor) q.set("cursor", cursor);
      const res = await json<{ assets?: CloudMedia[]; nextCursor?: string; hasMore?: boolean }>(
        `/v1/studio/projects/${encodeURIComponent(projectId)}/core/admin-api/v1/sites/${encodeURIComponent(site)}/media?${q.toString()}`,
        { signal },
      );
      out.push(...(res.assets ?? []));
      if (!res.hasMore || !res.nextCursor) break;
      cursor = res.nextCursor;
    }
    return out;
  },
  /** Uploads one media file into Cloud's Core media library for a site. Takes as long as a large file on a slow line needs. */
  async uploadMedia(projectId: string, site: string, bytes: Blob, filename: string, signal?: AbortSignal): Promise<CloudMedia> {
    const form = new FormData();
    form.append("file", bytes, filename);
    const res = await request(`/v1/studio/projects/${encodeURIComponent(projectId)}/core/admin-api/v1/sites/${encodeURIComponent(site)}/media`, {
      method: "POST",
      body: form,
      signal,
    }, true, MEDIA_UPLOAD_MS);
    if (!res.ok) {
      const err = await parseError(res);
      if (res.status !== 413 && err.code !== "media_too_large") throw err;
      const limit = Number(/limit of (\d+) bytes/.exec(err.message)?.[1]);
      throw new CloudApiError(`${mb(bytes.size)} is larger than ${limit ? `${mb(limit)}, the most` : "what"} this Cloud site takes for one media file. Make it smaller, or remove it where it is used`, res.status, "media_too_large");
    }
    const data = (await res.json()) as { asset: CloudMedia };
    return data.asset;
  },

  /** Downloads one media file's bytes from Cloud's Core so pulled entries keep their images locally. */
  async downloadMedia(projectId: string, site: string, asset: { id: string; url?: string }, signal?: AbortSignal): Promise<Blob> {
    const res = await request(mediaFile(projectId, site, asset.id), {
      headers: { Accept: "*/*", "X-OvertCMS-Site": site },
      signal,
    });
    if (res.ok) return res.blob();
    if (asset.url && /^https?:\/\//i.test(asset.url)) {
      const direct = await fetch(asset.url, { signal });
      if (direct.ok) return direct.blob();
    }
    throw await parseError(res);
  },

  /** False when Cloud's Core has no file for this media record. Only looks: the file is not downloaded. */
  async hasMediaFile(projectId: string, site: string, id: string, signal?: AbortSignal): Promise<boolean> {
    const res = await request(mediaFile(projectId, site, id), { headers: { Accept: "*/*", "X-OvertCMS-Site": site }, cache: "no-store", signal });
    void res.body?.cancel().catch(() => undefined);
    return res.status !== 404;
  },
  /** Deletes a media file nothing uses. */
  async deleteMedia(projectId: string, site: string, id: string): Promise<void> {
    const res = await request(`/v1/studio/projects/${encodeURIComponent(projectId)}/core/admin-api/v1/sites/${encodeURIComponent(site)}/media/${encodeURIComponent(id)}`, { method: "DELETE" });
    if (!res.ok) throw await parseError(res);
  },

  /** Exports the Cloud site's content (secret-free NDJSON) for 3-way content comparison and pull. */
  async exportContent(projectId: string, site: string): Promise<string> {
    const res = await request(`/v1/studio/projects/${encodeURIComponent(projectId)}/core/admin-api/v1/sites/${encodeURIComponent(site)}/export`, {
      headers: { Accept: "application/x-ndjson, text/plain, */*" },
    });
    if (!res.ok) throw await parseError(res);
    return res.text();
  },

  /** The site's content into Cloud's Core (an NDJSON export from this computer's Core). */
  async importContent(projectId: string, site: string, ndjson: Blob, dryRun: boolean, signal?: AbortSignal): Promise<ContentImportResult> {
    const raw = await json<{ valid?: boolean; summary?: ContentImportResult } & Partial<ContentImportResult>>(
      `/v1/studio/projects/${encodeURIComponent(projectId)}/core/admin-api/v1/sites/${encodeURIComponent(site)}/import${dryRun ? "?dryRun=true" : ""}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-ndjson" },
        body: ndjson,
        signal,
      },
    );
    const s = raw.summary ?? raw;
    return {
      dryRun: s.dryRun ?? dryRun,
      siteSlug: s.siteSlug ?? site,
      components: s.components ?? 0,
      postTypes: s.postTypes ?? 0,
      media: s.media ?? 0,
      entries: s.entries ?? 0,
      redirects: s.redirects ?? 0,
      forms: s.forms ?? 0,
      warnings: s.warnings ?? [],
      errors: s.errors ?? [],
    };
  },

  /** Deletes a redirect of the live site. One that is already gone is fine. */
  async deleteRedirect(projectId: string, site: string, id: string, signal?: AbortSignal): Promise<void> {
    const res = await request(`/v1/studio/projects/${encodeURIComponent(projectId)}/core/admin-api/v1/sites/${encodeURIComponent(site)}/redirects/${encodeURIComponent(id)}`, { method: "DELETE", signal });
    if (!res.ok && res.status !== 404) throw await parseError(res);
  },

  /** Signed in to the admin of a Cloud project (a one-minute link). */
  adminSignIn: (orgId: string, projectId: string) => json<{ url: string; expiresIn: number }>(`/v1/orgs/${encodeURIComponent(orgId)}/projects/${encodeURIComponent(projectId)}/admin-sso`, { method: "POST" }),

  /** The signed-in person's role in an organization. */
  loadOrgRole: (orgId: string) => json<{ role?: string }>(`/v1/orgs/${encodeURIComponent(orgId)}`).then((r) => r.role),
  /** Domains & routing for a published site (Settings → Domains in local Studio). */
  loadProjectDomains: (projectId: string, siteSlug?: string) => {
    const clean = siteSlug?.trim();
    const qs = clean ? `?site=${encodeURIComponent(clean)}` : "";
    return json<CloudProjectDomainsOverview>(`/v1/studio/projects/${encodeURIComponent(projectId)}/domains${qs}`);
  },
  addProjectDomain: (projectId: string, input: { hostname: string; target?: string; targetClientId?: string }) =>
    json<{ domain: CloudCustomDomain }>(`/v1/studio/projects/${encodeURIComponent(projectId)}/domains`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    }).then((r) => r.domain),
  updatePrimaryDomainRouting: (projectId: string, input: { target: string; targetClientId?: string }) =>
    json<CloudProjectDomainsOverview>(`/v1/studio/projects/${encodeURIComponent(projectId)}/domains/primary`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    }),
  updateCustomDomainRouting: (projectId: string, domainId: string, input: { target: string; targetClientId?: string }) =>
    json<{ domain: CloudCustomDomain }>(`/v1/studio/projects/${encodeURIComponent(projectId)}/domains/${encodeURIComponent(domainId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    }).then((r) => r.domain),
  getProjectDomainDNSSetup: (projectId: string, domainId: string) =>
    json<{ dnsSetup: CloudDomainDNSSetup }>(`/v1/studio/projects/${encodeURIComponent(projectId)}/domains/${encodeURIComponent(domainId)}/dns-setup`).then((r) => r.dnsSetup),
  verifyProjectDomain: (projectId: string, domainId: string) =>
    json<{ domain: CloudCustomDomain }>(`/v1/studio/projects/${encodeURIComponent(projectId)}/domains/${encodeURIComponent(domainId)}/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    }).then((r) => r.domain),
  deleteProjectDomain: (projectId: string, domainId: string) =>
    json<{ deleted: boolean }>(`/v1/studio/projects/${encodeURIComponent(projectId)}/domains/${encodeURIComponent(domainId)}`, { method: "DELETE" }).then(() => undefined),
};
