/** The AI's browser tools with the Canvas closed, and on the signed-in Admin. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  url: "http://127.0.0.1:4321/",
  /** The page that is really there while `url` is still loading; and one a script moves to right after the check. */
  committed: null as string | null,
  movesTo: null as string | null,
  failure: null as string | null,
  controller: null as null | { view(): string | null; reveal(): void; mobile(): boolean; setMobile(m: boolean): void },
  opened: 0,
  did: [] as string[],
  stateOf: { url: "http://127.0.0.1:4321/", title: "" } as { url: string; title: string },
  connId: "conn-1",
  adminCalls: [] as string[],
}));

/** As a page answers for itself: a script for another origin ends at its first statement. */
const inPage = (js: string) => {
  const here = new URL(h.movesTo ?? h.committed ?? h.url).origin;
  const only = /if\(window\.location\.origin!==("[^"]*")\)throw new Error\(("[^"]*")\);/.exec(js);
  if (only && JSON.parse(only[1]!) !== here) throw new Error(JSON.parse(only[2]!) as string);
};

vi.mock("../src/desktop/browser", () => ({
  hasNativeCanvas: () => true,
  hasDevServer: () => false,
  devServer: { current: () => ({ state: "ready", url: "http://127.0.0.1:4321" }) },
  canvasController: () => h.controller,
  // What the page says of itself, which it can forge: the tools must not go by it.
  canvasStateOf: () => h.stateOf,
  isViewOpen: () => true,
  viewFailure: () => h.failure,
  openCanvas: () => void h.opened++,
  canvasApi: {
    state: async () => ({ url: h.url, committed: h.committed ?? h.url, loading: false }),
    screenshot: async () => ((h.committed = h.movesTo), { mediaType: "image/jpeg", data: "" }),
    navigate: async (_id: string, url: string) => void h.did.push(`go ${url}`),
    run: async (_id: string, body: string) => (inPage(body), h.did.push("run"), 1),
    eval: async (_id: string, expr: string) => {
      inPage(expr);
      const name = /return c\.(\w+)\(/.exec(expr)?.[1];
      if (name === "click" || name === "fill" || name === "outline") h.did.push(name);
      return expr.includes("idle") ? { ready: true } : name === "logs" ? [] : name === "outline" ? { title: "" } : null;
    },
  },
}));
vi.mock("../src/desktop/desktop", async (real) => ({
  ...(await real<typeof import("../src/desktop/desktop")>()),
  isDesktop: () => true,
  desktopInfo: () => ({ version: "1", platform: "macos", connection: { id: h.connId, kind: "core", name: "Core" }, devServer: false, localCore: false, cloud: null }),
  call: async (path: string) => {
    h.adminCalls.push(path);
    return { url: "http://127.0.0.1:47824/__admin/enter?t=token" };
  },
}));

import { browserClickTool, browserConsoleTool, browserEvalTool, browserNavigateTool, browserScreenshotTool, browserScrollTool, browserSnapshotTool, browserWaitTool, reviewPageTool } from "../src/ai/tools/browser";
import { setWorkspacePreviewStatus } from "../src/lib/workspace";
import type { ToolEnv } from "../src/ai/tools/kit";
import type { Approval } from "../src/ai/types";

const cards: Approval[] = [];
const envWith = (yes: boolean, onAsk?: () => void) =>
  ({ permissionMode: "full", approveAction: async (a: Approval) => (cards.push(a), onAsk?.(), yes) }) as unknown as ToolEnv;
const ADMIN = "http://127.0.0.1:47824/entries?token=abc";

beforeEach(() => {
  Object.assign(h, {
    url: "http://127.0.0.1:4321/",
    committed: null,
    movesTo: null,
    failure: null,
    opened: 0,
    did: [],
    stateOf: { url: "http://127.0.0.1:4321/", title: "" },
    connId: "conn-1",
    adminCalls: [],
    controller: { view: () => "v", reveal: () => undefined, mobile: () => false, setMobile: () => undefined },
  });
  setWorkspacePreviewStatus("local:default", { previewUrl: null, liveUrl: null, published: false });
  cards.length = 0;
});
afterEach(() => vi.useRealTimers());

describe("with the Canvas closed", () => {
  it("asks for it, and says so within seconds when it cannot open", async () => {
    vi.useFakeTimers();
    h.controller = null;
    const run = expect(browserSnapshotTool.run(envWith(true), {})).rejects.toThrow(/Canvas is closed/);
    await vi.advanceTimersByTimeAsync(6_000);
    await run;
    expect(h.opened).toBe(1);
  });

  it("gives the reason a page did not open", async () => {
    h.failure = "localhost:4321 could not be reached.";
    await expect(browserSnapshotTool.run(envWith(true), {})).rejects.toThrow(/could not be reached/);
  });
});

describe("on the signed-in Admin", () => {
  it("asks before it reads, clicks or runs a script, in Full access too", async () => {
    h.url = ADMIN;
    for (const [tool, input] of [
      [browserSnapshotTool, {}],
      [browserClickTool, { label: "Delete" }],
      [browserEvalTool, { script: "return 1" }],
    ] as const) await expect(tool.run(envWith(false), input)).rejects.toThrow(/declined/);
    expect(h.did).toEqual([]);
    expect(cards.map((c) => Boolean(c.allowSession))).toEqual([true, false, false]);
    expect(JSON.stringify(cards)).not.toContain("token=abc");
  });

  it("acts once the person says yes, unless the page moved meanwhile", async () => {
    h.url = ADMIN;
    await browserClickTool.run(envWith(true), { label: "Save" });
    expect(h.did).toEqual(["click"]);
    h.did = [];
    await expect(browserClickTool.run(envWith(true, () => (h.url = "http://127.0.0.1:47824/users")), { label: "Save" })).rejects.toThrow(/moved to another page/);
    expect(h.did).toEqual([]);
  });

  it("asks before it goes there", async () => {
    await expect(browserNavigateTool.run(envWith(false), { url: "http://localhost:47824/users" })).rejects.toThrow(/declined/);
    expect(h.did).toEqual([]);
  });

  it("asks for the page that is there, not for the one still loading", async () => {
    Object.assign(h, { url: "http://127.0.0.1:4321/slow", committed: ADMIN });
    await expect(browserEvalTool.run(envWith(false), { script: "return 1" })).rejects.toThrow(/declined/);
    await expect(browserSnapshotTool.run(envWith(false), {})).rejects.toThrow(/declined/);
    expect(h.did).toEqual([]);
  });

  it("neither acts nor reads when the page turns into it after the check", async () => {
    h.movesTo = ADMIN;
    for (const [tool, input] of [
      [browserClickTool, { label: "Delete" }],
      [browserSnapshotTool, {}],
      [browserEvalTool, { script: "return 1" }],
      [browserScreenshotTool, {}],
    ] as const) {
      h.committed = null;
      await expect(tool.run(envWith(true), input), tool.name).rejects.toThrow(/moved to another page/);
    }
    expect(h.did).toEqual([]);
  });

  it("stops waiting for a text, and reviews nothing, once the page is the Admin", async () => {
    h.movesTo = ADMIN;
    const wait = browserWaitTool.run(envWith(true), { text: "Published", timeoutMs: 3000 });
    setTimeout(() => (h.committed = ADMIN), 50);
    await expect(wait).rejects.toThrow(/moved to another page/);
    h.committed = null;
    const review = (await reviewPageTool.run(envWith(true), {})) as { output: { desktop: unknown }; images?: unknown[] };
    expect(JSON.stringify(review.output.desktop)).toContain("moved to another page");
    expect(review.images).toBeUndefined();
  });

  it("asks nothing on the site itself", async () => {
    await browserClickTool.run(envWith(false), { label: "Menu" });
    expect(cards).toEqual([]);
    expect(h.did).toEqual(["click"]);
  });
});

describe("outside local dev and preview origins", () => {
  it("requires approval for custom-domain root Admin, Desktop local-Core Admin, and third-party sites", async () => {
    for (const [page, expectAdminText] of [
      ["https://thirdparty.example/account?token=secret#frag", "another website"],
      ["https://custom-admin.example/", "another website"],
      ["http://127.0.0.1:47824/entries?token=abc", "the signed-in Admin"],
    ] as const) {
      cards.length = 0;
      h.url = page;
      await expect(browserSnapshotTool.run(envWith(false), {}), page).rejects.toThrow(/declined/);
      expect(cards[0]?.title).toContain(expectAdminText);
      expect(JSON.stringify(cards[0])).not.toContain("token=secret");
      expect(JSON.stringify(cards[0])).not.toContain("frag");
    }
  });

  it("allows workspacePreviewState().previewUrl without asking", async () => {
    setWorkspacePreviewStatus("local:default", { previewUrl: "http://127.0.0.1:49999", liveUrl: null, published: false });
    h.url = "http://127.0.0.1:49999/about";
    await browserClickTool.run(envWith(false), { label: "About" });
    expect(cards).toEqual([]);
    expect(h.did).toEqual(["click"]);
  });

  it("redacts query strings and omits title in where() for external origins", async () => {
    h.stateOf = { url: "https://oauth.example/callback?code=secret123#access=tok", title: "Private OAuth Title" };
    const scrolled = (await browserScrollTool.run(envWith(false), { to: "bottom" })) as { output: Record<string, unknown> };
    expect(scrolled.output.url).toBe("https://oauth.example/callback");
    expect(scrolled.output.title).toBeUndefined();
    expect(JSON.stringify(scrolled.output)).not.toContain("secret123");
    expect(JSON.stringify(scrolled.output)).not.toContain("Private OAuth Title");

    h.url = "https://oauth.example/callback?code=secret123";
    const cons = (await browserConsoleTool.run(envWith(true), {})) as { output: Record<string, unknown> };
    expect(cons.output.url).toBe("https://oauth.example/callback");
    expect(cons.output.title).toBeUndefined();
  });

  it("blocks silent post-click reads when clicking navigates onto a third-party origin", async () => {
    // Allow initial click on local dev server; click navigates Canvas to a third-party origin before after() reads logs/overlay.
    const realEval = vi.fn(async (_id: string, expr: string) => {
      if (expr.includes("c.click(")) {
        h.committed = "https://thirdparty.example/dashboard";
        h.did.push("click");
        return "Clicked";
      }
      if (expr.includes("idle")) return { ready: true };
      if (expr.includes("errorOverlay")) {
        h.did.push("read-overlay");
        return "leaked overlay";
      }
      if (expr.includes("c.logs")) {
        h.did.push("read-logs");
        return [{ text: "secret log" }];
      }
      return null;
    });
    const { canvasApi } = await import("../src/desktop/browser");
    const origEval = canvasApi.eval;
    canvasApi.eval = realEval as typeof canvasApi.eval;
    try {
      const res = (await browserClickTool.run(envWith(false), { label: "External" })) as { output: Record<string, unknown> };
      expect(res.output.errorOverlay).toBeUndefined();
      expect(res.output.consoleErrors).toBeUndefined();
      expect(h.did).toEqual(["click"]);
    } finally {
      canvasApi.eval = origEval;
    }
  });

  it("separates adminAddresses() looked cache by connection id and includes Cloud admin/primary domains without mutating localStorage", async () => {
    const kept = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => kept.get(k) ?? null,
      setItem: (k: string, v: string) => void kept.set(k, v),
      removeItem: (k: string) => void kept.delete(k),
    });
    try {
      vi.resetModules();
      const adminMod = await import("../src/canvas/admin");
      h.connId = "conn-a";
      await adminMod.adminAddresses();
      h.connId = "conn-b";
      await adminMod.adminAddresses();
      expect(h.adminCalls).toHaveLength(2);

      // Cloud client-only primaryDomain must NOT be treated as admin or persisted to localStorage.
      const cloud = await import("../src/lib/cloud");
      cloud.configureCloud("https://api.overtcms.test");
      const fetchMock = vi.fn(async () =>
        new Response(
          JSON.stringify({
            projectId: "p1",
            primaryDomain: "client-only.overtcms.app",
            primaryDomainTarget: "client",
            adminUrl: "https://cms-admin.overtcms.app",
            deliveryUrl: "https://client-only.overtcms.app",
            liveSiteUrl: "https://client-only.overtcms.app",
            customDomainsAllowed: true,
            maxCustomDomains: 5,
            clients: [],
            domains: [
              { id: "d1", projectId: "p1", orgId: "o1", hostname: "admin.brand.test", status: "active", target: "admin", verificationToken: "", txtRecordName: "", cnameTarget: "", createdAt: "", updatedAt: "" },
              { id: "d2", projectId: "p1", orgId: "o1", hostname: "www.brand.test", status: "active", target: "client", verificationToken: "", txtRecordName: "", cnameTarget: "", createdAt: "", updatedAt: "" },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
      vi.stubGlobal("fetch", fetchMock);
      // Seed active Cloud project via loginCloud mock or cloudState mutation via module helper:
      await cloud.loginCloud("a@b.test", "pw").catch(() => undefined);
      // Set projects directly using completeDesktopCloudOAuth / loginCloud response:
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ accessToken: "tok", user: { id: "u1", email: "a@b.test" } }), { status: 200, headers: { "Content-Type": "application/json" } }),
      );
      await cloud.loginCloud("a@b.test", "pw");
      fetchMock.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            projects: [
              {
                id: "p1",
                orgId: "o1",
                orgName: "Org",
                planTier: "pro",
                name: "Proj",
                slug: "proj",
                status: "running",
                primaryDomain: "client-only.overtcms.app",
                primaryDomainTarget: "client",
                adminUrl: "https://cms-admin.overtcms.app/admin",
                deliveryUrl: "https://client-only.overtcms.app",
                retention: { planTier: "pro", retentionDays: 30, maxThreads: 50 },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
      await cloud.loadCloudProjects();
      cloud.setActiveCloudProject("p1");

      // Primary domain is client-only -> NOT in knownAdmins() and NOT written to localStorage.
      const beforeCloudStorage = kept.get("overtcms.studio.adminOrigins");
      expect(adminMod.knownAdmins()).toContain("https://cms-admin.overtcms.app");
      expect(adminMod.knownAdmins()).not.toContain("https://client-only.overtcms.app");
      expect(kept.get("overtcms.studio.adminOrigins")).toBe(beforeCloudStorage);

      // adminAddresses() loads custom admin domain (admin.brand.test) while excluding client-only custom domain (www.brand.test).
      const all = await adminMod.adminAddresses();
      expect(all).toContain("https://admin.brand.test");
      expect(all).not.toContain("https://www.brand.test");
      expect(all).not.toContain("https://client-only.overtcms.app");
      expect(kept.get("overtcms.studio.adminOrigins")).toBe(beforeCloudStorage);

      cloud.configureCloud("");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
