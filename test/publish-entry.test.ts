/** Every way to publish opens the right dialog, and nothing says a site is online when it is not. */
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const where = vi.hoisted(() => ({ cloud: null as object | null, localCore: false }));
vi.mock("../src/desktop/desktop", async (orig) => ({ ...(await orig<object>()), desktopInfo: () => ({ cloud: where.cloud }), isLocalCore: () => where.localCore, isDesktop: () => where.localCore }));
// Rendered to a string: every store as it is, without subscribing.
vi.mock("react", async (orig) => ({ ...(await orig<object>()), useSyncExternalStore: (_subscribe: unknown, get: () => unknown) => get() }));
vi.mock("react-dom", async (orig) => ({ ...(await orig<object>()), createPortal: (node: unknown) => node }));
vi.mock("../src/lib/store", async (orig) => {
  const real = await orig<typeof import("../src/lib/store")>();
  return { ...real, useStore: () => real.store };
});
import { syncTitle } from "../src/desktop/CloudSync";
import { CloudPill } from "../src/desktop/CloudPill";
import { ChangesView } from "../src/ai/ui/Changes";
import { PublishPill } from "../src/ai/ui/PreviewBrowser";
import { configureCloud, cloudState, setActiveCloudProject, type CloudProject, type CloudStudioSite } from "../src/lib/cloud";
import { onKeyDown } from "../src/lib/shortcuts";
import { Store, store, type Entry, type PublishItem, type PublishResult } from "../src/lib/store";
import { linkSite, linkStore, onSyncStatus, refreshPublishedSites, refreshSyncStatus, type CloudLinkRecord } from "../src/lib/sync/engine";
import type { SiteInfo } from "../src/lib/types";
import { isCloudRebuildNeeded, markCloudRebuildNeeded, onWorkspaceRevert, resetWorkspacePreview, setWorkspacePreviewStatus, workspaceApi, workspacePreviewState } from "../src/lib/workspace";
import { offer, QueueResultView } from "../src/pages/PublishQueue";
import { commands } from "../src/shell/Command";
import { openPublish } from "../src/shell/openPublish";
import { PublishDialog } from "../src/shell/Publish";
import SitesPage from "../src/pages/SitesPage";
import { Sidebar } from "../src/shell/Sidebar";
import { siteState } from "../src/shell/site";

const cloud = { apiUrl: "https://cloud.example", appUrl: "https://app.example", connected: true };
beforeEach(() => {
  where.cloud = null;
  where.localCore = false;
  store.setUi({ publishOpen: false, cloudSyncOpen: false });
  vi.stubGlobal("document", { querySelector: () => null });
});
afterEach(() => vi.unstubAllGlobals());

const opened = () => ({ queue: store.ui.publishOpen, cloud: store.ui.cloudSyncOpen });

describe("opening Publish", () => {
  it("is the Cloud dialog for a site on this computer, and the queue elsewhere", () => {
    openPublish();
    expect(opened()).toEqual({ queue: true, cloud: false });
    store.setUi({ publishOpen: false });
    Object.assign(where, { cloud, localCore: true });
    openPublish();
    expect(opened()).toEqual({ queue: false, cloud: true });
  });

  it("⌘P and ⌘K do the same", () => {
    Object.assign(where, { cloud, localCore: true });
    vi.stubGlobal("navigator", { platform: "MacIntel", userAgent: "Mac" });
    onKeyDown({ key: "p", code: "KeyP", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false, defaultPrevented: false, target: null, preventDefault: () => undefined } as unknown as KeyboardEvent, { toggleSidebar: () => undefined, closeSidebar: () => undefined, sidebarOpen: false });
    expect(opened()).toEqual({ queue: false, cloud: true });
    store.setUi({ cloudSyncOpen: false });
    commands().find((c) => c.id === "publish")!.run();
    expect(opened()).toEqual({ queue: false, cloud: true });
  });

  it("no other place opens the queue on its own", () => {
    for (const f of ["src/App.tsx", "src/lib/shortcuts.ts", "src/shell/Command.tsx", "src/ai/ui/ChatPane.tsx", "src/ai/ui/Changes.tsx"]) expect(readFileSync(f, "utf8"), f).not.toMatch(/publishOpen: true/);
  });
});

