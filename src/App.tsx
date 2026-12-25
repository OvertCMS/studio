/**
 * Studio: setup or sign-in first, then the app at the address the browser asked for (src/router.ts):
 * the sidebar (shell/Sidebar.tsx) beside one place: All sites (`/sites`, where Studio lands when
 * there is more than one site to choose from), the workspace (a new chat at `/`, a chat beside
 * the site's live canvas at `/chat/:id`) Media or Forms (`/forms/:slug`). Places other than the new chat load when first opened.
 * Settings (`/settings/:tab`) is a large dialog over the page it was opened on, which stays as it
 * was under it (src/router.ts). Step-up confirmations (StepUpModal), ⌘K, the shortcuts sheet, the
 * Publish dialog and toasts sit above everything.
 */
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { offerDemo, retireDemo } from "./ai/keys";
import { notifyThreadsChanged } from "./ai/threads";
import { Connect } from "./desktop/Connect";
import { canvasApi, onDesktopEvent, reloadCanvases } from "./desktop/browser";
import { desktop, isDesktop, isLocalCore, onShowConnect, startDesktop } from "./desktop/desktop";
import { useAppUpdate } from "./desktop/updates";
import { ApiError, auth, loadConfig, onSignedOut, type AuthResult, type AuthStatus } from "./lib/api";
import { CloudApiError, cloudAccessToken, cloudState, configureCloud, isCloudMode, loadCloudMe, loadCloudProjects, loadCloudStudioSites, onCloudSignedOut, pickInitialCloudStudioSite, refreshCloudSession, useCloud, type CloudStudioSite } from "./lib/cloud";
import { onKeyDown } from "./lib/shortcuts";
import { store, useStore } from "./lib/store";
import { applyTheme, asThemePair } from "./lib/theme";
import type { User } from "./lib/types";
import { follow, navigate, parse, settingsBackground, useRoute, type Route } from "./router";
import { openPublish } from "./shell/openPublish";
import { AcceptInvite, CloudNoProjects, CloudPrivatePreview, CloudSignIn, EnrollTotp, ForgotPassword, ResetPassword, Setup, SignIn, Unreachable } from "./shell/Auth";
import { bindCloudProjectTransport, clearCloudRuntime, hydrateCloudAccount } from "./shell/cloudSession";
import { CommandPalette, HelpSheet } from "./shell/Command";
import { NewSiteDialog } from "./shell/NewSite";
import { PublishDialog } from "./shell/Publish";
import { Sidebar } from "./shell/Sidebar";
import { useSplitOpen } from "./shell/split";
import { canCreateSites, preferSite, useActiveSite } from "./shell/site";
import { StepUpModal } from "./shell/StepUpModal";
import { Toasts } from "./shell/Toasts";
import { AccountSignInDialog, CloudSyncDialog } from "./desktop/CloudSync";
import { Empty, cx } from "./ui/controls";
import { Icon } from "./ui/Icon";
import { Tooltips } from "./ui/Tooltip";

const WorkspaceView = lazy(() => import("./ai/ui/WorkspaceView"));
const SitesPage = lazy(() => import("./pages/SitesPage"));
const MediaPage = lazy(() => import("./pages/MediaPage"));
const FormsPage = lazy(() => import("./pages/FormsPage"));
const SettingsPage = lazy(() => import("./pages/SettingsPage"));

type Phase =
  | { kind: "boot" }
  | { kind: "connect" }
  | { kind: "cloud-signin" }
  | { kind: "cloud-empty" }
  | { kind: "cloud-private-preview" }
  | { kind: "signin" }
  | { kind: "forgot" }
  | { kind: "reset"; token: string }
  | { kind: "invite"; token: string }
  | { kind: "setup"; token: boolean }
  | { kind: "enroll" }
  | { kind: "ready" }
  | { kind: "error"; message: string };

