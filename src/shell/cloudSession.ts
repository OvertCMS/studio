/**
 * Coordinates switching and activating an OvertCMS Cloud project across Studio's API transport,
 * content store, encrypted BYOK provider vault, custom skills, and persisted threads.
 */
import { hydrateCloudProviders, resetCloudProviders } from "../ai/keys";
import { stopRuntimesElsewhere } from "../ai/runtime";
import { notifyThreadsChanged } from "../ai/threads";
import { isDesktop } from "../desktop/desktop";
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
import { resetWorkspacePreview, setWorkspacePreviewUrl, workspacePreviewState } from "../lib/workspace";
import { navigate } from "../router";
import { preferSite, switchSite } from "./site";

/** Hydrates synced BYOK provider metadata, prefs, and custom skills from OvertCMS Cloud (web only; desktop stays 100% local). */
export async function hydrateCloudAccount(): Promise<void> {
  if (!isCloudMode() || isDesktop()) return;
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
 * domain routed elsewhere (lib/cloud.ts reloads the projects after each).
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

/** Points Studio's API transport and store at `project`. Per-site static preview is hydrated once the active site opens. */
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
  const liveFallback = liveOf(project) ?? undefined;
  store.config = {
    ...store.config,
    previewUrl: liveFallback,
    workspaceEnabled: true,
  };
  setWorkspacePreviewUrl(liveFallback || null);
  bound = { projectId: project.id, live: liveOf(project), key: addressKey(project) };
  unwatch ??= subscribeCloud(followLiveAddress);
  store.emit();
}

/** Switches the active Cloud project (and optional site slug) while preserving unsaved-draft safety. */
export async function switchCloudProject(project: CloudProject, siteSlug?: string): Promise<boolean> {
  if (!isCloudMode()) return false;
  if (project.status !== "running") {
    store.toast(`${project.name} is still setting up. It will open as soon as it is live.`, "info");
    return false;
  }
  if (!(await store.resetProject())) return false;
  // Before anything points at the new project.
  stopRuntimesElsewhere(null);
  if (siteSlug) preferSite(siteSlug);
  bindCloudProjectTransport(project);
  notifyThreadsChanged();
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
  notifyThreadsChanged();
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
  stopRuntimesElsewhere(null);
  unwatch?.();
  unwatch = null;
  bound = null;
  resetWorkspacePreview();
  configureApiTransport(null);
  resetCloudProviders();
  notifyThreadsChanged();
}
