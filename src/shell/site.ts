/**
 * The sites of this Core and the active one: the site the sidebar's switcher shows, whose chats,
 * media and settings Studio lists. It is the site open in the store; on arrival, the one last used
 * in this browser (or one an old address named), else Core's default site.
 */
import { useEffect } from "react";
import { desktop, desktopInfo, isDesktop } from "../desktop/desktop";
import { activeCloudProject, isCloudMode, useCloud } from "../lib/cloud";
import { store, useStore } from "../lib/store";
import { refreshSyncStatus } from "../lib/sync/engine";
import type { SiteInfo } from "../lib/types";
import { resetWorkspacePreview } from "../lib/workspace";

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

/** Live with nothing waiting, drafts waiting, or no address to be live at. */
export function siteState(site: SiteInfo, s: Pick<typeof store, "slug" | "ready" | "pending">): { tone: "live" | "draft" | "none"; text: string } {
  const drafts = s.slug === site.slug && s.ready ? s.pending.length : 0;
  if (drafts) return { tone: "draft", text: `${drafts} ${drafts === 1 ? "draft" : "drafts"}` };
  if (site.baseUrl) return { tone: "live", text: "Live" };
  return { tone: "none", text: "Not published anywhere" };
}

/** Switches the active site. False when the site open now has changes that could not be saved. */
export async function switchSite(slug: string): Promise<boolean> {
  if (isDesktop() && !isCloudMode()) {
    await desktop.setActiveSite(slug).catch(() => undefined);
  }
  const ok = await store.openSite(slug);
  if (ok) {
    if (isCloudMode() && activeCloudProject()?.status === "running") {
      resetWorkspacePreview();
    } else if (isDesktop()) {
      void refreshSyncStatus();
    }
  }
  return ok;
}