/** The active site's accent (STUDIO_THEME, else its canvas manifest's) on Studio's own surfaces. */
function useSiteAccent() {
  const s = useStore();
  useEffect(() => {
    applyTheme(asThemePair(s.config.theme) ?? asThemePair(s.manifest.theme) ?? null);
  }, [s.config.theme, s.manifest.theme]);
}

const Spinner = () => (
  <div className="loading" role="status" aria-label="Loading">
    <span className="spinner" />
  </div>
);

function NotFound() {
  return (
    <div className="page-center">
      <Empty
        icon="search"
        title="Page not found"
        action={
          <a className="btn btn-primary btn-md" href="/" onClick={follow}>
            New chat
          </a>
        }
      >
        Studio has nothing at <code className="mono">{location.pathname}</code>. Start a chat, or open a page of the site from ⌘K.
      </Empty>
    </div>
  );
}

/** An address of an earlier version: its site becomes the active one, then on to `/`. */
function Redirect({ to, site }: { to: string; site?: string }) {
  useEffect(() => {
    if (site) preferSite(site);
    navigate(to, { replace: true });
  }, [to, site]);
  return <Spinner />;
}

const COLLAPSED_KEY = "studio:sidebar";
const SIDEBAR_WIDTH_KEY = "studio:sidebar-width";
const SIDEBAR_DEFAULT = 220;
/** On a Mac the desktop app's traffic lights share the sidebar's head: it starts at the spec's widest (260). */
const sidebarDefault = () => (document.documentElement.classList.contains("desktop-mac") ? 260 : SIDEBAR_DEFAULT);
const SIDEBAR_MIN = 180;
const SIDEBAR_MAX = 380;
const SIDEBAR_COLLAPSE_AT = 135;

const readCollapsed = () => {
  try {
    return localStorage.getItem(COLLAPSED_KEY) === "hidden";
  } catch {
    return false;
  }
};

const readSidebarWidth = () => {
  try {
    const raw = Number(localStorage.getItem(SIDEBAR_WIDTH_KEY));
    if (Number.isFinite(raw) && raw >= SIDEBAR_MIN && raw <= SIDEBAR_MAX) return Math.round(raw);
  } catch {
    // Use default.
  }
  return sidebarDefault();
};