describe("a page that was taken down", () => {
  const entry = (id: string, over: Partial<Entry> = {}): Entry => ({ id, postType: "pages", singleton: false, slug: id, status: "draft", version: 1, data: { title: id }, synced: { title: id }, syncedSlug: id, published: null, createdAt: "", updatedAt: "", rev: 0, removed: false, ...over });
  const down = entry("down", { publishedAt: "2026-01-01T00:00:00Z" });
  const live = (id: string, title: string) => entry(id, { status: "published", publishedAt: "2026-01-01T00:00:00Z", publishedSlug: id, published: { title }, data: { title: `${title} edited` } });

  it("is listed, but is no change waiting to go live", () => {
    const s = new Store();
    for (const e of [entry("fresh"), down, live("about", "About")]) s.entries.set(e.id, e);
    expect(s.pending.map((i) => [i.entry.id, Boolean(i.takenDown)])).toEqual([["fresh", false], ["down", true], ["about", false]]);
    expect(s.changes.map((i) => i.entry.id)).toEqual(["fresh", "about"]);
  });

  it("goes live again only when it is named, however often the rest is published", async () => {
    const s = new Store();
    s.user = { id: "u", email: "u@example.com", role: "owner" };
    const sent: string[] = [];
    // Refused on purpose: what matters is what was sent.
    const { api } = s as unknown as { api: { content: object } };
    Object.assign(s, { api: { ...api, content: { ...api.content, publish: async (_type: string, id: string) => (sent.push(id), Promise.reject(new Error("no"))) } } });
    for (const e of [entry("fresh"), down]) s.entries.set(e.id, e);
    await s.publish();
    await s.publish();
    expect(new Set(sent)).toEqual(new Set(["fresh"]));
    await s.publish(new Set(["down"]));
    expect(sent.at(-1)).toBe("down");
  });

  it("starts unticked in the queue, each time, and is unticked when it is taken down with the queue open", () => {
    const item = (id: string, takenDown?: boolean): PublishItem => ({ entry: entry(id), kind: "new", ...(takenDown ? { takenDown } : {}) });
    for (let time = 0; time < 3; time++) expect([...offer(new Set(), new Map(), [item("a"), item("down", true)])]).toEqual(["a"]);
    const seen = new Map<string, boolean>();
    let chosen = offer(new Set(), seen, [item("a"), item("b")]);
    chosen.delete("a");
    chosen = offer(chosen, seen, [item("a"), item("b", true), item("c")]);
    expect([...chosen], "a stays unticked, b was taken down, c is new").toEqual(["c"]);
    chosen.add("b");
    expect([...offer(chosen, seen, [item("a"), item("b", true), item("c")])].sort(), "ticked by the person").toEqual(["b", "c"]);
    // Published again, and taken down once more.
    offer(chosen, seen, [item("a"), item("c")]);
    expect([...offer(chosen, seen, [item("a"), item("b", true), item("c")])]).toEqual(["c"]);
  });
});

