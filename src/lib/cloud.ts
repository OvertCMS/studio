/**
 * OvertCMS Cloud control-plane client for hosted Studio (`https://studio.overtcms.com`).
 *
 * Activated when `VITE_MANAGED_API_URL` (or `/studio-config.json`'s `cloudApiUrl`) is configured.
 * When unset (local dev, self-hosted tests), `isCloudMode()` is false and Studio talks directly
 * to a local Core proxy with zero Cloud dependencies.
 */
import { useSyncExternalStore } from "react";
import type { ProviderId } from "../ai/types";

export interface CloudUser {
  id: string;
  email: string;
  name?: string;
}

export interface CloudRetention {
  planTier: string;
  retentionDays: number;
  maxThreads: number;
}

export interface CloudProject {
  id: string;
  orgId: string;
  orgName: string;
  planTier: string;
  name: string;
  slug: string;
  status: string;
  primaryDomain: string;
  primaryDomainTarget?: string;
  adminUrl: string;
  deliveryUrl: string;
  liveSiteUrl?: string;
  clientUrl?: string;
  canvasUrl?: string;
  maxSitesPerProject?: number;
  retention: CloudRetention;
  /** When the site last changed (its last deploy, else the project's last update). */
  updatedAt?: string;
}

/** Attribution for an inspiration reference on a template. */
export interface CloudTemplateCredit {
  name: string;
  url: string;
}

/** One Studio-compatible Astro static starter template returned by `GET /v1/studio/templates`. */
export interface CloudStudioTemplate {
  slug: string;
  name: string;
  summary: string;
  category?: string;
  tags?: string[];
  framework?: string;
  authorName?: string;
  authorUrl?: string;
  inspiredBy?: CloudTemplateCredit[];
  demoUrl?: string;
  previewImageUrl?: string;
}

/** One Studio-mode site returned by `GET /v1/studio/sites` (pure headless sites are excluded). */
export interface CloudStudioSite {
  key: string;
  projectId: string;
  projectName: string;
  projectSlug: string;
  siteSlug: string;
  name: string;
  status: string;
  primaryDomain: string;
  adminUrl: string;
  deliveryUrl: string;
  liveSiteUrl?: string;
  maxSitesPerProject?: number;
  retention: CloudRetention;
  updatedAt?: string;
}

