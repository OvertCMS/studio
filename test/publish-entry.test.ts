/** Every way to publish opens the right dialog, and nothing says a site is online when it is not. */
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const where = vi.hoisted(() => ({ cloud: null as object | null, localCore: false }));
vi.mock("../src/desktop/desktop", async (orig) => ({ ...(await orig<object>()), desktopInfo: () => ({ cloud: where.cloud }), isLocalCore: () => where.localCore, isDesktop: () => where.localCore }));
// Rendered to a string: the store as it is, without subscribing.
vi.mock("../src/lib/store", async (orig) => {
  const real = await orig<typeof import("../src/lib/store")>();
  return { ...real, useStore: () => real.store };
});
import { syncTitle } from "../src/desktop/CloudSync";
import { onKeyDown } from "../src/lib/shortcuts";
import { Store, store, type Entry, type PublishItem, type PublishResult } from "../src/lib/store";
import { linkStore } from "../src/lib/sync/engine";
import type { SiteInfo } from "../src/lib/types";
import { offer, QueueResultView } from "../src/pages/PublishQueue";
import { commands } from "../src/shell/Command";
import { openPublish } from "../src/shell/openPublish";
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
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ link: null, published: ["shop"] }), { headers: { "Content-Type": "application/json" } }));
    await linkStore.get();
    expect(siteState(site, s)).toEqual({ tone: "live", text: "Live" });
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
  expect(src).toMatch(/onClick=\{\(\) => setRemoving\(v\.key\)\}/);
  expect(src).not.toMatch(/onClick=\{\(\) => void remove\(/);
});
