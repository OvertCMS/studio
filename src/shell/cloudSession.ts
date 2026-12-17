/**
 * Coordinates switching and activating an OvertCMS Cloud project across Studio's API transport,
 * content store, encrypted BYOK provider vault, custom skills, and persisted threads.
 */
import { hydrateCloudProviders, resetCloudProviders } from "../ai/keys";
import { resetCloudThreads, syncCloudThreads } from "../ai/threads";
import { auth, configureApiTransport } from "../lib/api";
import {
  activeCloudProject,
  cloudAccessToken,
  cloudCorePrefix,
  cloudGetProviders,
  cloudState,
  isCloudMode,
  projectFromStudioSite,
  refreshCloudSession,
  setActiveCloudProject,
  subscribeCloud,
  type CloudProject,
  type CloudStudioSite,
} from "../lib/cloud";
import { hydrateCloudCustomSkills } from "../lib/customSkills";
import { store } from "../lib/store";
import { resetWorkspacePreview, setWorkspacePreviewUrl, workspaceApi, workspacePreviewState } from "../lib/workspace";
import { navigate } from "../router";
import { preferSite, switchSite } from "./site";

/** Hydrates synced BYOK provider metadata, prefs, and custom skills from OvertCMS Cloud. */
export async function hydrateCloudAccount(): Promise<void> {
  if (!isCloudMode()) return;
  try {
    const view = await cloudGetProviders();
    hydrateCloudProviders(view);
    hydrateCloudCustomSkills(view.customSkills);
  } catch {
    // Non-fatal: user can still connect a provider or use the workspace.
  }
}

/** The active project's addresses as Studio last drew them, and the live one the canvas falls back to. */
let bound: { projectId: string; live: string | null; key: string } | null = null;
let unwatch: (() => void) | null = null;

const trimUrl = (url: string | null | undefined) => (url ? url.trim().replace(/\/+$/, "") : "") || null;
const liveOf = (p: CloudProject) => trimUrl(p.liveSiteUrl || p.clientUrl);
const addressKey = (p: CloudProject) => [p.liveSiteUrl, p.clientUrl, p.primaryDomain, p.primaryDomainTarget, p.adminUrl].join(" ");

/**
 * Follows the active project's addresses when they move: a custom domain verified or removed, a
 * domain routed elsewhere (lib/cloud.ts reloads the projects after each). The canvas's fallback
 * preview moves to the new live address (a signed workspace preview stays), and the store's
 * listeners draw again: the Canvas's address bar and Open live, Publish's live link. All sites
 * and the account menu read the projects themselves (useCloud).
 */
export function followLiveAddress(): void {
  const p = activeCloudProject();
  if (!p || !bound || bound.projectId !== p.id) return;
  const key = addressKey(p);
  if (key === bound.key) return;
  const prev = bound.live;
  const next = liveOf(p);
  bound = { projectId: p.id, live: next, key };
  if (next !== prev) {
    if (trimUrl(store.config.previewUrl) === prev) store.config = { ...store.config, previewUrl: next ?? undefined };
    if (workspacePreviewState().previewUrl === prev) setWorkspacePreviewUrl(next);
  }
  store.emit();
}

/** Points Studio's API transport and store at `project`, then syncs its preview URL and threads. */
export function bindCloudProjectTransport(project: CloudProject): void {
  resetWorkspacePreview();
  setActiveCloudProject(project.id);
  const mediaOrigin = project.primaryDomain ? `https://${project.primaryDomain}` : undefined;
  configureApiTransport({
    corePrefix: cloudCorePrefix(project.id),
    mediaOrigin,
    getAuthHeader: () => {
      const tok = cloudAccessToken();
      return tok ? `Bearer ${tok}` : null;
    },
    refreshSession: refreshCloudSession,
  });
  const liveFallback = project.liveSiteUrl || project.clientUrl || undefined;
  store.config = {
    ...store.config,
    previewUrl: liveFallback,
    workspaceEnabled: true,
  };
  setWorkspacePreviewUrl(liveFallback || null);
  bound = { projectId: project.id, live: liveOf(project), key: addressKey(project) };
  unwatch ??= subscribeCloud(followLiveAddress);
  store.emit();
  // Hydrate the short-lived signed preview ticket URL if a built workspace preview already exists.
  if (project.status === "running") {
    void workspaceApi
      .status()
      .then((st) => {
        if (st.hasPreview && st.previewUrl) setWorkspacePreviewUrl(st.previewUrl);
      })
      .catch(() => undefined);
  }
}

/** Switches the active Cloud project (and optional site slug) while preserving unsaved-draft safety. */
export async function switchCloudProject(project: CloudProject, siteSlug?: string): Promise<boolean> {
  if (!isCloudMode()) return false;
  if (project.status !== "running") {
    store.toast(`${project.name} is still setting up. It will open as soon as it is live.`, "info");
    return false;
  }
  if (!(await store.resetProject())) return false;
  if (siteSlug) preferSite(siteSlug);
  resetCloudThreads();
  bindCloudProjectTransport(project);
  navigate("/", { replace: true });
  try {
    const me = await auth.me();
    store.user = me.user;
    store.emit();
  } catch (err) {
    store.toast(err instanceof Error ? err.message : "Could not connect to this project.", "error");
    return false;
  }
  await store.loadSites().catch((err: unknown) => store.toast(err instanceof Error ? err.message : String(err), "error"));
  if (siteSlug && store.slug !== siteSlug) {
    await switchSite(siteSlug).catch(() => undefined);
  }
  void syncCloudThreads(project.id);
  return true;
}

/** Opens a Cloud Studio site from All sites or the sidebar switcher (handles same-project and cross-project switches). */
export async function openCloudStudioSite(site: CloudStudioSite): Promise<boolean> {
  if (!isCloudMode()) return false;
  if (site.status !== "running") {
    store.toast(`${site.name} is still setting up. It will open as soon as it is live.`, "info");
    return false;
  }
  const st = cloudState();
  if (st.activeProjectId === site.projectId) {
    if (store.slug === site.siteSlug) {
      navigate("/");
      return true;
    }
    const ok = await switchSite(site.siteSlug);
    if (ok) navigate("/");
    return ok;
  }
  const proj = projectFromStudioSite(site, st.projects);
  return switchCloudProject(proj, site.siteSlug);
}

export function clearCloudRuntime(): void {
  unwatch?.();
  unwatch = null;
  bound = null;
  resetWorkspacePreview();
  configureApiTransport(null);
  resetCloudProviders();
  resetCloudThreads();
}