function useMedia(query: string) {
  const [matches, setMatches] = useState(() => typeof matchMedia === "function" && matchMedia(query).matches);
  useEffect(() => {
    const mq = matchMedia(query);
    const on = () => setMatches(mq.matches);
    on();
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, [query]);
  return matches;
}
/** Below 900px the sidebar slides over the page instead of sitting beside it. */
const useNarrow = () => useMedia("(max-width: 899px)");
/** From there to 1120px, the sidebar, the chat and the Canvas don't all fit comfortably. */
const useTight = () => useMedia("(min-width: 900px) and (max-width: 1119px)");

/** The address Studio was opened at, before sign-in or a project's binding changed it. */
const ARRIVAL = typeof location !== "undefined" ? location.pathname + location.search : "/";

/**
 * Opened at plain `/` with more than one site to choose from (Cloud projects, or this Core's sites),
 * Studio lands on All sites first. With one site, `/` is that site's new chat, as before.
 */
function useLanding(loaded: boolean, siteCount: number) {
  const done = useRef(false);
  useEffect(() => {
    if (done.current || !loaded) return;
    done.current = true;
    const choices = isCloudMode() ? cloudState().studioSites.length : siteCount;
    if (ARRIVAL === "/" && location.pathname === "/" && choices > 1) navigate("/sites", { replace: true });
  }, [loaded, siteCount]);
}

/** The page shown: the route, or with Settings open, the page under it. */
function pageUnder(route: Route): Route {
  if (route.name !== "settings") return route;
  const under = parse(settingsBackground().split("?")[0]!);
  return under.name === "settings" ? { name: "home" } : under;
}

function Shell() {
  const route = useRoute();
  const settingsOpen = route.name === "settings";
  // With Settings open, the page it was opened on stays mounted under it (chat and Canvas as they were).
  const view = pageUnder(route);
  const cloud = useCloud();
  const noCloudProject = isCloudMode() && !cloud.activeProject;
  // With every site in Trash, Trash still opens: it is where they come back from.
  const trashOnly = noCloudProject && route.name === "settings" && route.tab === "trash";
  useSiteAccent();
  const { sites, loaded } = useActiveSite();
  useLanding(loaded, sites.length);
  const narrow = useNarrow();
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [sidebarWidth, setSidebarWidth] = useState(readSidebarWidth);
  const [resizing, setResizing] = useState(false);
  const [drawer, setDrawer] = useState(false);
  // A tight window with chat and Canvas side by side: the sidebar steps aside on its own, so both
  // stay readable. ⌘\ or the button still shows (or hides) it, and that choice holds until the
  // window is roomy again; the remembered preference (`collapsed`) is left as it was.
  const tight = useTight();
  const splitOpen = useSplitOpen();
  const [tightChoice, setTightChoice] = useState<boolean | null>(null);
  useEffect(() => {
    if (!tight) setTightChoice(null);
  }, [tight]);
  const autoFold = !narrow && tight && splitOpen;
  const hidden = narrow ? !drawer : autoFold ? (tightChoice ?? true) : collapsed;
  const setDesktopCollapsed = useCallback((next: boolean) => {
    setCollapsed(next);
    try {
      localStorage.setItem(COLLAPSED_KEY, next ? "hidden" : "shown");
    } catch {
      // Not remembered.
    }
  }, []);
  const setHidden = useCallback(
    (next: boolean) => {
      if (narrow) setDrawer(!next);
      else if (autoFold) setTightChoice(next);
      else setDesktopCollapsed(next);
    },
    [narrow, autoFold, setDesktopCollapsed],
  );
  const toggle = useCallback(() => setHidden(!hidden), [setHidden, hidden]);

  const startSidebarResize = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (narrow || e.button !== 0) return;
      e.preventDefault();
      setResizing(true);
      let latestWidth = sidebarWidth;
      let autoCollapsed = false;

      const finish = () => {
        setResizing(false);
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
      };

      const onMove = (ev: PointerEvent) => {
        if (ev.clientX < SIDEBAR_COLLAPSE_AT) {
          autoCollapsed = true;
          setHidden(true);
          finish();
          return;
        }
        const clamped = Math.round(Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, ev.clientX)));
        latestWidth = clamped;
        setSidebarWidth(clamped);
      };

      const onUp = () => {
        finish();
        if (!autoCollapsed) {
          try {
            localStorage.setItem(SIDEBAR_WIDTH_KEY, String(latestWidth));
          } catch {
            // Not remembered.
          }
        }
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [narrow, sidebarWidth, setHidden],
  );

  const resetSidebarWidth = useCallback(() => {
    setSidebarWidth(sidebarDefault());
    try {
      localStorage.setItem(SIDEBAR_WIDTH_KEY, String(sidebarDefault()));
    } catch {
      // Not remembered.
    }
  }, []);
  // The slide-over closes on its own when the place changes.
  const path = view.name === "chat" ? `chat:${view.threadId}` : view.name;
  useEffect(() => setDrawer(false), [path]);
  // The preview opened on a new chat closes when the new chat is left (a later new chat starts calm).
  const was = useRef(view.name);
  useEffect(() => {
    if (was.current === "home" && view.name !== "home" && store.ui.preview) store.setUi({ preview: false });
    was.current = view.name;
  }, [view.name]);
  const s = useStore();
  // Surface once if a previous auto-update did not take effect after restart.
  const appUpdate = useAppUpdate();
  const warnedUpdate = useRef(false);
  useEffect(() => {
    if (warnedUpdate.current || appUpdate.status !== "error" || !appUpdate.message?.includes("was not applied")) return;
    warnedUpdate.current = true;
    store.toast(appUpdate.message, "error", { href: { label: "Releases", url: appUpdate.releasesUrl } });
  }, [appUpdate.status, appUpdate.message, appUpdate.releasesUrl]);
  useEffect(() => {
    const keys = (e: KeyboardEvent) => onKeyDown(e, { toggleSidebar: toggle, closeSidebar: () => setDrawer(false), sidebarOpen: narrow && drawer });
    window.addEventListener("keydown", keys);
    return () => window.removeEventListener("keydown", keys);
  }, [toggle, narrow, drawer]);

  // Native desktop application menu bar actions (src-tauri/src/menu.rs).
  useEffect(() => {
    if (!isDesktop()) return;
    return onDesktopEvent((ev) => {
      if (ev.type !== "menu-action") return;
      switch (ev.action) {
        case "new-chat":
          navigate("/");
          requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>("[data-prompt]")?.focus());
          break;
        case "new-site":
          // Where Studio cannot make one, the Sites page says why.
          if (canCreateSites()) store.setUi({ newSiteOpen: true });
          else navigate("/sites");
          break;
        case "open-media":
          navigate("/media");
          break;
        case "open-forms":
          navigate("/forms");
          break;
        case "open-sites":
          navigate("/sites");
          break;
        case "open-settings":
          if (!/^\/settings(\/|$)/.test(location.pathname)) navigate("/settings");
          break;
        case "open-publish":
          openPublish();
          break;
        case "command-palette":
          store.setUi({ commandOpen: !store.ui.commandOpen });
          break;
        case "toggle-sidebar":
          toggle();
          break;
        case "toggle-preview":
          // Beside an open chat, the chat itself shows or hides its Canvas (ai/ui/ChatPane.tsx).
          if (was.current === "home") store.setUi({ preview: !store.ui.preview });
          break;
        case "reload-preview":
          reloadCanvases();
          break;
        case "keyboard-shortcuts":
          store.setUi({ helpOpen: !store.ui.helpOpen });
          break;
      }
    });
  }, [toggle]);

  useEffect(() => {
    if (noCloudProject && route.name !== "sites" && !trashOnly) navigate("/sites", { replace: true });
  }, [noCloudProject, route.name, trashOnly]);

  let page: React.ReactNode;
  if (noCloudProject) {
    page = <SitesPage />;
  } else {
    switch (view.name) {
      // One element for both, so sending the first message keeps the canvas as it is.
      case "home":
        page = <WorkspaceView />;
        break;
      case "chat":
        page = <WorkspaceView threadId={view.threadId} />;
        break;
      case "sites":
        page = <SitesPage />;
        break;
      case "media":
        page = <MediaPage />;
        break;
      case "forms":
        page = <FormsPage slug={view.slug} />;
        break;
      case "redirect":
        page = <Redirect to={view.to} site={view.site} />;
        break;
      default:
        page = <NotFound />;
    }
  }
  return (
    <div
      className={cx("app", hidden && "sidebar-hidden", narrow && "narrow", resizing && "sidebar-resizing")}
      style={!narrow && !hidden ? ({ "--sidebar": `${sidebarWidth}px` } as React.CSSProperties) : undefined}
      data-route={view.name}
      data-settings-open={settingsOpen ? "" : undefined}
      data-sidebar-auto={autoFold && hidden ? "" : undefined}
    >
      <Sidebar
        route={view}
        sites={sites}
        open={!hidden}
        onClose={() => setDrawer(false)}
        onCollapse={toggle}
        onResizeStart={startSidebarResize}
        onResizeReset={resetSidebarWidth}
      />
      {narrow && drawer && <div className="scrim" onClick={() => setDrawer(false)} aria-hidden="true" />}
      <main className="app-main">
        {hidden && (
          <div className="float-actions">
            <button type="button" className="icon-btn" data-tip="Show sidebar" data-tip-kbd="⌘\" aria-label="Show sidebar" onClick={toggle} data-show-sidebar="">
              <Icon name="sidebar" size={16} />
            </button>
            {!noCloudProject && (
              <a href="/" className="icon-btn" data-tip="New chat" data-tip-kbd="⌘N" aria-label="New chat" onClick={follow} data-float-new-chat="">
                <Icon name="write" size={16} />
              </a>
            )}
          </div>
        )}
        <Suspense fallback={<Spinner />}>{page}</Suspense>
      </main>
      {route.name === "settings" && (!noCloudProject || trashOnly) && (
        <Suspense fallback={null}>
          <SettingsPage tab={route.tab} />
        </Suspense>
      )}
      <CommandPalette />
      <HelpSheet />
      <PublishDialog />
      {s.ui.newSiteOpen && <NewSiteDialog onClose={() => store.setUi({ newSiteOpen: false })} />}
      {isDesktop() && <CloudSyncDialog />}
      {isDesktop() && <AccountSignInDialog />}
      <Toasts />
      <Tooltips />
    </div>
  );
}

