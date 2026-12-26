/** The window (store, address, chats, Canvas) and the app's own server are always on the same site. */
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ project: null as string | null, cloudSites: [] as { projectId: string; siteSlug: string; status: string }[] }));
vi.mock("../src/desktop/desktop", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/desktop/desktop")>()), isDesktop: () => app.project === null }));
vi.mock("../src/lib/cloud", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/lib/cloud")>();
  return {
    ...real,
    isCloudMode: () => app.project !== null,
    activeCloudProject: () => (app.project ? { id: app.project, status: "running" } : null),
    cloudState: () => ({ ...real.cloudState(), activeProjectId: app.project, studioSites: app.cloudSites }),
    trashCloudSite: async (_project: string, slug: string) => {
      server.log.push(`trash ${slug}`);
      server.sites = server.sites.filter((s) => s !== slug);
    },
  };
});
vi.mock("../src/ai/runtime", () => ({ stopRuntimesElsewhere: (site: string | null) => void server.log.push(`chats only on ${site}`) }));
vi.mock("../src/lib/sync/engine", () => ({ isSyncRunning: () => server.syncing, refreshSyncStatus: async () => undefined, getSyncStatus: () => ({ published: {} }) }));

import { store } from "../src/lib/store";
import { setWorkspacePreviewStatus, workspacePreviewState } from "../src/lib/workspace";
import { switchSite, trashOpenSite } from "../src/shell/site";

/** The app's server and its Core: which sites there are, and the one its Canvas and agents work on. */
const server = { sites: [] as string[], active: "", refuse: false, syncing: false, log: [] as string[] };

beforeEach(async () => {
  Object.assign(server, { sites: ["default", "second", "third"], active: "default", refuse: false, syncing: false, log: [] });
  app.project = null;
  app.cloudSites = [];
  const address = { pathname: "/settings/site", search: "" };
  vi.stubGlobal("location", address);
  vi.stubGlobal("history", { state: null, pushState: (_s: unknown, _t: string, to: string) => void (address.pathname = to), replaceState: (_s: unknown, _t: string, to: string) => void (address.pathname = to) });
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const site = /\/sites\/([^/?]+)/.exec(url)?.[1] ?? "";
    if (url === "/studio-config.json") return json({ desktop: { activeSite: server.active, localCore: true } });
    if (url === "/desktop-api/v1/active-site") {
      server.active = (JSON.parse(String(init!.body)) as { slug: string }).slug;
      server.log.push(`server on ${server.active}`);
      return json({ ok: true, slug: server.active });
    }
    const trashed = /local-sites\/([^/]+)\/trash$/.exec(url)?.[1];
    if (trashed) {
      server.log.push(`trash ${trashed}`);
      server.sites = server.sites.filter((s) => s !== trashed);
      if (server.active === trashed) server.active = server.sites.at(-1)!;
      return json({ ok: true, slug: trashed });
    }
    const post = { id: `${site}-1`, postTypeSlug: "posts", status: "draft", slug: "hello", version: 1, draftData: { title: "Hello" }, createdAt: "", updatedAt: "" };
    if (init?.method === "PATCH") {
      server.log.push(`save to ${site}`);
      if (server.refuse) return json({ error: { code: "validation_failed", message: "The title is too long." } }, 422);
      return json({ changed: true, entry: { ...post, version: 2, draftData: (JSON.parse(String(init.body)) as { data: unknown }).data } });
    }
    if (url.startsWith("/delivery/")) return json({});
    if (url.endsWith("/schema")) return json({ components: [], postTypes: [{ slug: "posts", singularName: "Post", pluralName: "Posts", kind: "collection", fields: [{ key: "title", label: "Title", type: "string" }] }] });
    if (/\/sites(\?|$)/.test(url)) return json({ sites: server.sites.map((slug) => ({ slug, name: slug })) });
    if (/\/sites\/[^/]+$/.test(url)) return json({ site: { slug: site, name: site } });
    if (url.includes("/media")) return json({ assets: [], hasMore: false });
    if (url.includes("/entries")) return json({ entries: [post], hasMore: false });
    return json({}, 404);
  });
  store.user = { id: "u1", email: "owner@example.com", role: "owner" };
  await store.loadSites();
  await switchSite("second");
  server.log = [];
});
afterEach(async () => {
  server.refuse = false;
  await store.openSite("default", { gone: true });
  vi.unstubAllGlobals();
});

