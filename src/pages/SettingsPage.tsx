/**
 * Settings, a large dialog over the page it was opened on (⌘, or the account menu):
 * "Settings" and × in its head; a search field and the tabs on the left, in groups split by
 * inset hairlines (the site's, Domains among them; AI; the workspace's), a link to the developer
 * docs pinned at its foot; the open tab beside them, scrolling on its own. Its address is
 * `/settings/:tab`, so every tab deep-links; moving between tabs replaces the address, and ×, Esc,
 * a click outside or Back close it, back to the page as it was (src/router.ts). Its backdrop is a
 * `.modal-backdrop`, so the desktop Canvas's native views hide under it (ai/ui/NativeCanvas.tsx).
 * Each tab shows only to accounts that can act on it (lib/surfaces.ts); tabs of earlier versions
 * land on their section.
 */
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { isLocalCore } from "../desktop/desktop";
import { useStore } from "../lib/store";
import { useLeaveGuard } from "../lib/unsaved";
import { isCloudMode, useCloud } from "../lib/cloud";
import { SETTINGS_ALIASES, aiSettingsFor, globalSettingsFor, isSiteSetting, searchSettings, settingsWithoutSite, siteSettingsFor, type Surface } from "../lib/surfaces";
import { closeSettings, follow, navigate } from "../router";
import { DOCS_URL } from "../shell/Account";
import { Button, Empty, cx, useDismiss, useFocusTrap } from "../ui/controls";
import { Icon } from "../ui/Icon";
import { AccountSettings } from "./settings/AccountSecurity";
import { AuditSettings } from "./settings/Audit";
import { Confirm, Loading } from "./settings/kit";
import { SystemSettings } from "./settings/System";
import { TeamSettings } from "./settings/Team";
import { TrashSettings } from "./settings/Trash";
import { SiteSettingsSection } from "./SiteSettingsPage";
import "../styles/pages.css";

const AiSettings = lazy(() => import("../ai/ui/KeySetupModal").then((m) => ({ default: m.AiSettings })));

/** Scrolls the open tab to a section once it has rendered (sections load their data first). */
function scrollToSection(section: string) {
  let tries = 0;
  const find = () => {
    const el = document.querySelector(`.settings-main [data-set-section="${section}"]`);
    if (el) el.scrollIntoView({ block: "start" });
    else if (tries++ < 40) setTimeout(find, 100);
  };
  find();
}

