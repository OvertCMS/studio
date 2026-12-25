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
  canvasStateOf: () => ({ url: "http://127.0.0.1:4321/", title: "" }),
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
  call: async () => ({ url: "http://127.0.0.1:47824/__admin/enter?t=token" }),
}));

import { browserClickTool, browserEvalTool, browserNavigateTool, browserScreenshotTool, browserSnapshotTool, browserWaitTool, reviewPageTool } from "../src/ai/tools/browser";
import type { ToolEnv } from "../src/ai/tools/kit";
import type { Approval } from "../src/ai/types";

const cards: Approval[] = [];
const envWith = (yes: boolean, onAsk?: () => void) =>
  ({ permissionMode: "full", approveAction: async (a: Approval) => (cards.push(a), onAsk?.(), yes) }) as unknown as ToolEnv;
const ADMIN = "http://127.0.0.1:47824/entries?token=abc";

beforeEach(() => {
  Object.assign(h, { url: "http://127.0.0.1:4321/", committed: null, movesTo: null, failure: null, opened: 0, did: [], controller: { view: () => "v", reveal: () => undefined, mobile: () => false, setMobile: () => undefined } });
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