export interface CloudCustomDomain {
  id: string;
  projectId: string;
  orgId: string;
  hostname: string;
  status: string;
  target: string;
  targetClientId?: string;
  verificationToken: string;
  txtRecordName: string;
  cnameTarget: string;
  verifiedAt?: string;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CloudDomainDNSRecord {
  type: string;
  name: string;
  host?: string;
  value: string;
  ttl?: number;
  required?: boolean;
  note?: string;
}

export interface CloudDomainDNSSetup {
  hostname: string;
  provider?: string;
  providerLabel?: string;
  providerUrl?: string;
  autoConfigUrl?: string;
  /** May be absent: the records then come from the domain itself (its CNAME target and TXT token). */
  records?: CloudDomainDNSRecord[];
  instructions?: string[];
  domainId?: string;
  apexDomain?: string;
  subhost?: string;
  nameservers?: string[];
  /** The provider takes Domain Connect: `domainConnectUrl` sets the records up in one click. */
  domainConnectSupported?: boolean;
  domainConnectUrl?: string;
}

export interface CloudProjectClientSummary {
  id: string;
  name: string;
  status: string;
  publicUrl?: string;
}

export interface CloudProjectDomainsOverview {
  projectId: string;
  primaryDomain: string;
  primaryDomainTarget: string;
  primaryDomainTargetClientId?: string;
  adminUrl: string;
  deliveryUrl: string;
  liveSiteUrl: string;
  liveSitePublished?: boolean;
  customDomainsAllowed: boolean;
  maxCustomDomains: number;
  clients: CloudProjectClientSummary[];
  domains: CloudCustomDomain[];
}

export interface CloudTrashedSite {
  key: string;
  projectId: string;
  projectName: string;
  projectSlug: string;
  siteSlug: string;
  name: string;
  deletedAt: string;
  purgeAfter: string;
  daysLeft: number;
}

export interface CloudProviderSummary {
  provider: ProviderId;
  configured: boolean;
  keyHint?: string;
  model?: string;
  baseUrl?: string;
  keyless?: boolean;
  updatedAt?: string;
}

export interface CloudProvidersView {
  activeProvider: string;
  schemaTier: string;
  providers: CloudProviderSummary[];
  customSkills: unknown;
}

export interface CloudThreadMetaDTO {
  id: string;
  orgId: string;
  projectId: string;
  userId: string;
  site: string;
  title: string;
  pinned: boolean;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

export interface CloudState {
  apiUrl: string;
  appUrl: string;
  accessToken: string | null;
  user: CloudUser | null;
  projects: CloudProject[];
  studioSites: CloudStudioSite[];
  activeProjectId: string | null;
}

const envApiUrl = typeof import.meta !== "undefined" && import.meta.env?.VITE_MANAGED_API_URL ? String(import.meta.env.VITE_MANAGED_API_URL).trim().replace(/\/+$/, "") : "";
const envAppUrl = typeof import.meta !== "undefined" && import.meta.env?.VITE_MANAGED_APP_URL ? String(import.meta.env.VITE_MANAGED_APP_URL).trim().replace(/\/+$/, "") : "https://app.overtcms.com";

const PROJECT_STORAGE_KEY = "studio:cloud-project";

let state: CloudState = {
  apiUrl: envApiUrl,
  appUrl: envAppUrl || "https://app.overtcms.com",
  accessToken: null,
  user: null,
  projects: [],
  studioSites: [],
  activeProjectId: null,
};

type RefreshOutcome = "ok" | "transient" | "rejected";

let version = 0;
const listeners = new Set<() => void>();
const signedOutListeners = new Set<() => void>();
let refreshing: Promise<RefreshOutcome> | null = null;
const REFRESH_TIMEOUT_MS = 10_000;

function emit() {
  version++;
  for (const fn of listeners) fn();
}

export function subscribeCloud(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function onCloudSignedOut(fn: () => void): () => void {
  signedOutListeners.add(fn);
  return () => signedOutListeners.delete(fn);
}

export function configureCloud(apiUrl?: string, appUrl?: string) {
  const nextApi = (apiUrl ?? envApiUrl).trim().replace(/\/+$/, "");
  const nextApp = (appUrl ?? envAppUrl ?? "https://app.overtcms.com").trim().replace(/\/+$/, "");
  if (nextApi !== state.apiUrl || nextApp !== state.appUrl) {
    state = { ...state, apiUrl: nextApi, appUrl: nextApp || "https://app.overtcms.com" };
    emit();
  }
}

export function isCloudMode(): boolean {
  return Boolean(state.apiUrl);
}

export function cloudState(): CloudState {
  return state;
}

export function activeCloudProject(): CloudProject | null {
  if (!state.activeProjectId) return null;
  return state.projects.find((p) => p.id === state.activeProjectId) ?? null;
}

export function useCloud(): CloudState & { activeProject: CloudProject | null } {
  useSyncExternalStore(subscribeCloud, () => version);
  return { ...state, activeProject: activeCloudProject() };
}

export function cloudAccessToken(): string | null {
  return state.accessToken;
}

export class CloudApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

export async function parseError(res: Response): Promise<CloudApiError> {
  try {
    const j = (await res.json()) as { error?: { code?: string; message?: string } };
    return new CloudApiError(j.error?.message || `Request failed (${res.status})`, res.status, j.error?.code);
  } catch {
    return new CloudApiError(`Request failed (${res.status})`, res.status);
  }
}

async function refreshCloudSessionOutcome(): Promise<RefreshOutcome> {
  if (!state.apiUrl) return "rejected";
  refreshing ??= (async (): Promise<RefreshOutcome> => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new DOMException("Request timed out.", "TimeoutError")), REFRESH_TIMEOUT_MS);
    try {
      const res = await fetch(`${state.apiUrl}/v1/auth/refresh`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: "{}",
        signal: ctrl.signal,
      });
      if (res.status === 502 || res.status === 503 || res.status === 504 || res.status >= 500 || res.status === 429) {
        return "transient";
      }
      if (!res.ok) {
        state = { ...state, accessToken: null, user: null };
        emit();
        return "rejected";
      }
      const data = (await res.json()) as { accessToken?: string; user?: CloudUser };
      if (!data.accessToken) {
        state = { ...state, accessToken: null, user: null };
        emit();
        return "rejected";
      }
      state = { ...state, accessToken: data.accessToken, user: data.user ?? state.user };
      emit();
      return "ok";
    } catch {
      return "transient";
    } finally {
      clearTimeout(timer);
      refreshing = null;
    }
  })();
  return refreshing;
}