const edit = () => store.update("second-1", (d) => ({ ...d, title: "Typed" }), "Edit");

describe("moving the open site to Trash", () => {
  it("saves what was typed, then moves the window to the site the server is on now", async () => {
    edit();
    await trashOpenSite("second");
    expect(server.active).toBe("third");
    expect(store.slug).toBe("third");
    expect(store.ready).toBe(true);
    expect(location.pathname).toBe("/sites");
    expect(server.log).toEqual(["save to second", "trash second", "chats only on third", "server on third"]);
  });

  it("does not move it while a refused draft is unsaved, and says why", async () => {
    server.refuse = true;
    edit();
    await expect(trashOpenSite("second")).rejects.toThrow("The title is too long.");
    expect(server.sites).toContain("second");
    expect(store.slug).toBe("second");
  });

  it("in Cloud goes to the project's next site", async () => {
    app.project = "p1";
    app.cloudSites = [{ projectId: "p0", siteSlug: "other", status: "running" }, { projectId: "p1", siteSlug: "second", status: "running" }, { projectId: "p1", siteSlug: "third", status: "running" }];
    await trashOpenSite("second");
    expect(store.slug).toBe("third");
    expect(location.pathname).toBe("/sites");
    expect(server.log).toEqual(["trash second", "chats only on third"]);
  });

  it("the button and Enter in the form do the same thing", () => {
    const page = readFileSync(new URL("../src/pages/SiteSettingsPage.tsx", import.meta.url), "utf8");
    expect(page.match(/void moveToTrash\(\)/g)).toHaveLength(2);
    expect(page.match(/trashOpenSite\(/g)).toHaveLength(1);
  });
});

describe("opening a site", () => {
  it("makes the server agree even when the window already shows it", async () => {
    server.active = "third";
    expect(await switchSite("second")).toBe(true);
    expect(server.active).toBe("second");
  });

  it("always goes that way from All sites and the sidebar, and after a restore", () => {
    const src = (p: string) => readFileSync(new URL(`../src/${p}`, import.meta.url), "utf8");
    expect(src("pages/SitesPage.tsx")).toMatch(/open: \(\) => void switchSite\(site\.slug\)/);
    expect(src("shell/Sidebar.tsx")).not.toMatch(/site\.slug !== s\.slug\) void switchSite/);
    expect(src("pages/settings/Trash.tsx")).toMatch(/restoreLocalSite\(item\.slug\);[\s\S]{0,200}await switchSite\(store\.slug\)/);
  });

  it("waits for a sync only to leave a site", async () => {
    server.syncing = true;
    expect(await switchSite("third")).toBe(false);
    expect(await switchSite("second")).toBe(true);
    expect(store.slug).toBe("second");
  });

  it("resets workspace preview state and fires onSiteChange on every openSite / switchSite transition", async () => {
    const events: (string | null)[] = [];
    const off = store.onSiteChange((slug) => events.push(slug));
    setWorkspacePreviewStatus("local:second", { previewUrl: "http://127.0.0.1:4321", liveUrl: "https://second.example", published: true, hasUnpublishedCode: true });
    expect(workspacePreviewState().siteKey).toBe("local:second");

    expect(await switchSite("third")).toBe(true);
    expect(workspacePreviewState().siteKey).toBeNull();
    expect(workspacePreviewState().previewUrl).toBeNull();
    expect(workspacePreviewState().hasUnpublishedCode).toBe(false);

    setWorkspacePreviewStatus("local:third", { previewUrl: "http://127.0.0.1:4322", published: false, hasUnpublishedCode: true });
    expect(await store.openSite("default")).toBe(true);
    expect(workspacePreviewState().siteKey).toBeNull();
    expect(workspacePreviewState().hasUnpublishedCode).toBe(false);
    expect(events).toEqual(["third", "default"]);
    off();
  });
});