export default function SettingsPage({ tab }: { tab: string | null }) {
  const s = useStore();
  const localCore = isLocalCore();
  const [q, setQ] = useState("");
  const cloud = useCloud();
  const noSite = isCloudMode() && !cloud.activeProject;
  const site = noSite ? [] : siteSettingsFor(s.user, localCore);
  const ai = noSite ? [] : aiSettingsFor(s.user);
  const workspace = noSite ? settingsWithoutSite() : globalSettingsFor(s.user, localCore);
  const all = [...site, ...ai, ...workspace];
  const box = useRef<HTMLDivElement>(null);
  const alias = tab ? SETTINGS_ALIASES[tab] : undefined;
  const wanted = alias?.tab ?? tab;
  // No tab named: General site settings first, else the first available tab.
  const current = all.find((t) => t.id === wanted) ?? site.find((t) => t.id === "site") ?? all[0];
  useEffect(() => {
    if (current && tab !== current.id) navigate(`/settings/${current.id}`, { replace: true });
  }, [tab, current]);
  // An address of an earlier version's tab: show its section once it is there.
  useEffect(() => {
    if (alias && current?.id === alias.tab) scrollToSection(alias.section);
  }, [alias, current?.id]);
  // On a narrow window the list of tabs scrolls: the open one stays in sight.
  useEffect(() => void box.current?.querySelector(".set-nav-link.on")?.scrollIntoView({ block: "nearest" }), [current?.id]);
  const results = q.trim() ? searchSettings(q, all) : null;
  const [leave, setLeave] = useState<{ go: () => void } | null>(null);
  useLeaveGuard((go) => setLeave({ go }));
  const search = useRef<HTMLInputElement>(null);
  useFocusTrap(box);
  // Opened, the search field has the focus: ⌘, then typing finds a setting.
  useEffect(() => search.current?.focus({ preventScroll: true }), []);
  // Esc clears a search first, then closes. A dialog or menu opened over Settings closes before it.
  useDismiss(null, () => (q ? setQ("") : closeSettings()));
  // A click outside closes it; a drag that only ends outside (selecting text) does not.
  const downOutside = useRef(false);
  return createPortal(
    <div
      className="modal-backdrop settings-backdrop"
      onPointerDown={(e) => {
        downOutside.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (downOutside.current && e.target === e.currentTarget) closeSettings();
        downOutside.current = false;
      }}
    >
      <div ref={box} className="modal settings-modal" role="dialog" aria-modal="true" aria-labelledby="settings-title" data-page="settings" data-tab={current?.id ?? ""}>
        <header className="modal-head settings-head">
          <h2 id="settings-title">Settings</h2>
          <Button kind="quiet" size="sm" icon="x" title="Close" onClick={closeSettings} data-settings-close="" />
        </header>
        <div className="settings-frame">
          <nav className="set-nav" aria-label="Settings">
            <label className="set-search">
              <Icon name="search" size={14} />
              <input
                type="search"
                value={q}
                placeholder="Search"
                aria-label="Search settings"
                ref={search}
                onChange={(e) => setQ(e.target.value)}
                data-settings-search=""
              />
            </label>
            {results ? (
              results.length ? (
                <ul className="set-nav-list" data-settings-results={results.length}>
                  {results.map((r) => (
                    <li key={`${r.tab.id}:${r.section ?? ""}`}>
                      <a
                        href={`/settings/${r.tab.id}`}
                        className={cx("set-nav-link", !r.section && r.tab.id === current?.id && "on")}
                        onClick={(e) => {
                          follow(e);
                          if (r.section) scrollToSection(r.section);
                        }}
                        data-settings-result={r.section ?? r.tab.id}
                      >
                        <Icon name={r.tab.icon} size={16} />
                        <span>{r.title}</span>
                        {r.section && <small className="set-nav-in">{r.tab.label}</small>}
                      </a>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="set-nav-none">No settings match</p>
              )
            ) : (
              [site, ai, workspace]
                .filter((g) => g.length > 0)
                .map((g, i) => (
                  <ul key={i} className="set-nav-list" aria-label={i === 0 ? (s.site?.name ? `Site · ${s.site.name}` : "Site") : undefined}>
                    {g.map((t: Surface) => (
                      <li key={t.id}>
                        <a
                          href={`/settings/${t.id}`}
                          className={cx("set-nav-link", t.id === current?.id && "on")}
                          aria-current={t.id === current?.id ? "page" : undefined}
                          onClick={follow}
                          data-settings-tab={t.id}
                        >
                          <Icon name={t.icon} size={16} />
                          <span>{t.label}</span>
                        </a>
                      </li>
                    ))}
                  </ul>
                ))
            )}
            <a className="set-nav-foot" href={DOCS_URL} target="_blank" rel="noreferrer" data-settings-docs="">
              <span>Developer docs</span>
              <Icon name="external" size={14} />
            </a>
          </nav>
          <div className="settings-main" key={current?.id ?? "none"}>
            {!current ? (
              <div className="page-center">
                <Empty icon="lock" title="No settings for your role" />
              </div>
            ) : isSiteSetting(current.id) ? (
              <SiteSettingsSection id={current.id} />
            ) : (
              <div className="set-page" data-workspace-settings={current.id}>
                <header className="set-page-head">
                  <h2>{current.label}</h2>
                </header>
                {current.id === "ai" && (
                  <Suspense fallback={<Loading />}>
                    <AiSettings />
                  </Suspense>
                )}
                {current.id === "team" && <TeamSettings />}
                {current.id === "audit" && (
                  <div className="set-body">
                    {s.allows("audit.read") && <AuditSettings />}
                    {s.allows("system.read") && <SystemSettings />}
                  </div>
                )}
                {current.id === "trash" && <TrashSettings />}
                {current.id === "account" && <AccountSettings />}
              </div>
            )}
          </div>
        </div>
      </div>
      {leave && (
        <Confirm
          title="Discard unsaved changes?"
          action="Discard"
          onClose={() => setLeave(null)}
          onConfirm={() => {
            setLeave(null);
            leave.go();
          }}
        >
          What you changed on this tab has not been saved.
        </Confirm>
      )}
    </div>,
    document.body,
  );
}