/** Refreshes the Cloud access token using the same-site HttpOnly `om_refresh` cookie. */
export async function refreshCloudSession(): Promise<boolean> {
  return (await refreshCloudSessionOutcome()) === "ok";
}

export type CloudOAuthProvider = "google" | "github";

export interface CloudOAuthProviders {
  google: { enabled: boolean };
  github: { enabled: boolean };
  /**
   * Cloud can send Google and GitHub sign-ins back to the desktop app (`desktop.loopback` in the
   * answer): the app's address on 127.0.0.1, then a one-time code traded for a session. Until it
   * says so, the app shows the buttons and asks for email and password instead.
   */
  desktop: boolean;
}

const NO_PROVIDERS: CloudOAuthProviders = { google: { enabled: false }, github: { enabled: false }, desktop: false };

/** Which ways into Cloud are switched on. `apiUrl` reaches Cloud from a site on this computer. */
export async function fetchCloudOAuthProviders(apiUrl = state.apiUrl): Promise<CloudOAuthProviders> {
  if (!apiUrl) return NO_PROVIDERS;
  try {
    const res = await fetch(`${apiUrl}/v1/auth/oauth/providers`, { method: "GET", headers: { Accept: "application/json" } });
    if (!res.ok) return NO_PROVIDERS;
    const data = (await res.json()) as { providers?: Partial<CloudOAuthProviders>; desktop?: { loopback?: boolean } };
    return {
      google: { enabled: data.providers?.google?.enabled === true },
      github: { enabled: data.providers?.github?.enabled === true },
      desktop: data.desktop?.loopback === true,
    };
  } catch {
    return NO_PROVIDERS;
  }
}

/**
 * The desktop app's Google or GitHub sign-in, last step: the code the browser brought back to the
 * app, with the PKCE verifier only the app holds, becomes a session (an access token, and the
 * refresh cookie the app keeps for this connection). `apiUrl` as for the providers.
 */
export async function completeDesktopCloudOAuth(code: string, codeVerifier: string, redirectUri: string, apiUrl = state.apiUrl): Promise<{ user: CloudUser; accessToken: string }> {
  const res = await fetch(`${apiUrl}/v1/auth/oauth/desktop/exchange`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ code, codeVerifier, redirectUri }),
  });
  if (!res.ok) throw await parseError(res);
  const data = (await res.json()) as { accessToken: string; user: CloudUser };
  if (apiUrl === state.apiUrl) {
    state = { ...state, accessToken: data.accessToken, user: data.user };
    emit();
  }
  return { user: data.user, accessToken: data.accessToken };
}

export async function startCloudOAuth(provider: CloudOAuthProvider, nextUrl?: string): Promise<string> {
  const qs = nextUrl ? `?next=${encodeURIComponent(nextUrl)}` : "";
  const res = await fetch(`${state.apiUrl}/v1/auth/oauth/${encodeURIComponent(provider)}/start${qs}`, {
    method: "GET",
    credentials: "include",
    headers: { Accept: "application/json" },
  });
  if (!res.ok) throw await parseError(res);
  const data = (await res.json()) as { authorizeUrl?: string };
  if (!data.authorizeUrl || !/^https:\/\//i.test(data.authorizeUrl)) {
    throw new CloudApiError("Sign-in provider did not return a valid redirect.", 502);
  }
  return data.authorizeUrl;
}

export async function loginCloud(email: string, password: string): Promise<CloudUser> {
  const res = await fetch(`${state.apiUrl}/v1/auth/login`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ email: email.trim(), password }),
  });
  if (!res.ok) throw await parseError(res);
  const data = (await res.json()) as { accessToken: string; user: CloudUser };
  state = { ...state, accessToken: data.accessToken, user: data.user };
  emit();
  return data.user;
}

export async function logoutCloud(): Promise<void> {
  if (state.apiUrl) {
    await fetch(`${state.apiUrl}/v1/auth/logout`, {
      method: "POST",
      credentials: "include",
      headers: {
        Accept: "application/json",
        ...(state.accessToken ? { Authorization: `Bearer ${state.accessToken}` } : {}),
      },
    }).catch(() => undefined);
  }
  state = { ...state, accessToken: null, user: null, projects: [], studioSites: [], activeProjectId: null };
  studioTemplatesCache = null;
  studioTemplatesInflight = null;
  emit();
}

