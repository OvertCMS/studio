/**
 * All sites (`/sites`): Studio's home before a site's workspace. Every site this account can open,
 * as calm cards: OvertCMS Cloud's projects in Cloud mode, this Core's sites otherwise. A card shows
 * the site's mark, name, address, state and when it last changed; a click opens its workspace, and
 * a quiet ⋯ menu opens the live site or downloads its code. New site (Cloud only) asks for a name
 * and a starter (shell/NewSite.tsx); a site Cloud is still setting up shows so until it runs.
 */
import { useCallback, useEffect, useState } from "react";
import { isCloudMode, loadCloudProjects, loadCloudStudioSites, useCloud, type CloudProject, type CloudStudioSite } from "../lib/cloud";
import { store, useStore } from "../lib/store";
import type { SiteInfo } from "../lib/types";
import { isWorkspaceAvailable, workspaceApi } from "../lib/workspace";
import { follow, navigate } from "../router";
import { openCloudStudioSite, switchCloudProject } from "../shell/cloudSession";
import { NewSiteDialog } from "../shell/NewSite";
import { canCreateSites, liveAt, mark, siteAddress, siteState, switchSite, useSites } from "../shell/site";
import { Button, Empty, MenuButton, Skeleton, cx, type MenuItem } from "../ui/controls";
import "../styles/pages.css";

interface Card {
  key: string;
  name: string;
  letter: string;
  /** The live address without its scheme, or what stands in for it. */
  host: string;
  liveUrl: string | null;
  tone: "live" | "draft" | "none";
  state: string;
  updatedAt?: string;
  active: boolean;
  /** Null while the site cannot be opened (Cloud is setting it up, or it is stopped). */
  open: (() => void) | null;
  exportCode: (() => Promise<string>) | null;
}

const bare = (url: string) => url.replace(/^https?:\/\//, "").replace(/\/+$/, "");

/** "Updated 5 min ago", "Updated yesterday", "Updated Dec 3". */
export function updatedText(iso: string | undefined, now = Date.now()): string | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  const min = Math.max(0, Math.round((now - t) / 60000));
  if (min < 1) return "Updated just now";
  if (min < 60) return `Updated ${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 24) return `Updated ${h} h ago`;
  const d = new Date(t);
  const today = new Date(now);
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (d.toDateString() === yesterday.toDateString()) return "Updated yesterday";
  return `Updated ${d.toLocaleDateString(undefined, { month: "short", day: "numeric", ...(d.getFullYear() !== today.getFullYear() ? { year: "numeric" } : {}) })}`;
}

const CLOUD_STATE: Record<string, { tone: Card["tone"]; text: string }> = {
  provisioning: { tone: "draft", text: "Setting up…" },
  upgrading: { tone: "draft", text: "Updating…" },
  stopped: { tone: "none", text: "Stopped" },
  suspended: { tone: "none", text: "Suspended" },
  failed: { tone: "none", text: "Could not start" },
};

function exported(run: () => Promise<string>) {
  void run()
    .then((name) => store.toast(`Downloaded ${name}`, "success"))
    .catch((err: unknown) => store.toast(err instanceof Error ? err.message : "The download failed.", "error"));
}

/** A project always has an address of its own; only a published site is live there. */
const published = (live: boolean) => (live ? { tone: "live" as const, text: "Live" } : { tone: "none" as const, text: "Not published yet" });

export function cloudSiteCard(site: CloudStudioSite, activeProjectId: string | null, activeSiteSlug: string | null): Card {
  const liveUrl = site.liveSiteUrl?.trim() || null;
  const running = site.status === "running";
  const st = running
    ? published(Boolean(liveUrl))
    : (CLOUD_STATE[site.status] ?? { tone: "none" as const, text: site.status });
  const active = site.projectId === activeProjectId && (activeSiteSlug ? site.siteSlug === activeSiteSlug : site.siteSlug === "default");
  return {
    key: site.key,
    name: site.name || site.siteSlug,
    letter: (site.name || site.siteSlug).slice(0, 1).toUpperCase(),
    host: liveUrl ? bare(liveUrl) : site.primaryDomain ? bare(site.primaryDomain) : site.siteSlug,
    liveUrl: running ? liveUrl : null,
    tone: st.tone,
    state: st.text,
    updatedAt: site.updatedAt,
    active,
    open: running ? () => void openCloudStudioSite(site) : null,
    exportCode: running ? () => workspaceApi.downloadExportZip(site.siteSlug || site.projectSlug, site.projectId, site.siteSlug) : null,
  };
}

export function cloudCard(p: CloudProject, activeId: string | null): Card {
  // Cloud's live address first: a verified custom domain once it serves the site.
  const liveUrl = p.liveSiteUrl || p.clientUrl || (p.primaryDomain ? `https://${p.primaryDomain}` : null);
  const running = p.status === "running";
  const st = running ? published(Boolean(p.liveSiteUrl || p.clientUrl)) : (CLOUD_STATE[p.status] ?? { tone: "none" as const, text: p.status });
  const active = p.id === activeId;
  return {
    key: p.id,
    name: p.name || p.slug,
    letter: (p.name || p.slug).slice(0, 1).toUpperCase(),
    host: liveUrl ? bare(liveUrl) : p.slug,
    liveUrl: running ? liveUrl : null,
    tone: st.tone,
    state: st.text,
    updatedAt: p.updatedAt,
    active,
    open: running ? () => (active ? navigate("/") : void switchCloudProject(p)) : null,
    exportCode: running ? () => workspaceApi.downloadExportZip(p.slug, p.id) : null,
  };
}

