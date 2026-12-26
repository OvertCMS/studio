/**
 * The sites of this Core and the active one: the site the sidebar's switcher shows, whose chats,
 * media and settings Studio lists. It is the site open in the store; on arrival, the one last used
 * here (or one an old address named), else Core's default site.
 */
import { useEffect } from "react";
import { stopRuntimesElsewhere } from "../ai/runtime";
import { desktop, desktopInfo, isDesktop, isLocalCore } from "../desktop/desktop";
import { loadConfig } from "../lib/api";
import { activeCloudProject, cloudState, isCloudMode, setActiveCloudProject, trashCloudSite, useCloud } from "../lib/cloud";
import { store, useStore, type Entry, type View } from "../lib/store";
import { getSyncStatus, isSyncRunning, refreshPublishedSites, refreshSyncStatus, useSyncStatus } from "../lib/sync/engine";
import type { SiteInfo } from "../lib/types";
import { dropUnsaved } from "../lib/unsaved";
import { resetWorkspacePreview } from "../lib/workspace";
import { navigate } from "../router";

const KEY = "studio:site";

let loading: Promise<unknown> | null = null;

/** Whether Studio can make a site here: in Cloud and on this computer, not on a Core of one's own. */
export const canCreateSites = () => isCloudMode() || isLocalCore();

/** The site's page of a form or a chat stays behind with the site: where to go instead. */
export const leavesWithSite = (path: string): string | null => (/^\/chat\//.test(path) ? "/" : /^\/forms\/./.test(path) ? "/forms" : null);

/** Why the list did not load, until it does. */
let listError: string | null = null;

function loadList() {
  loading ??= store
    .loadSites()
    .then(
      () => (listError = null),
      (err: unknown) => {
        listError = err instanceof Error ? err.message : String(err);
        store.toast(listError, "error");
      },
    )
    .finally(() => (loading = null));
}

/** Every site of this Core (loaded once; again after a failure), drawn again when one goes online or offline. */
export function useSites() {
  const s = useStore();
  const cloud = useCloud();
  useSyncStatus();
  const activeProjectId = cloud.activeProjectId;
  useEffect(() => {
    if (isCloudMode() && !activeProjectId) return;
    if (store.sitesLoaded || loading) return;
    loadList();
  }, [activeProjectId]);
  // Also after a site is made, imported, restored or moved to Trash: each loads the list again.
  useEffect(() => {
    if (s.sitesLoaded && !isCloudMode()) void refreshPublishedSites();
  }, [s.sites, s.sitesLoaded]);
  return { sites: s.sites, loaded: s.sitesLoaded, defaultSite: s.defaultSite, error: s.sitesLoaded ? null : listError, reload: loadList };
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

/** Where a site is online (null: online, address not known), or undefined. An address typed in Settings says where it belongs, not that it is there. */
export function liveAt(slug: string): string | null | undefined {
  if (isCloudMode()) {
    const { studioSites, activeProjectId } = cloudState();
    return studioSites.find((x) => x.projectId === activeProjectId && x.siteSlug === slug)?.liveSiteUrl || undefined;
  }
  return getSyncStatus().published[slug];
}

/** The address a site is shown with: where it is online, else the one typed for it. */
export const siteAddress = (site: SiteInfo) => liveAt(site.slug) || site.baseUrl || null;

/** Live (with the drafts waiting to follow), only drafts, or not known to be online. */
export function siteState(site: SiteInfo, s: Pick<typeof store, "slug" | "ready" | "changes">): { tone: "live" | "draft" | "none"; text: string } {
  const drafts = s.slug === site.slug && s.ready ? s.changes.length : 0;
  const waiting = drafts ? `${drafts} ${drafts === 1 ? "draft" : "drafts"}` : "";
  if (liveAt(site.slug) !== undefined) return { tone: "live", text: waiting ? `Live, ${waiting}` : "Live" };
  if (waiting) return { tone: "draft", text: waiting };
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
    store.toast("Wait for publishing to finish before switching sites.", "info");
    return false;
  }
  // Drafts are saved before the app's server moves to the other site.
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
    // The window stayed where it was: the server goes back to that site.
    await desktop.setActiveSite(prevSlug).catch(() => undefined);
  }
  if (ok) {
    // An open chat or form belongs to the site left: a follow-up in it must not edit this one.
    const to = switchingAway && !options?.keepRoute && typeof location !== "undefined" ? leavesWithSite(location.pathname) : null;
    if (to) navigate(to);
    if (switchingAway) resetWorkspacePreview();
    if (isDesktop() && !isCloudMode()) void refreshSyncStatus();
  }
  return ok;
}

/**
 * Moves the open site to Trash, and the window with its chat, Canvas and agents to another one: on
 * this computer the site the app's server went to, in Cloud another Studio site (or none, when it
 * was the last). Rejects with the reason when the site was not moved.
 */
export async function trashOpenSite(slug: string): Promise<void> {
  if (isSyncRunning()) throw new Error("Wait for publishing to finish before moving a site to Trash.");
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

/** The view of an entry on the canvas. */
export function viewOf(s: typeof store, e: Entry): View {
  return e.postType === s.model.pages?.postType ? { kind: "page", id: e.id } : { kind: "entry", postType: e.postType, id: e.id };
}

/** Shows a view on the canvas: beside the open chat, else beside a new one. */
export function showOnCanvas(view: View): void {
  const inChat = /^\/chat\/[^/]+$/.test(location.pathname);
  store.setUi(inChat ? { view } : { view, preview: true });
  if (!/^\/(chat\/[^/]+)?$/.test(location.pathname)) navigate("/");
}