export async function cloudRequest(path: string, init: RequestInit = {}, retry = true): Promise<Response> {
  const make = () => {
    const headers = new Headers(init.headers);
    if (!headers.has("Accept")) headers.set("Accept", "application/json");
    if (state.accessToken) headers.set("Authorization", `Bearer ${state.accessToken}`);
    return fetch(`${state.apiUrl}${path}`, { ...init, credentials: "include", headers });
  };
  let res = await make();
  if (res.status === 401 && retry) {
    const outcome = await refreshCloudSessionOutcome();
    if (outcome === "ok") {
      res = await make();
    } else if (outcome === "rejected") {
      for (const fn of signedOutListeners) fn();
    }
  }
  return res;
}

export async function cloudJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await cloudRequest(path, init);
  if (!res.ok) throw await parseError(res);
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export async function loadCloudMe(): Promise<CloudUser> {
  const res = await cloudJson<{ user: CloudUser }>("/v1/auth/me");
  state = { ...state, user: res.user };
  emit();
  return res.user;
}

export async function loadCloudProjects(): Promise<CloudProject[]> {
  const res = await cloudJson<{ projects: CloudProject[] }>("/v1/studio/projects");
  const projects = res.projects ?? [];
  state = { ...state, projects };
  emit();
  return projects;
}

export async function loadCloudStudioSites(): Promise<CloudStudioSite[]> {
  const res = await cloudJson<{ sites: CloudStudioSite[] }>("/v1/studio/sites");
  const studioSites = res.sites ?? [];
  state = { ...state, studioSites };
  emit();
  return studioSites;
}

const STUDIO_TEMPLATES_TTL_MS = 5 * 60 * 1000;
let studioTemplatesCache: { items: CloudStudioTemplate[]; fetchedAt: number } | null = null;
let studioTemplatesInflight: Promise<CloudStudioTemplate[]> | null = null;

/** Loads Studio-compatible Astro static templates dynamically from OvertCMS/templates through OvertCMS Cloud. */
export async function loadStudioTemplates(): Promise<CloudStudioTemplate[]> {
  if (!state.apiUrl) return [];
  if (studioTemplatesCache && Date.now() - studioTemplatesCache.fetchedAt < STUDIO_TEMPLATES_TTL_MS) {
    return studioTemplatesCache.items;
  }
  studioTemplatesInflight ??= cloudJson<{ templates?: CloudStudioTemplate[] }>("/v1/studio/templates")
    .then((res) => {
      const items = res.templates ?? [];
      studioTemplatesCache = { items, fetchedAt: Date.now() };
      return items;
    })
    .finally(() => {
      studioTemplatesInflight = null;
    });
  return studioTemplatesInflight;
}

export interface CreateCloudSiteInput {
  name: string;
  slug?: string;
  region?: string;
  orgId?: string;
  starterBlueprint?: string;
}

/** Creates a new managed Core project (and its initial site) from Studio and refreshes the lists. */
export async function createCloudProject(input: CreateCloudSiteInput): Promise<{ project: CloudProject; job?: unknown }> {
  const res = await cloudJson<{ project: CloudProject; job?: unknown }>("/v1/studio/projects", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  await Promise.all([loadCloudProjects().catch(() => undefined), loadCloudStudioSites().catch(() => undefined)]);
  return res;
}

/** Creates an additional isolated site inside an existing running Core project (instant, no new container). */
export async function createCloudSite(
  projectId: string,
  input: { name: string; slug?: string; baseUrl?: string; starterBlueprint?: string },
): Promise<{ site: { id: string; slug: string; name: string }; workspace?: unknown }> {
  const res = await cloudJson<{ site: { id: string; slug: string; name: string }; workspace?: unknown }>(
    `/v1/studio/projects/${encodeURIComponent(projectId)}/sites`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    },
  );
  await loadCloudStudioSites().catch(() => undefined);
  return res;
}

// --- Per-Site Trash, Restore & Permanent Delete (30-day recovery window) ---