function localCard(site: SiteInfo, s: ReturnType<typeof useStore>, cloudProjectId?: string): Card {
  const st = siteState(site, s);
  const active = site.slug === s.slug;
  const address = siteAddress(site);
  return {
    key: cloudProjectId ? `${cloudProjectId}:${site.slug}` : site.slug,
    name: site.name || site.slug,
    letter: mark(site),
    // The state line of a site on a Core of one's own is its address already.
    host: address && bare(address) !== st.text ? bare(address) : site.slug,
    // Studio knows what is online for its own sites; elsewhere the typed address is all there is.
    liveUrl: liveAt(site.slug) !== undefined || !canCreateSites() ? address : null,
    tone: st.tone,
    state: st.text,
    updatedAt: site.updatedAt,
    active,
    open: () => void switchSite(site.slug).then((ok) => ok && navigate("/")),
    exportCode: cloudProjectId
      ? () => workspaceApi.downloadExportZip(site.slug, cloudProjectId, site.slug)
      : active && isWorkspaceAvailable()
        ? () => workspaceApi.downloadExportZip(site.slug)
        : null,
  };
}

function SiteCard({ c }: { c: Card }) {
  const updated = updatedText(c.updatedAt);
  const items: MenuItem[] = [];
  if (c.liveUrl) items.push({ label: "Open live site", icon: "globe", href: c.liveUrl });
  if (c.exportCode) items.push({ label: "Download site code", icon: "download", onSelect: () => exported(c.exportCode!) });
  return (
    <li className={cx("site-card", c.active && "on", !c.open && "off")} data-site-card={c.key}>
      <button type="button" className="site-card-open" onClick={c.open ?? undefined} disabled={!c.open} aria-current={c.active ? "true" : undefined} data-open-site={c.key}>
        <span className="site-mark site-card-mark" aria-hidden="true">
          {c.letter}
        </span>
        <span className="site-card-name" data-tip={c.name} data-tip-overflow="">
          {c.name}
        </span>
        <span className="site-card-host" data-tip={c.host} data-tip-overflow="">
          {c.host}
        </span>
        <span className="site-card-foot">
          <span className="site-card-state">
            <span className={cx("status-dot", `status-${c.tone}`)} aria-hidden="true" />
            <span data-site-card-state={c.tone} data-tip={c.state} data-tip-overflow="">
              {c.state}
            </span>
          </span>
          {updated && (
            <time dateTime={c.updatedAt} data-tip={new Date(c.updatedAt!).toLocaleString()}>
              {updated}
            </time>
          )}
        </span>
      </button>
      {items.length > 0 && (
        <span className="site-card-more" data-site-more={c.key}>
          <MenuButton items={items} title={`More for ${c.name}`} kind="quiet" />
        </span>
      )}
    </li>
  );
}