/** The page the address asks for before signing in (an invitation, a password reset...). */
function initialPhase(): Phase | null {
  const q = new URLSearchParams(location.search);
  const token = q.get("token") ?? "";
  if (location.pathname === "/accept-invite" && token) return { kind: "invite", token };
  if (location.pathname === "/reset-password" && token) return { kind: "reset", token };
  if (location.pathname === "/forgot-password") return { kind: "forgot" };
  return null;
}

const AUTH_PATHS = ["/accept-invite", "/reset-password", "/forgot-password"];

/** Leaves an auth page's address (and its token) once it has done its job; other addresses stay. */
function leaveAuthPage() {
  if (AUTH_PATHS.includes(location.pathname)) navigate("/", { replace: true });
}

export function App() {
  const [phase, setPhase] = useState<Phase>({ kind: "boot" });
  const s = useStore();
  // The site's name on the sign-in screens: the one last edited in this browser (not a secret).
  const [siteName] = useState(() => {
    try {
      return localStorage.getItem("studio:site-name") || "Studio";
    } catch {
      return "Studio";
    }
  });
  const [status, setStatus] = useState<AuthStatus | null>(null);

  // Whose site is open (the account, and in Cloud the project). Signing in as someone else starts over.
  const openedAs = useRef<string | null>(null);
  const as = useCallback((who: string) => {
    if (openedAs.current !== null && openedAs.current !== who) store.startOver();
    openedAs.current = who;
  }, []);

  const enter = useCallback(async (user?: User, res?: AuthResult) => {
    leaveAuthPage();
    if (res?.mfaEnrollmentRequired) {
      setPhase({ kind: "enroll" });
      return;
    }
    // Sign-in answers carry the user without its two-step state; /auth/me has it.
    store.user =
      user && user.mfaEnabled !== undefined
        ? user
        : await auth.me().then(
            (r) => r.user,
            (err: unknown) => {
              if (user) return user;
              throw err;
            },
          );
    if (!isCloudMode()) as(store.user.id);
    store.emit();
    setPhase({ kind: "ready" });
    // Signed in again after the session ended: the site that was open loads once more.
    if (store.slug && !store.ready) {
      void store.loadSites().catch(() => undefined);
      void store.openSite(store.slug);
    }
  }, [as]);

  const boot = useCallback(async () => {
    setPhase({ kind: "boot" });
    store.config = await loadConfig();
    // The desktop app: no connection yet means its first screen, where the person picks one.
    // When the built-in Core did not start, they see why instead.
    const coreError = store.config.desktop?.coreError;
    if ((await startDesktop(store.config)) && !store.config.desktop?.connection) {
      setPhase(coreError ? { kind: "error", message: coreError } : { kind: "connect" });
      return;
    }
    configureCloud(store.config.cloudApiUrl, store.config.cloudAppUrl);
    // The keyless demo exists only where Studio runs with STUDIO_DEMO=on; elsewhere a demo left on
    // by an earlier run in this browser is turned off, so it never shows in the model picker.
    if (store.config.demo) offerDemo();
    else retireDemo();
    store.emit();

    if (isCloudMode()) {
      if (!cloudAccessToken()) {
        const ok = await refreshCloudSession();
        if (!ok) {
          setPhase({ kind: "cloud-signin" });
          return;
        }
      }
      try {
        const [projects, studioSites] = await Promise.all([
          loadCloudProjects(),
          loadCloudStudioSites().catch(() => [] as CloudStudioSite[]),
          hydrateCloudAccount(),
          cloudState().user ? Promise.resolve(cloudState().user) : loadCloudMe().catch(() => null),
        ]);
        const picked = pickInitialCloudStudioSite(studioSites, projects);
        if (!picked || picked.project.status !== "running") {
          // Cloud users with 0 Studio sites yet (including headless-only accounts) land straight on
          // All sites (`/sites`) with the "New site" creation button instead of opening a headless project.
          navigate("/sites", { replace: true });
          setPhase({ kind: "ready" });
          return;
        }
        as(`${cloudState().user?.id ?? ""}:${picked.project.id}`);
        preferSite(picked.siteSlug);
        bindCloudProjectTransport(picked.project);
        notifyThreadsChanged();
        const me = await auth.me();
        await enter(me.user);
      } catch (err) {
        if (err instanceof CloudApiError && (err.code === "studio_private_preview" || err.code === "studio_disabled")) {
          setPhase({ kind: "cloud-private-preview" });
        } else if ((err instanceof ApiError || err instanceof CloudApiError) && (err.status === 401 || err.status === 403)) {
          setPhase({ kind: "cloud-signin" });
        } else {
          setPhase({ kind: "error", message: err instanceof Error ? err.message : "OvertCMS Cloud is not reachable." });
        }
      }
      return;
    }

    let st: AuthStatus;
    try {
      st = await auth.status();
      setStatus(st);
    } catch (err) {
      setPhase({ kind: "error", message: coreError ?? (err instanceof Error ? err.message : "OvertCMS is not reachable.") });
      return;
    }
    if (st.setupRequired) {
      setPhase({ kind: "setup", token: st.setupTokenRequired !== false });
      return;
    }
    const pre = initialPhase();
    if (pre && pre.kind !== "forgot") {
      setPhase(pre);
      return;
    }
    try {
      const me = await auth.me();
      await enter(me.user);
    } catch (err) {
      if (err instanceof ApiError && err.code === "mfa_enrollment_required") setPhase({ kind: "enroll" });
      else if (err instanceof ApiError && (err.status === 401 || err.status === 403)) setPhase(pre ?? { kind: "signin" });
      else setPhase({ kind: "error", message: err instanceof Error ? err.message : "OvertCMS is not reachable." });
    }
  }, [enter, as]);
  // Another project opened since signing in is the one to compare with.
  const openProject = isCloudMode() && phase.kind === "ready" ? cloudState().activeProjectId : null;
  useEffect(() => {
    if (openProject) openedAs.current = `${cloudState().user?.id ?? ""}:${openProject}`;
  }, [openProject]);

  /** "Try again": the built-in Core is started afresh first. If it still can't, boot shows the new reason. */
  const retry = async () => {
    if (isLocalCore() || store.config.desktop?.coreError) {
      setPhase({ kind: "boot" });
      await desktop.restartCore().catch(() => undefined);
    }
    await boot();
  };

  useEffect(() => {
    void boot();
    const offCore = onSignedOut(() => {
      store.ready = false;
      setPhase({ kind: isCloudMode() ? "cloud-signin" : "signin" });
    });
    const offCloud = onCloudSignedOut(() => {
      clearCloudRuntime();
      store.ready = false;
      setPhase({ kind: "cloud-signin" });
    });
    const offConnect = onShowConnect(() => setPhase({ kind: "connect" }));
    return () => {
      offCore();
      offCloud();
      offConnect();
    };
  }, [boot]);

  // Remember the site's name for the next sign-in screen; a Core that wants two-step sign-in first.
  useEffect(() => {
    if (!s.site?.name) return;
    try {
      localStorage.setItem("studio:site-name", s.site.name);
    } catch {
      // No storage: the sign-in screen says "Studio".
    }
  }, [s.site?.name]);
  useEffect(() => {
    if (phase.kind === "ready" && s.loadError && /enrol|2fa|mfa/i.test(s.loadError)) setPhase({ kind: "enroll" });
  }, [phase.kind, s.loadError]);

  // Native macOS browser views sit above the main webview; hide/reset them whenever Studio is not
  // showing the workspace so they can never float over sign-in, connection, or error screens.
  useEffect(() => {
    if (!isDesktop() || phase.kind === "ready") return;
    if (phase.kind === "connect" || phase.kind === "signin" || phase.kind === "cloud-signin" || phase.kind === "error") {
      void canvasApi.reset().catch(() => undefined);
    } else {
      void canvasApi.hideAll().catch(() => undefined);
    }
  }, [phase.kind]);

  // In the desktop app the screens before Studio opens offer the connections screen too.
  const onSwitch = isDesktop() ? () => setPhase({ kind: "connect" }) : undefined;
  let body: React.ReactNode;
  switch (phase.kind) {
    case "boot":
      body = <Spinner />;
      break;
    case "connect":
      body = <Connect />;
      break;
    case "cloud-signin":
      body = <CloudSignIn onDone={() => void boot()} onSwitch={onSwitch} />;
      break;
    case "cloud-empty":
      body = <CloudNoProjects onRetry={() => void boot()} onSignedOut={() => setPhase({ kind: "cloud-signin" })} />;
      break;
    case "cloud-private-preview":
      body = <CloudPrivatePreview onSignedOut={() => setPhase({ kind: "cloud-signin" })} />;
      break;
    case "signin":
      body = <SignIn siteName={siteName} status={status} onDone={(user, res) => void enter(user, res)} onForgot={() => setPhase({ kind: "forgot" })} onSwitch={onSwitch} />;
      break;
    case "forgot":
      body = (
        <ForgotPassword
          siteName={siteName}
          onBack={() => {
            leaveAuthPage();
            setPhase({ kind: "signin" });
          }}
        />
      );
      break;
    case "reset":
      body = (
        <ResetPassword
          siteName={siteName}
          token={phase.token}
          onDone={() => {
            leaveAuthPage();
            setPhase({ kind: "signin" });
          }}
        />
      );
      break;
    case "invite":
      body = <AcceptInvite siteName={siteName} token={phase.token} onDone={(user, res) => void enter(user, res)} />;
      break;
    case "setup":
      body = <Setup siteName={siteName} tokenRequired={phase.token} onDone={(user) => void enter(user)} />;
      break;
    case "enroll":
      body = <EnrollTotp siteName={siteName} onDone={() => void enter()} />;
      break;
    case "error":
      body = <Unreachable message={phase.message} local={isLocalCore() || Boolean(store.config.desktop?.coreError)} onRetry={() => void retry()} onSwitch={onSwitch} />;
      break;
    case "ready":
      body = <Shell />;
      break;
  }
  return (
    <>
      {/* The desktop app's window has no title bar: the empty top of these screens moves it. */}
      {isDesktop() && phase.kind !== "ready" && <div className="desktop-drag" data-tauri-drag-region="" aria-hidden="true" />}
      {body}
      {phase.kind === "ready" && <StepUpModal />}
    </>
  );
}