describe("what is said about being online", () => {
  const result = { published: [{ id: "e1" }], deleted: [], failed: [] } as unknown as PublishResult;
  const text = () => renderToStaticMarkup(createElement(QueueResultView, { result }));

  it("publishing on this computer never claims the site went live", () => {
    where.localCore = true;
    expect(text()).toMatch(/on this computer/);
    expect(text()).toMatch(/Nothing went online/);
    expect(text()).not.toMatch(/ live in OvertCMS| are live/);
    where.localCore = false;
    expect(text()).toMatch(/live in OvertCMS/);
  });

  it("a site is Live once it was published, not because an address was typed", async () => {
    Object.assign(where, { cloud, localCore: true });
    const site = { slug: "shop", name: "Shop", baseUrl: "https://shop.example" } as SiteInfo;
    const s = { slug: "other", ready: true, changes: [] } as unknown as typeof store;
    expect(siteState(site, s)).toEqual({ tone: "none", text: "Not published yet" });
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ link: null, published: { shop: "https://shop.example" } }), { headers: { "Content-Type": "application/json" } }));
    await linkStore.get();
    expect(siteState(site, s)).toEqual({ tone: "live", text: "Live" });
  });

  describe("every site on this computer", () => {
    const names: Record<string, string> = { shop: "Shop", blog: "Blog", open: "Open" };
    let online: Record<string, string | null>;
    const answer = () => Promise.resolve(new Response(JSON.stringify({ link: null, published: online }), { headers: { "Content-Type": "application/json" } }));
    beforeEach(() => {
      Object.assign(where, { cloud, localCore: true });
      online = { shop: "https://shop.example", blog: null };
      vi.stubGlobal("fetch", answer);
      vi.stubGlobal("location", { pathname: "/sites", search: "" });
      store.sites = Object.entries(names).map(([slug, name]) => ({ slug, name }) as SiteInfo);
      store.sitesLoaded = true;
      store.slug = "open";
    });
    afterEach(() => {
      Object.assign(store, { sites: [], sitesLoaded: false, slug: null });
    });
    const cards = () => Object.fromEntries([...renderToStaticMarkup(createElement(SitesPage)).matchAll(/data-site-card="(\w+)".*?site-card-host[^>]*>([^<]*)<.*?data-site-card-state="(\w+)"[^>]*>([^<]*)</g)].map((m) => [m[1], m.slice(2)]));
    const switcher = (slug: string) => {
      store.slug = slug;
      return /data-site-state="(\w+)"/.exec(renderToStaticMarkup(createElement(Sidebar, { route: { name: "sites" }, sites: store.sites, open: true, onClose: () => undefined, onCollapse: () => undefined })))?.[1];
    };

    it("shows whether it is online on All sites and in the switcher, not only the open one", async () => {
      await refreshPublishedSites();
      expect(cards()).toEqual({ shop: ["shop.example", "live", "Live"], blog: ["blog", "live", "Live"], open: ["open", "none", "Not published yet"] });
      expect(["shop", "blog", "open"].map(switcher)).toEqual(["live", "live", "none"]);
    });

    it("follows a publish and an unlink at once, and tells whoever is showing it", async () => {
      await refreshPublishedSites();
      const drawn = vi.fn();
      const stop = onSyncStatus(drawn);
      online = { ...online, open: "https://open.example" };
      await linkStore.save({} as CloudLinkRecord, "open");
      expect(cards().open).toEqual(["open.example", "live", "Live"]);
      expect(drawn).toHaveBeenCalledTimes(1);
      online = { blog: null };
      await linkStore.remove("shop");
      expect([cards().shop, cards().open].map((c) => c![2])).toEqual(["Not published yet", "Not published yet"]);
      expect(drawn).toHaveBeenCalledTimes(2);
      await refreshPublishedSites();
      expect(drawn, "nothing changed").toHaveBeenCalledTimes(2);
      stop();
    });

    it("an answer from before a publish does not undo it", async () => {
      const late: ((r: Response) => void)[] = [];
      const old = await answer();
      vi.stubGlobal("fetch", (url: string) => (url.endsWith("/published-sites") ? new Promise((r) => late.push(r)) : answer()));
      const asked = refreshPublishedSites();
      online = { ...online, open: "https://open.example" };
      await linkStore.save({} as CloudLinkRecord, "open");
      late[0]!(old);
      await asked;
      expect(cards().open![2]).toBe("Live");
    });

    it("stays Live while drafts wait to follow", async () => {
      await refreshPublishedSites();
      const s = (slug: string) => ({ slug, ready: true, changes: [{}, {}] }) as unknown as typeof store;
      expect(siteState(store.sites[0]!, s("shop"))).toEqual({ tone: "live", text: "Live, 2 drafts" });
      expect(siteState(store.sites[2]!, s("open"))).toEqual({ tone: "draft", text: "2 drafts" });
    });
  });

  it("a stopped publish says what is known", () => {
    const base = { pushed: [], pulled: [], failed: [] };
    expect(syncTitle({ ...base, cancelled: true })).toBe("Stopped");
    expect(syncTitle({ ...base, cancelled: true, maybeLive: true })).toBe("It may be live");
    expect(syncTitle({ ...base, conflicts: ["Home"], publishError: "x" })).toBe("Not published");
    expect(syncTitle({ ...base, liveUrl: "https://live.example" })).toBe("Site is live");
  });
});