export default function SitesPage() {
  const cloudMode = isCloudMode();
  const canCreate = canCreateSites();
  const cloud = useCloud();
  const s = useStore();
  const { sites, loaded, error: localError, reload: reloadLocal } = useSites();
  // Cloud's list: whether it answered yet, and why not.
  const [cloudList, setCloudList] = useState<{ loaded: boolean; error: string | null }>({ loaded: cloud.studioSites.length > 0, error: null });
  const loadCloud = useCallback(() => {
    setCloudList((c) => ({ ...c, error: null }));
    loadCloudStudioSites().then(
      () => setCloudList({ loaded: true, error: null }),
      (err: unknown) => setCloudList((c) => ({ ...c, error: err instanceof Error && err.message ? err.message : "OvertCMS Cloud is not reachable." })),
    );
    void loadCloudProjects().catch(() => undefined);
  }, []);
  const [creating, setCreating] = useState(false);

  // Cloud: load pure Studio sites on arrival, and poll while any Studio site is still setting up.
  const settling = cloudMode && cloud.studioSites.some((site) => site.status === "provisioning" || site.status === "upgrading");
  useEffect(() => {
    if (cloudMode) loadCloud();
  }, [cloudMode, loadCloud]);
  useEffect(() => {
    if (!settling) return;
    const t = setInterval(() => {
      void loadCloudStudioSites().catch(() => undefined);
      void loadCloudProjects().catch(() => undefined);
    }, 5000);
    return () => clearInterval(t);
  }, [settling]);

  const cards = cloudMode
    ? cloud.studioSites.map((site) => cloudSiteCard(site, cloud.activeProjectId, s.slug))
    : sites.map((site) => localCard(site, s));
  const n = cards.length;
  // A list that failed to load is not an empty one.
  const error = n > 0 ? null : cloudMode ? cloudList.error : localError;
  const waiting = !error && n === 0 && !(cloudMode ? cloudList.loaded : loaded);

  return (
    <div className="sites-page" data-page="sites">
      <header className="page-bar" data-tauri-drag-region="deep">
        <h1>All sites</h1>
        {!waiting && !error && <span className="page-bar-meta num">{n === 1 ? "1 site" : `${n} sites`}</span>}
        <span className="page-bar-fill" />
        {/* With no site open there is no Settings to find Trash in. */}
        {cloudMode && !cloud.activeProject && (
          <a className="btn btn-ghost btn-md" href="/settings/trash" onClick={follow} data-sites-trash="">
            Trash
          </a>
        )}
        {canCreate && (
          <Button kind="outline" icon="plus" onClick={() => setCreating(true)} data-new-site="">
            New site
          </Button>
        )}
      </header>
      <div className="sites-body">
        {waiting ? (
          <Skeleton cards className="site-grid" />
        ) : error ? (
          <div className="page-center">
            <Empty
              icon="warning"
              title="Sites could not load"
              action={
                <Button kind="outline" icon="refresh" onClick={cloudMode ? loadCloud : reloadLocal} data-sites-retry="">
                  Try again
                </Button>
              }
            >
              {error}
            </Empty>
          </div>
        ) : n === 0 ? (
          <div className="page-center">
            <Empty
              icon="grid"
              title="No sites yet"
              action={
                canCreate ? (
                  <Button kind="primary" icon="plus" onClick={() => setCreating(true)}>
                    New site
                  </Button>
                ) : undefined
              }
            >
              {canCreate ? "Create one, then build it by chatting." : undefined}
            </Empty>
          </div>
        ) : (
          <ul className="site-grid" aria-label="Sites">
            {cards.map((c) => (
              <SiteCard key={c.key} c={c} />
            ))}
          </ul>
        )}
        {!canCreate && !waiting && (
          <p className="sites-note" data-sites-note="">
            To create a site, use OvertCMS Cloud or the Studio app.
          </p>
        )}
      </div>
      {creating && <NewSiteDialog onClose={() => setCreating(false)} />}
    </div>
  );
}
