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
import { store, type PublishResult } from "../src/lib/store";
import { linkStore } from "../src/lib/sync/engine";
import type { SiteInfo } from "../src/lib/types";
import { QueueResultView } from "../src/pages/PublishQueue";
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
    const s = { slug: "other", ready: true, pending: [] } as unknown as typeof store;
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
