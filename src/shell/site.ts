/**
 * The sites of this Core and the active one: the site the sidebar's switcher shows, whose chats,
 * media and settings Studio lists. It is the site open in the store; on arrival, the one last used
 * in this browser (or one an old address named), else Core's default site.
 */
import { useEffect } from "react";
import { stopRuntimesElsewhere } from "../ai/runtime";
import { desktop, desktopInfo, isDesktop, isLocalCore } from "../desktop/desktop";
import { loadConfig } from "../lib/api";
import { activeCloudProject, cloudState, isCloudMode, setActiveCloudProject, trashCloudSite, useCloud } from "../lib/cloud";
import { store, useStore } from "../lib/store";
import { getSyncStatus, isSyncRunning, refreshSyncStatus } from "../lib/sync/engine";
import type { SiteInfo } from "../lib/types";
import { dropUnsaved } from "../lib/unsaved";
import { resetWorkspacePreview } from "../lib/workspace";
import { navigate } from "../router";

const KEY = "studio:site";

let loading: Promise<unknown> | null = null;

/** Every site of this Core (loaded once; again after a failure). */
export function useSites() {
  const s = useStore();
  const cloud = useCloud();
  const activeProjectId = cloud.activeProjectId;
  useEffect(() => {
    if (isCloudMode() && !activeProjectId) return;
    if (store.sitesLoaded || loading) return;
    loading = store
      .loadSites()
      .catch((err: unknown) => store.toast(err instanceof Error ? err.message : String(err), "error"))
      .finally(() => (loading = null));
  }, [activeProjectId]);
  return { sites: s.sites, loaded: s.sitesLoaded, defaultSite: s.defaultSite };
}

/** The site to open: the first wanted one that exists, else Core's default, else the first. */
export function chooseSite(sites: readonly Pick<SiteInfo, "slug">[], wanted: readonly (string | null | undefined)[], defaultSite: string | null): string | null {
  for (const w of wanted) if (w && sites.some((s) => s.slug === w)) return w;
  if (defaultSite && sites.some((s) => s.slug === defaultSite)) return defaultSite;
  return sites[0]?.slug ?? null;
}

