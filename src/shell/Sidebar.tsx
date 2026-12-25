/**
 * The sidebar (256px; a slide-over below 900px; hidden with ⌘\): the site switcher, New chat, the
 * active site's chats grouped by when they last changed (rename and delete on hover), and at the
 * foot Media, Forms, Settings and the account. The chats are read from this browser's storage only
 * (ai/threads.ts), so the AI runtime loads with the first chat, not with the sidebar.
 */
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { activeConfig, keysVersion, subscribeKeys } from "../ai/keys";
import { deleteThread, groupThreads, pinThread, renameThread, useThreads, type ThreadMeta } from "../ai/threads";
import { isDesktop, isLocalCore } from "../desktop/desktop";
import { isCloudMode, useCloud } from "../lib/cloud";
import { store, useStore } from "../lib/store";
import { useSyncStatus } from "../lib/sync/engine";
import type { SiteInfo } from "../lib/types";
import { Confirm } from "../pages/settings/kit";
import { follow, navigate, type Route } from "../router";
import { Popover, cx } from "../ui/controls";
import { Icon } from "../ui/Icon";
import { downloadUpdate, installUpdate, useAppUpdate } from "../desktop/updates";
import { AccountMenu } from "./Account";
import { openCloudStudioSite } from "./cloudSession";
import { NewSiteDialog } from "./NewSite";
import { siteAddress, siteState, switchSite } from "./site";
import { scaled } from "../ui/scale";