export async function loadStudioTrash(): Promise<{ sites: CloudTrashedSite[]; retentionDays: number }> {
  const res = await cloudJson<{ sites?: CloudTrashedSite[]; retentionDays?: number }>("/v1/studio/trash");
  return { sites: res.sites ?? [], retentionDays: res.retentionDays ?? 30 };
}

export async function trashCloudSite(projectId: string, siteSlug: string): Promise<void> {
  await cloudJson<{ trashed: boolean; siteSlug: string }>(
    `/v1/studio/projects/${encodeURIComponent(projectId)}/sites/${encodeURIComponent(siteSlug)}`,
    { method: "DELETE" },
  );
  await loadCloudStudioSites().catch(() => undefined);
}

export async function restoreCloudSite(projectId: string, siteSlug: string): Promise<CloudStudioSite> {
  const res = await cloudJson<{ site: CloudStudioSite }>(
    `/v1/studio/projects/${encodeURIComponent(projectId)}/sites/${encodeURIComponent(siteSlug)}/restore`,
    { method: "POST" },
  );
  await loadCloudStudioSites().catch(() => undefined);
  return res.site;
}

export async function purgeCloudSite(projectId: string, siteSlug: string): Promise<void> {
  await cloudJson<{ purged: boolean; siteSlug: string }>(
    `/v1/studio/projects/${encodeURIComponent(projectId)}/sites/${encodeURIComponent(siteSlug)}?permanent=true`,
    { method: "DELETE" },
  );
}

// --- Project Domains & Routing (Studio Site Settings › Domains) ---

/** The signed-in person's role in an organization: owner, admin, member, billing or viewer. */
export const loadOrgRole = (orgId: string) => cloudJson<{ role?: string }>(`/v1/orgs/${encodeURIComponent(orgId)}`).then((r) => r.role);

export function loadProjectDomains(projectId: string, siteSlug?: string): Promise<CloudProjectDomainsOverview> {
  const cleanSite = siteSlug?.trim();
  const qs = cleanSite ? `?site=${encodeURIComponent(cleanSite)}` : "";
  return cloudJson<CloudProjectDomainsOverview>(`/v1/studio/projects/${encodeURIComponent(projectId)}/domains${qs}`);
}