function remembered(): string | null {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

/** Makes a site the one to open next (an old address named it). */
export function preferSite(slug: string) {
  try {
    localStorage.setItem(KEY, slug);
  } catch {
    // Not remembered: it is opened now when it can be.
  }
  if (store.sitesLoaded && store.slug && store.slug !== slug && store.sites.some((s) => s.slug === slug)) void store.openSite(slug);
}

/** Opens the active site once the sites are known, when none is open yet. */
export function useActiveSite() {
  const { sites, loaded, defaultSite } = useSites();
  const s = useStore();
  useEffect(() => {
    if (!loaded || s.slug) return;
    const slug = chooseSite(sites, [remembered(), desktopInfo()?.activeSite], defaultSite);
    if (slug) {
      if (isDesktop() && !isCloudMode()) {
        void desktop.setActiveSite(slug).catch(() => undefined).finally(() => void store.openSite(slug));
      } else {
        void store.openSite(slug);
      }
    }
  }, [loaded, s.slug, sites, defaultSite]);
  return { sites, loaded, active: s.slug };
}

/** A site's one-letter mark. */
export const mark = (site: Pick<SiteInfo, "name" | "slug">) => (site.name || site.slug).slice(0, 1).toUpperCase();

/** Whether this site was put online: an address typed in Settings says where it belongs, not that it is there. */
function isLive(slug: string): boolean {
  if (isCloudMode()) {
    const { studioSites, activeProjectId } = cloudState();
    return studioSites.some((x) => x.projectId === activeProjectId && x.siteSlug === slug && Boolean(x.liveSiteUrl));
  }
  return getSyncStatus().published.includes(slug);
}

/** Live with nothing waiting, drafts waiting, or not known to be online. */
export function siteState(site: SiteInfo, s: Pick<typeof store, "slug" | "ready" | "changes">): { tone: "live" | "draft" | "none"; text: string } {
  const drafts = s.slug === site.slug && s.ready ? s.changes.length : 0;
  if (drafts) return { tone: "draft", text: `${drafts} ${drafts === 1 ? "draft" : "drafts"}` };
  if (isLive(site.slug)) return { tone: "live", text: "Live" };
  // Studio cannot tell for a site someone hosts themselves: it says only where it belongs.
  if (site.baseUrl && !isLocalCore() && !isCloudMode()) return { tone: "none", text: site.baseUrl.replace(/^https?:\/\//, "").replace(/\/$/, "") };
  return { tone: "none", text: "Not published yet" };
}

/**
 * Switches the active site, or, for the one already open, makes the app's server agree that it is.
 * False when a sync is running or the site open now has changes that could not be saved. `gone`: the
 * site open now was moved to Trash.
 */
export async function switchSite(slug: string, options?: { keepRoute?: boolean; gone?: boolean }): Promise<boolean> {
  const prevSlug = store.slug;
  const switchingAway = Boolean(prevSlug && prevSlug !== slug);
  if (switchingAway && isSyncRunning()) {
    store.toast("Wait for Cloud sync to finish before switching sites.", "info");
    return false;
  }
  // Save/validate pending drafts BEFORE mutating the desktop server's active site (B4).
  if (switchingAway && !options?.gone) {
    const saved = await store.flush().catch(() => false);
    if (!saved) {
      store.toast(store.unsavedReason, "error");
      return false;
    }
  }
  stopRuntimesElsewhere(slug);
  const desktopSwitch = isDesktop() && !isCloudMode();
  if (desktopSwitch) {
    try {
      await desktop.setActiveSite(slug);
    } catch (err) {
      store.toast(err instanceof Error ? err.message : `Could not switch to site "${slug}".`, "error");
      // Off a trashed site the window moves all the same: the server has left it already.
      if (!options?.gone) return false;
    }
  }
  const ok = await store.openSite(slug, { gone: options?.gone });
  if (!ok && desktopSwitch && prevSlug && prevSlug !== slug) {
    // Roll back desktop active site so UI and server never diverge (B4).
    await desktop.setActiveSite(prevSlug).catch(() => undefined);
  }
  if (ok) {
    // Leave an open chat belonging to the previous site so a follow-up never edits the wrong project (N2).
    if (switchingAway && !options?.keepRoute && typeof location !== "undefined" && /^\/chat\//.test(location.pathname)) {
      navigate("/");
    }
    if (isCloudMode() && activeCloudProject()?.status === "running") {
      resetWorkspacePreview();
    } else if (isDesktop()) {
      void refreshSyncStatus();
    }
  }
  return ok;
}

/**
 * Moves the open site to Trash, and the window with its chat, Canvas and agents to another one: on
 * this computer the site the app's server went to, in Cloud another Studio site (or none, when it
 * was the last). Rejects with the reason when the site was not moved.
 */
export async function trashOpenSite(slug: string): Promise<void> {
  if (isSyncRunning()) throw new Error("Wait for Cloud sync to finish before moving a site to Trash.");
  // What is typed but not sent goes to Trash with the site, for Restore.
  if (!(await store.flush().catch(() => false))) throw new Error(store.unsavedReason);
  const project = isCloudMode() ? activeCloudProject() : null;
  if (project) await trashCloudSite(project.id, slug);
  else await desktop.trashLocalSite(slug);
  dropUnsaved();
  await store.loadSites().catch(() => undefined);
  if (project) {
    const left = cloudState().studioSites.filter((x) => x.status === "running" && !(x.projectId === project.id && x.siteSlug === slug));
    const next = left.find((x) => x.projectId === project.id) ?? left[0];
    if (next?.projectId === project.id) await switchSite(next.siteSlug, { gone: true });
    else {
      const { clearCloudRuntime, openCloudStudioSite } = await import("./cloudSession");
      if (next) await openCloudStudioSite(next);
      else {
        clearCloudRuntime();
        setActiveCloudProject(null);
        await store.resetProject();
      }
    }
  } else {
    const server = (await loadConfig()).desktop?.activeSite;
    const next = chooseSite(store.sites.filter((x) => x.slug !== slug), [server], store.defaultSite);
    if (next) await switchSite(next, { gone: true });
  }
  navigate("/sites");
}