function SiteSwitcher({ sites, onPicked }: { sites: SiteInfo[]; onPicked: () => void }) {
  const s = useStore();
  const cloud = useCloud();
  useSyncStatus();
  const [at, setAt] = useState<DOMRect | null>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const [creating, setCreating] = useState(false);
  const cur = sites.find((x) => x.slug === s.slug);
  const state = cur ? siteState(cur, s) : null;
  const cloudMode = isCloudMode();
  const runningStudioSites = cloudMode ? cloud.studioSites.filter((x) => x.status === "running") : [];
  const activeCloudSite = cloudMode
    ? runningStudioSites.find((x) => x.projectId === cloud.activeProjectId && (!s.slug || x.siteSlug === s.slug)) ?? null
    : null;
  const labelName = cur?.name || cur?.slug || activeCloudSite?.name || (cloudMode ? "All sites" : (s.slug ?? "…"));
  return (
    <>
      {/* In a narrow sidebar only the globe and the chevron show (shell.css); the tip then names the site and its state. */}
      <button
        ref={btn}
        type="button"
        className="site-switcher"
        aria-haspopup="dialog"
        aria-expanded={Boolean(at)}
        aria-label={`Site: ${cur?.name || cur?.slug || "none"}${state ? ` (${state.text})` : ""}. Switch site`}
        onClick={(e) => setAt(at ? null : e.currentTarget.getBoundingClientRect())}
        data-tip={state ? `${labelName} · ${state.text}` : labelName}
        data-tip-overflow=".site-switcher-name"
        data-site-switcher={s.slug ?? ""}
      >
        {/* The site's globe, as under the composer. */}
        <Icon name="globe" size={16} className="site-switcher-globe" />
        <span className="site-switcher-name">{labelName}</span>
        {state && <span className={cx("status-dot site-switcher-state", `status-${state.tone}`)} data-tip={state.text} aria-hidden="true" data-site-state={state.tone} />}
        <Icon name="chevron-down" size={14} className="site-switcher-chev" />
      </button>
      {at && (
        <Popover anchor={{ x: at.left, y: at.top, w: at.width, h: at.height }} onClose={() => setAt(null)} within={btn} className="menu site-menu" width={Math.max(scaled(280), at.width)} label="Sites">
          <a
            href="/sites"
            className="menu-item"
            onClick={(e) => {
              setAt(null);
              onPicked();
              follow(e);
            }}
            data-all-sites=""
          >
            <Icon name="grid" size={16} />
            <span>All sites</span>
          </a>
          {cloudMode ? (
            runningStudioSites.length > 0 && (
              <>
                <div className="menu-sep" />
                <p className="menu-label">Sites</p>
                <div className="menu-scroll">
                  {runningStudioSites.map((site) => {
                    const active = site.projectId === cloud.activeProjectId && (s.slug ? site.siteSlug === s.slug : site.siteSlug === "default");
                    const host = (site.liveSiteUrl || site.primaryDomain || site.siteSlug).replace(/^https?:\/\//, "").replace(/\/+$/, "");
                    return (
                      <button
                        key={site.key}
                        type="button"
                        className={cx("menu-item site-row", active && "on")}
                        aria-current={active ? "true" : undefined}
                        onClick={() => {
                          setAt(null);
                          onPicked();
                          void openCloudStudioSite(site);
                        }}
                        data-pick-site={site.siteSlug}
                      >
                        <Icon name="globe" size={16} />
                        <span className="site-row-name">{site.name || site.siteSlug}</span>
                        <span className="site-row-host">{host}</span>
                        <span className={cx("status-dot", `status-${site.liveSiteUrl ? "live" : "none"}`)} data-tip={site.liveSiteUrl ? "Live" : "Not published yet"} aria-hidden="true" />
                        <span className="site-row-check" aria-hidden="true">
                          {active && <Icon name="check" size={16} />}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </>
            )
          ) : (
            sites.length > 0 && (
              <>
                <div className="menu-sep" />
                <p className="menu-label">Sites</p>
                <div className="menu-scroll">
                  {sites.map((site) => {
                    const st = siteState(site, s);
                    return (
                      <button
                        key={site.slug}
                        type="button"
                        className={cx("menu-item site-row", site.slug === s.slug && "on")}
                        aria-current={site.slug === s.slug ? "true" : undefined}
                        onClick={() => {
                          setAt(null);
                          onPicked();
                          void switchSite(site.slug);
                        }}
                        data-pick-site={site.slug}
                      >
                        <Icon name="globe" size={16} />
                        <span className="site-row-name">{site.name || site.slug}</span>
                        <span className="site-row-host">{(siteAddress(site) ?? site.slug).replace(/^https?:\/\//, "").replace(/\/$/, "")}</span>
                        <span className={cx("status-dot", `status-${st.tone}`)} data-tip={st.text} aria-hidden="true" />
                        <span className="site-row-check" aria-hidden="true">
                          {site.slug === s.slug && <Icon name="check" size={16} />}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </>
            )
          )}
          {(isCloudMode() || isLocalCore()) && (
            <>
              <div className="menu-sep" />
              <button
                type="button"
                className="menu-item"
                onClick={() => {
                  setAt(null);
                  onPicked();
                  setCreating(true);
                }}
                data-switcher-new-site=""
              >
                <Icon name="plus" size={16} />
                <span>New site</span>
              </button>
            </>
          )}
        </Popover>
      )}
      {creating && <NewSiteDialog onClose={() => setCreating(false)} />}
    </>
  );
}

function ThreadRow({ t, active, onDelete }: { t: ThreadMeta; active: boolean; onDelete: (t: ThreadMeta) => void }) {
  const [editing, setEditing] = useState(false);
  const [menu, setMenu] = useState<DOMRect | null>(null);
  const [name, setName] = useState(t.title);
  const input = useRef<HTMLInputElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (editing) input.current?.select();
  }, [editing]);
  const save = () => {
    setEditing(false);
    renameThread(t.id, name);
  };
  if (editing)
    return (
      <li className="thread editing">
        <input
          ref={input}
          className="thread-rename"
          value={name}
          aria-label="Chat name"
          maxLength={120}
          onChange={(e) => setName(e.target.value)}
          onBlur={save}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              save();
            } else if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              setName(t.title);
              setEditing(false);
            }
          }}
          data-thread-rename-input={t.id}
        />
      </li>
    );
  return (
    <li className={cx("thread", active && "on", menu && "menu-open")}>
      <a href={`/chat/${encodeURIComponent(t.id)}`} className="thread-link" aria-current={active ? "page" : undefined} onClick={follow} data-tip={t.title} data-tip-overflow="" data-thread-link={t.id}>
        {t.title}
      </a>
      <button ref={more} type="button" className="thread-more" aria-label={`More for ${t.title}`} aria-haspopup="menu" aria-expanded={Boolean(menu)} onClick={(e) => setMenu(menu ? null : e.currentTarget.getBoundingClientRect())} data-thread-menu={t.id}>
        <Icon name="more" size={16} />
      </button>
      {menu && (
        <Popover
          anchor={{ x: menu.left, y: menu.top, w: menu.width, h: menu.height }}
          onClose={() => {
            setMenu(null);
            more.current?.focus();
          }}
          within={more}
          placement="bottom-start"
          className="menu"
          width={168}
          label="Chat"
        >
          <div role="menu" aria-label="Chat">
            <button
              type="button"
              role="menuitem"
              className="menu-item"
              autoFocus
              onClick={() => {
                setMenu(null);
                setName(t.title);
                setEditing(true);
              }}
              data-rename-thread={t.id}
            >
              <Icon name="pen" size={16} />
              <span>Rename</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="menu-item"
              onClick={() => {
                setMenu(null);
                pinThread(t.id, !t.pinned);
              }}
              data-pin-thread={t.id}
            >
              <Icon name="pin" size={16} />
              <span>{t.pinned ? "Unpin" : "Pin"}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="menu-item danger"
              onClick={() => {
                setMenu(null);
                onDelete(t);
              }}
              data-delete-thread={t.id}
            >
              <Icon name="trash" size={16} />
              <span>Delete</span>
            </button>
          </div>
        </Popover>
      )}
    </li>
  );
}

function Threads({ site, current }: { site: string | null; current: string | null }) {
  const threads = useThreads(site);
  const [doomed, setDoomed] = useState<ThreadMeta | null>(null);
  // Groups folded away with their chevron (for this visit).
  const [folded, setFolded] = useState<string[]>([]);
  const groups = groupThreads(threads);
  return (
    <nav className="threads" aria-label="Chats" data-threads={site ?? ""}>
      {groups.length === 0 ? (
        <p className="threads-empty">No chats yet</p>
      ) : (
        groups.map((g) => {
          const open = !folded.includes(g.group);
          return (
            <section key={g.group} className="thread-group" data-thread-group={g.group}>
              <h2 className="thread-group-label">
                <button type="button" className="thread-group-toggle" aria-expanded={open} onClick={() => setFolded((f) => (open ? [...f, g.group] : f.filter((x) => x !== g.group)))} data-thread-group-toggle={g.group}>
                  {g.group}
                  <Icon name="chevron-down" size={12} />
                </button>
              </h2>
              {open && (
                <ul>
                  {g.threads.map((t) => (
                    <ThreadRow key={t.id} t={t} active={t.id === current} onDelete={setDoomed} />
                  ))}
                </ul>
              )}
            </section>
          );
        })
      )}
      {doomed && (
        <Confirm
          title={`Delete “${doomed.title}”?`}
          action="Delete"
          onClose={() => setDoomed(null)}
          onConfirm={() => {
            deleteThread(doomed.id);
            setDoomed(null);
            if (doomed.id === current) navigate("/");
          }}
        >
          {isCloudMode() ? "The chat is permanently deleted from your OvertCMS Cloud history. Changes it made to the site stay." : "The chat is deleted from this computer. Changes it made to the site stay."}
        </Confirm>
      )}
    </nav>
  );
}

export function Sidebar({
  route,
  sites,
  open,
  onClose,
  onCollapse,
  onResizeStart,
  onResizeReset,
}: {
  route: Route;
  sites: SiteInfo[];
  open: boolean;
  onClose: () => void;
  onCollapse: () => void;
  onResizeStart?: (e: React.PointerEvent<HTMLDivElement>) => void;
  onResizeReset?: () => void;
}) {
  const s = useStore();
  const cloud = useCloud();
  const noCloudSite = isCloudMode() && !cloud.activeProject;
  useSyncExternalStore(subscribeKeys, keysVersion);
  const noAi = !activeConfig();
  return (
    <aside className={cx("sidebar", open && "open")} aria-label="Sidebar" data-sidebar="" data-tip-bounds="">
      <div className="sidebar-head" data-tauri-drag-region="deep">
        <button type="button" className="icon-btn" data-tip="Hide sidebar" data-tip-kbd="⌘\" aria-label="Hide sidebar" onClick={onCollapse} data-collapse-sidebar="">
          <Icon name="sidebar" size={16} />
        </button>
        <SiteSwitcher sites={sites} onPicked={onClose} />
      </div>
      <div className="sidebar-nav">
        {noCloudSite ? (
          <a href="/sites" className={cx("nav-row", route.name === "sites" && "on")} aria-current={route.name === "sites" ? "page" : undefined} onClick={follow} data-nav="sites">
            <Icon name="grid" size={16} />
            <span>All sites</span>
          </a>
        ) : (
          <>
            <a href="/" className="nav-row new-chat" onClick={follow} aria-current={route.name === "home" ? "page" : undefined} data-new-chat="">
              <Icon name="plus" size={16} />
              <span>New chat</span>
              <kbd>⌘N</kbd>
            </a>
            <a href="/media" className={cx("nav-row", route.name === "media" && "on")} aria-current={route.name === "media" ? "page" : undefined} onClick={follow} data-nav="media">
              <Icon name="media" size={16} />
              <span>Media</span>
            </a>
            <a href="/forms" className={cx("nav-row", route.name === "forms" && "on")} aria-current={route.name === "forms" ? "page" : undefined} onClick={follow} data-nav="forms">
              <Icon name="forms" size={16} />
              <span>Forms</span>
            </a>
            <a href="/settings" className={cx("nav-row", route.name === "settings" && "on")} aria-current={route.name === "settings" ? "page" : undefined} onClick={follow} data-nav="settings">
              <Icon name="settings" size={16} />
              <span>Settings</span>
              {noAi && <span className="nav-dot" data-tip="No AI model connected" data-settings-dot="" />}
              {noAi && <span className="sr-only">(no AI model connected)</span>}
            </a>
          </>
        )}
      </div>
      {!noCloudSite && <Threads site={s.slug} current={route.name === "chat" ? route.threadId : null} />}
      <div className="sidebar-foot">
        <SidebarUpdatePill />
        <AccountMenu />
      </div>
      {onResizeStart && (
        <div
          className="sidebar-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize sidebar"
          onPointerDown={onResizeStart}
          onDoubleClick={onResizeReset}
          data-sidebar-resizer=""
        />
      )}
    </aside>
  );
}

function SidebarUpdatePill() {
  const upd = useAppUpdate();
  const s = useStore();
  const [confirmBusy, setConfirmBusy] = useState<string | null>(null);
  if (!isDesktop()) return null;
  if (!["available", "downloading", "ready", "installing"].includes(upd.status)) return null;
  const ver = upd.version ? `v${upd.version}` : "";
  const label =
    upd.status === "downloading"
      ? `Downloading${typeof upd.percent === "number" ? ` ${upd.percent}%` : "…"}`
      : upd.status === "ready"
        ? "Restart to update"
        : upd.status === "installing"
          ? "Installing update…"
          : `Update ${ver}`.trim();
  const busy = upd.status === "downloading" || upd.status === "installing";
  const onClick = async () => {
    if (busy) return;
    try {
      if (upd.status === "available") {
        await downloadUpdate();
      } else if (upd.status === "ready") {
        await store.flush().catch(() => undefined);
        const res = await installUpdate(false);
        if (res.busy) {
          setConfirmBusy(res.message || "Work is still in progress. Restarting stops it immediately.");
        }
      }
    } catch (err) {
      s.toast(err instanceof Error ? err.message : "Could not update OvertCMS Studio.", "error");
    }
  };
  return (
    <>
      <button
        type="button"
        className={cx("update-pill", upd.status === "ready" && "ready")}
        disabled={busy}
        onClick={() => void onClick()}
        data-update-pill={upd.status}
      >
        <Icon name={upd.status === "ready" ? "refresh" : "download"} size={13} />
        <span className="ellipsis">{label}</span>
      </button>
      {confirmBusy && (
        <Confirm
          title="Restart to update?"
          action="Restart now"
          danger
          onClose={() => setConfirmBusy(null)}
          onConfirm={() => {
            setConfirmBusy(null);
            void installUpdate(true).catch((err) => s.toast(err instanceof Error ? err.message : "Could not update OvertCMS Studio.", "error"));
          }}
        >
          {confirmBusy}
        </Confirm>
      )}
    </>
  );
}