describe("⌘K settings", () => {
  it("leaves out the tabs Settings hides on this computer", () => {
    store.user = { id: "u", email: "a@example.com", role: "owner" } as typeof store.user;
    const tabs = () => commands().map((c) => c.id);
    expect(tabs()).toContain("settings:team");
    where.localCore = true;
    expect(tabs()).not.toContain("settings:team");
    expect(tabs()).not.toContain("settings:audit");
  });
});

it("removing an environment variable asks first", () => {
  const src = readFileSync("src/pages/settings/EnvVars.tsx", "utf8");
  expect(src).toMatch(/onSelect: \(\) => setRemoving\(v\.key\)/);
  expect(src).not.toMatch(/(onClick=\{|onSelect: )\(\) => void remove\(/);
});

describe("wsPreview siteKey gating", () => {
  afterEach(() => {
    resetWorkspacePreview();
    configureCloud("", "https://app.overtcms.com");
    setActiveCloudProject(null);
    store.slug = null;
    store.ready = false;
    store.user = null;
    store.config = {};
    store.entries.clear();
  });

  it("ignores stale wsPreview state from a different local site in CloudPill, ChangesView, PublishPill, and PublishDialog", async () => {
    vi.stubGlobal("HTMLElement", class {});
    Object.assign(where, { cloud, localCore: true });
    store.slug = "alpha";
    store.ready = true;
    store.user = { id: "u1", email: "owner@example.com", role: "owner" };
    store.config = { workspaceEnabled: true };
    store.setUi({ publishOpen: true });

    // Stale workspace preview belonging to beta (not alpha).
    setWorkspacePreviewStatus("local:beta", { previewUrl: "http://127.0.0.1:4321", liveUrl: "https://beta.example", published: true, hasUnpublishedCode: true, changedFiles: ["src/pages/index.astro"] });

    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ link: { projectId: "p1", siteSlug: "alpha", siteName: "Alpha", liveUrl: "https://alpha.example", lastPublishAt: "2026-01-01T00:00:00Z" }, published: {} }), { headers: { "Content-Type": "application/json" } }));
    await linkSite("alpha", { origin: "new", projectId: "p1", projectName: "Proj", siteSlug: "alpha", siteName: "Alpha", liveUrl: "https://alpha.example" });
    await refreshSyncStatus();

    const pillHtml = renderToStaticMarkup(createElement(CloudPill));
    expect(pillHtml).not.toContain("pill-count");

    const changesHtml = renderToStaticMarkup(createElement(ChangesView, { rt: null, onShow: () => undefined, entryId: null }));
    expect(changesHtml).toContain("Everything is live");
    expect(changesHtml).not.toContain("Site design");

    const pubPillHtml = renderToStaticMarkup(createElement(PublishPill));
    expect(pubPillHtml).toContain('data-publish-pill="live"');

    const dialogHtml = renderToStaticMarkup(createElement(PublishDialog));
    expect(dialogHtml).toContain("Nothing is waiting to be published");
    expect(dialogHtml).not.toContain("data-publish-code-list");

    // Matching siteKey enables local code changes.
    setWorkspacePreviewStatus("local:alpha", { previewUrl: "http://127.0.0.1:4322", liveUrl: "https://alpha.example", published: true, hasUnpublishedCode: true, changedFiles: ["src/pages/index.astro"] });
    expect(renderToStaticMarkup(createElement(CloudPill))).toMatch(/pill-count num">1</);
    expect(renderToStaticMarkup(createElement(ChangesView, { rt: null, onShow: () => undefined, entryId: null }))).toContain("Site design");
    expect(renderToStaticMarkup(createElement(PublishPill))).toContain('data-publish-pill="drafts"');
    expect(renderToStaticMarkup(createElement(PublishDialog))).toContain("Site design");
  });
});