export async function addProjectDomain(projectId: string, input: { hostname: string; target?: string; targetClientId?: string }): Promise<CloudCustomDomain> {
  const res = await cloudJson<{ domain: CloudCustomDomain }>(`/v1/studio/projects/${encodeURIComponent(projectId)}/domains`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  return res.domain;
}

export async function updatePrimaryDomainRouting(projectId: string, input: { target: string; targetClientId?: string }): Promise<CloudProjectDomainsOverview> {
  const overview = await cloudJson<CloudProjectDomainsOverview>(`/v1/studio/projects/${encodeURIComponent(projectId)}/domains/primary`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  void loadCloudProjects().catch(() => undefined);
  return overview;
}

export async function updateCustomDomainRouting(projectId: string, domainId: string, input: { target: string; targetClientId?: string }): Promise<CloudCustomDomain> {
  const res = await cloudJson<{ domain: CloudCustomDomain }>(`/v1/studio/projects/${encodeURIComponent(projectId)}/domains/${encodeURIComponent(domainId)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  void loadCloudProjects().catch(() => undefined);
  return res.domain;
}

export async function getProjectDomainDNSSetup(projectId: string, domainId: string): Promise<CloudDomainDNSSetup> {
  const res = await cloudJson<{ dnsSetup: CloudDomainDNSSetup }>(`/v1/studio/projects/${encodeURIComponent(projectId)}/domains/${encodeURIComponent(domainId)}/dns-setup`);
  return res.dnsSetup;
}

export async function verifyProjectDomain(projectId: string, domainId: string): Promise<CloudCustomDomain> {
  const res = await cloudJson<{ domain: CloudCustomDomain }>(`/v1/studio/projects/${encodeURIComponent(projectId)}/domains/${encodeURIComponent(domainId)}/verify`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  void loadCloudProjects().catch(() => undefined);
  return res.domain;
}

export async function deleteProjectDomain(projectId: string, domainId: string): Promise<void> {
  await cloudJson<{ deleted: boolean }>(`/v1/studio/projects/${encodeURIComponent(projectId)}/domains/${encodeURIComponent(domainId)}`, {
    method: "DELETE",
  });
  void loadCloudProjects().catch(() => undefined);
}

export function projectFromStudioSite(site: CloudStudioSite, projects: readonly CloudProject[]): CloudProject {
  const existing = projects.find((p) => p.id === site.projectId);
  if (existing) return existing;
  return {
    id: site.projectId,
    orgId: "",
    orgName: "",
    planTier: site.retention?.planTier ?? "free",
    name: site.projectName || site.name,
    slug: site.projectSlug || site.siteSlug,
    status: site.status,
    primaryDomain: site.primaryDomain,
    adminUrl: site.adminUrl,
    deliveryUrl: site.deliveryUrl,
    liveSiteUrl: site.liveSiteUrl,
    maxSitesPerProject: site.maxSitesPerProject,
    retention: site.retention,
    updatedAt: site.updatedAt,
  };
}

/**
 * Picks which Studio-mode site to open on boot:
 * - Honors explicit `?project=<id|slug>&site=<slug>` deep links (e.g. from Cloud Dashboard).
 * - Otherwise picks only from running Studio-mode sites (`GET /v1/studio/sites`) so pure headless
 *   projects never auto-open in Studio.
 */
export function pickInitialCloudStudioSite(
  studioSites: readonly CloudStudioSite[],
  projects: readonly CloudProject[],
): { project: CloudProject; siteSlug: string } | null {
  const runningSites = studioSites.filter((s) => s.status === "running");
  const qs = typeof location !== "undefined" ? new URLSearchParams(location.search) : null;
  const fromProject = qs?.get("project")?.trim() || "";
  const fromSite = qs?.get("site")?.trim() || "";

  if (fromProject) {
    const matchedSite =
      runningSites.find(
        (s) =>
          (s.projectId === fromProject || s.projectSlug === fromProject) &&
          (!fromSite || s.siteSlug === fromSite),
      ) ?? runningSites.find((s) => s.projectId === fromProject || s.projectSlug === fromProject);
    if (matchedSite) {
      return { project: projectFromStudioSite(matchedSite, projects), siteSlug: fromSite || matchedSite.siteSlug };
    }
    const matchedProj = projects.find((p) => (p.id === fromProject || p.slug === fromProject) && p.status === "running");
    if (matchedProj) {
      return { project: matchedProj, siteSlug: fromSite || "default" };
    }
  }

  if (!runningSites.length) return null;

  try {
    const savedProj = localStorage.getItem(PROJECT_STORAGE_KEY);
    const savedSite = localStorage.getItem("studio:site");
    if (savedProj) {
      const exact = runningSites.find((s) => s.projectId === savedProj && (!savedSite || s.siteSlug === savedSite));
      if (exact) return { project: projectFromStudioSite(exact, projects), siteSlug: exact.siteSlug };
      const byProj = runningSites.find((s) => s.projectId === savedProj);
      if (byProj) return { project: projectFromStudioSite(byProj, projects), siteSlug: byProj.siteSlug };
    }
  } catch {
    // Ignore storage errors.
  }

  const first = runningSites[0]!;
  return { project: projectFromStudioSite(first, projects), siteSlug: first.siteSlug };
}

export function pickInitialCloudProject(projects: CloudProject[]): CloudProject | null {
  const running = projects.filter((p) => p.status === "running");
  const pool = running.length ? running : projects;
  if (!pool.length) return null;
  const fromQuery = typeof location !== "undefined" ? new URLSearchParams(location.search).get("project")?.trim() : "";
  if (fromQuery) {
    const found = pool.find((p) => p.id === fromQuery || p.slug === fromQuery);
    if (found) return found;
  }
  try {
    const saved = localStorage.getItem(PROJECT_STORAGE_KEY);
    if (saved) {
      const found = pool.find((p) => p.id === saved);
      if (found) return found;
    }
  } catch {
    // Ignore storage errors.
  }
  return pool[0] ?? null;
}

export function setActiveCloudProject(projectId: string | null) {
  state = { ...state, activeProjectId: projectId };
  if (projectId) {
    try {
      localStorage.setItem(PROJECT_STORAGE_KEY, projectId);
    } catch {
      // Ignore storage errors.
    }
    if (typeof window !== "undefined" && typeof history !== "undefined") {
      const u = new URL(window.location.href);
      if (u.searchParams.get("project") !== projectId) {
        u.searchParams.set("project", projectId);
        history.replaceState(history.state, "", u.pathname + u.search + u.hash);
      }
    }
  }
  emit();
}

export function cloudCorePrefix(projectId = state.activeProjectId): string {
  if (!state.apiUrl || !projectId) return "";
  return `${state.apiUrl}/v1/studio/projects/${encodeURIComponent(projectId)}/core`;
}

export async function mintCloudWsTicket(projectId = state.activeProjectId): Promise<string | null> {
  if (!state.apiUrl || !projectId) return null;
  try {
    const res = await cloudJson<{ wsTicket: string }>(`/v1/studio/projects/${encodeURIComponent(projectId)}/ws-ticket`, { method: "POST" });
    return res.wsTicket || null;
  } catch {
    return null;
  }
}

// --- Cloud Persisted Threads ---

export async function cloudListThreads(projectId: string, site: string): Promise<{ threads: CloudThreadMetaDTO[]; retention: CloudRetention }> {
  const qs = site ? `?site=${encodeURIComponent(site)}` : "";
  return cloudJson<{ threads: CloudThreadMetaDTO[]; retention: CloudRetention }>(`/v1/studio/projects/${encodeURIComponent(projectId)}/threads${qs}`);
}

export async function cloudGetThread<T>(projectId: string, threadId: string): Promise<{ thread: CloudThreadMetaDTO; payload: T }> {
  return cloudJson<{ thread: CloudThreadMetaDTO; payload: T }>(`/v1/studio/projects/${encodeURIComponent(projectId)}/threads/${encodeURIComponent(threadId)}`);
}

export async function cloudSaveThread(projectId: string, threadId: string, input: { site: string; title: string; pinned: boolean; payload: unknown }): Promise<void> {
  await cloudJson(`/v1/studio/projects/${encodeURIComponent(projectId)}/threads/${encodeURIComponent(threadId)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}

export async function cloudPatchThread(projectId: string, threadId: string, patch: { title?: string; pinned?: boolean }): Promise<void> {
  await cloudJson(`/v1/studio/projects/${encodeURIComponent(projectId)}/threads/${encodeURIComponent(threadId)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
}

export async function cloudDeleteThread(projectId: string, threadId: string): Promise<void> {
  await cloudJson(`/v1/studio/projects/${encodeURIComponent(projectId)}/threads/${encodeURIComponent(threadId)}`, {
    method: "DELETE",
  });
}

// --- Cloud Encrypted BYOK Providers & Synced Prefs ---

export async function cloudGetProviders(): Promise<CloudProvidersView> {
  return cloudJson<CloudProvidersView>("/v1/studio/providers");
}

export async function cloudSaveProvider(
  provider: ProviderId,
  input: { apiKey?: string; model?: string; baseUrl?: string; keyless?: boolean },
): Promise<CloudProviderSummary> {
  const res = await cloudJson<{ provider: CloudProviderSummary }>(`/v1/studio/providers/${encodeURIComponent(provider)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  return res.provider;
}

export async function cloudDeleteProvider(provider: ProviderId): Promise<void> {
  await cloudJson(`/v1/studio/providers/${encodeURIComponent(provider)}`, { method: "DELETE" });
}

export async function cloudWipeProviders(): Promise<void> {
  await cloudJson("/v1/studio/providers", { method: "DELETE" });
}

export async function cloudUpdatePrefs(input: { activeProvider?: string; schemaTier?: string; customSkills?: unknown }): Promise<CloudProvidersView> {
  return cloudJson<CloudProvidersView>("/v1/studio/prefs", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}

// --- Cloud Server-Side AI Proxy ---

export async function cloudStreamAI(
  payload: { provider: ProviderId; model?: string; body: unknown; baseUrl?: string; apiKey?: string; keyless?: boolean },
  signal?: AbortSignal,
): Promise<Response> {
  return cloudRequest(
    "/v1/studio/ai/stream",
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "text/event-stream, application/json" },
      body: JSON.stringify(payload),
      signal,
    },
    true,
  );
}

export async function cloudListModelsAI(
  payload: { provider: ProviderId; baseUrl?: string; apiKey?: string; keyless?: boolean },
  signal?: AbortSignal,
): Promise<Response> {
  return cloudRequest(
    "/v1/studio/ai/models",
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(payload),
      signal,
    },
    true,
  );
}