describe("Sidebar active Cloud row state", () => {
  afterEach(() => {
    configureCloud("", "https://app.overtcms.com");
    setActiveCloudProject(null);
    cloudState().projects = [];
    cloudState().studioSites = [];
    store.slug = null;
    store.ready = false;
    store.entries.clear();
  });

  it("uses siteState(cur, s) for the active Cloud switcher row so draft dots match", () => {
    configureCloud("https://api.overtcms.com", "https://app.overtcms.com");
    cloudState().studioSites = [
      {
        key: "p1:default",
        projectId: "p1",
        projectName: "Alpha",
        projectSlug: "alpha",
        siteSlug: "default",
        name: "Alpha",
        status: "running",
        primaryDomain: "alpha.overtcms.app",
        adminUrl: "https://alpha.overtcms.app/admin",
        deliveryUrl: "https://alpha.overtcms.app/delivery/v1",
        retention: { planTier: "starter", retentionDays: 30, maxThreads: 50 },
      } satisfies CloudStudioSite,
    ];
    setActiveCloudProject("p1");
    store.slug = "default";
    store.ready = true;
    store.entries.set("e1", {
      id: "e1",
      postType: "pages",
      singleton: false,
      slug: "home",
      status: "draft",
      version: 1,
      data: { title: "Home" },
      synced: { title: "Home" },
      syncedSlug: "home",
      published: null,
      createdAt: "",
      updatedAt: "",
      rev: 0,
      removed: false,
    });
    const sites = [{ slug: "default", name: "Alpha" } as SiteInfo];
    expect(siteState(sites[0]!, store)).toEqual({ tone: "draft", text: "1 draft" });
    const html = renderToStaticMarkup(createElement(Sidebar, { route: { name: "sites" }, sites, open: true, onClose: () => undefined, onCollapse: () => undefined }));
    expect(html).toContain('data-site-state="draft"');
  });
});

describe("Cloud rebuild-needed tracking and workspace revert", () => {
  afterEach(() => {
    resetWorkspacePreview();
    configureCloud("", "https://app.overtcms.com");
    setActiveCloudProject(null);
    cloudState().projects = [];
    cloudState().studioSites = [];
    store.slug = null;
    store.ready = false;
    store.user = null;
    store.config = {};
    store.setUi({ publishOpen: false });
  });

  it("tracks needsRebuild per ${projectId}:${siteSlug} before PreviewBrowser mounts, survives site switches without leaking, and clears on publish build", async () => {
    vi.stubGlobal("HTMLElement", class {});
    configureCloud("https://api.overtcms.com", "https://app.overtcms.com");
    const proj: CloudProject = {
      id: "p1",
      orgId: "o1",
      orgName: "Org",
      planTier: "starter",
      name: "Proj",
      slug: "proj",
      status: "running",
      primaryDomain: "proj.overtcms.app",
      adminUrl: "https://proj.overtcms.app/admin",
      deliveryUrl: "https://proj.overtcms.app/delivery/v1",
      liveSiteUrl: "https://proj.overtcms.app",
      retention: { planTier: "starter", retentionDays: 30, maxThreads: 50 },
    };
    cloudState().projects = [proj];
    cloudState().studioSites = [
      {
        key: "p1:default",
        projectId: "p1",
        projectName: "Proj",
        projectSlug: "proj",
        siteSlug: "default",
        name: "Default",
        status: "running",
        primaryDomain: "proj.overtcms.app",
        adminUrl: "https://proj.overtcms.app/admin",
        deliveryUrl: "https://proj.overtcms.app/delivery/v1",
        liveSiteUrl: "https://proj.overtcms.app",
        retention: { planTier: "starter", retentionDays: 30, maxThreads: 50 },
      },
      {
        key: "p1:blog",
        projectId: "p1",
        projectName: "Proj",
        projectSlug: "proj",
        siteSlug: "blog",
        name: "Blog",
        status: "running",
        primaryDomain: "proj.overtcms.app",
        adminUrl: "https://proj.overtcms.app/admin",
        deliveryUrl: "https://proj.overtcms.app/delivery/v1",
        retention: { planTier: "starter", retentionDays: 30, maxThreads: 50 },
      },
    ];
    setActiveCloudProject("p1");
    store.user = { id: "u1", email: "owner@example.com", role: "owner" };
    store.ready = true;
    store.slug = "default";

    // Unpublished secondary site does NOT get flagged.
    expect(markCloudRebuildNeeded("blog")).toBe(false);
    expect(isCloudRebuildNeeded(workspacePreviewState(), "blog")).toBe(false);

    // Published default site gets flagged even before PreviewBrowser mounts (siteKey === null).
    expect(workspacePreviewState().siteKey).toBeNull();
    expect(markCloudRebuildNeeded("default")).toBe(true);
    expect(isCloudRebuildNeeded(workspacePreviewState(), "default")).toBe(true);

    // Surfaced in PublishPill and PublishDialog.
    expect(renderToStaticMarkup(createElement(PublishPill))).toContain('data-publish-pill="rebuild"');
    store.setUi({ publishOpen: true });
    const dlg = renderToStaticMarkup(createElement(PublishDialog));
    expect(dlg).toContain("data-publish-rebuild-row");
    expect(dlg).toContain("Publish 1 change live");

    // Switching to another site resets preview without leaking or dropping default's flag.
    store.slug = "blog";
    resetWorkspacePreview();
    expect(isCloudRebuildNeeded(workspacePreviewState(), "blog")).toBe(false);
    expect(renderToStaticMarkup(createElement(PublishPill))).toContain('data-publish-pill="live"');

    // Switching back restores visibility of default's flag.
    store.slug = "default";
    resetWorkspacePreview();
    expect(isCloudRebuildNeeded(workspacePreviewState(), "default")).toBe(true);

    // Preview build does NOT clear needsRebuild; publish build DOES clear it.
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      const body = init?.body ? (JSON.parse(String(init.body)) as { mode?: string }) : {};
      return new Response(JSON.stringify({ ok: true, mode: body.mode ?? "preview", durationMs: 120, liveUrl: "https://proj.overtcms.app" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    await workspaceApi.build("preview");
    expect(isCloudRebuildNeeded(workspacePreviewState(), "default")).toBe(true);

    await workspaceApi.build("publish", { forceRebuild: true });
    expect(isCloudRebuildNeeded(workspacePreviewState(), "default")).toBe(false);
    expect(workspacePreviewState().needsRebuild).toBe(false);
  });

  it("invokes markCloudRebuildNeeded from Cloud settings, env vars, visibility, and redirects", () => {
    for (const file of ["src/pages/SiteSettingsPage.tsx", "src/pages/settings/EnvVars.tsx", "src/pages/settings/Visibility.tsx"]) {
      expect(readFileSync(file, "utf8"), file).toContain("markCloudRebuildNeeded()");
    }
  });

  it("workspaceApi.revert preserves hasUnpublishedCode when omitted and notifies onWorkspaceRevert", async () => {
    store.slug = "default";
    setWorkspacePreviewStatus("local:default", { previewUrl: "http://127.0.0.1:4321", published: true, hasUnpublishedCode: true });
    const reverted = vi.fn();
    const off = onWorkspaceRevert(reverted);

    vi.stubGlobal("fetch", async () =>
      new Response(JSON.stringify({ initialized: true, hasPreview: true, fileCount: 10 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    await workspaceApi.revert("abc123");
    expect(workspacePreviewState().hasUnpublishedCode).toBe(true);
    expect(reverted).toHaveBeenCalledTimes(1);
    off();
  });
});
