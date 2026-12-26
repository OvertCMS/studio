import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser } from "playwright-core";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { MAIN, canvasTabsOf, leftItsUrl, pathOnSite, tabHref, tabUrl, updateCanvasTabs, viewIdFor } from "../src/canvas/tabs";
import { consumePointPick, isSameStudioOrigin, LiveSiteFrame } from "../src/ai/ui/PreviewBrowser";

const CHROME = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find((p) => p && existsSync(p));

const view = { kind: "route" as const, path: "/a" };

describe("the Canvas's tabs", () => {
  it("outlive the pane, and another site starts with its own", () => {
    updateCanvasTabs("local:one", (t) => ({ tabs: [...t.tabs, { id: "tab-1", view, reload: 0 }], active: "tab-1" }));
    expect(canvasTabsOf("local:one")).toMatchObject({ active: "tab-1", tabs: [{ id: "tab-1" }] });
    expect(canvasTabsOf("local:two")).toEqual({ tabs: [], active: MAIN, mainOpen: true });
    updateCanvasTabs("local:two", () => ({ mainOpen: true }));
    expect(canvasTabsOf("local:one").tabs).toEqual([]);
  });

  it("have views of their own per project, in the name canvas.rs keeps", () => {
    const tab = "tab-mbq3k9zx8f2a";
    const a = viewIdFor("project-a:default", tab);
    expect(a).not.toBe(viewIdFor("project-b:default", tab));
    expect(viewIdFor("p:a-very-long-site-slug-indeed", tab).length).toBeLessThanOrEqual(40);
    expect(viewIdFor("p:ünï/..", MAIN)).toMatch(/^[A-Za-z0-9_-]+$/);
  });
});

describe("a typed address", () => {
  const base = "http://127.0.0.1:4321";
  const moved = "http://127.0.0.1:4399";
  it("on the site is a page of the site, on whatever port the dev server has", () => {
    expect(tabUrl(`${base}/about`, base)).toBeUndefined();
    expect(tabHref({}, "/about", moved)).toBe(`${moved}/about`);
    const url = tabUrl("http://localhost:4321/shop?sort=new#top", base);
    expect(url).toBe("/shop?sort=new#top");
    expect(tabHref({ url }, "/shop", moved)).toBe(`${moved}/shop?sort=new#top`);
    expect(tabHref({ url }, "/shop", null)).toBeNull();
  });

  it("elsewhere is kept whole until the tab comes back to the site", () => {
    const url = tabUrl("https://example.com/x?y=1", base);
    expect(tabHref({ url }, "/", base)).toBe("https://example.com/x?y=1");
    expect(leftItsUrl({ url }, "https://example.com/other", base)).toBe(false);
    expect(leftItsUrl({ url }, `${base}/`, base)).toBe(true);
  });

  it("is over once a link leads to another page", () => {
    expect(leftItsUrl({ url: "/shop?sort=new" }, `${base}/shop?sort=new`, base)).toBe(false);
    expect(leftItsUrl({ url: "/shop?sort=new" }, `${base}/cart`, base)).toBe(true);
    expect(leftItsUrl({}, `${base}/cart`, base)).toBe(false);
  });

  it("keeps to the folder a site is served in", () => {
    expect(pathOnSite("https://x.test/s/one/about/", "https://x.test/s/one")).toBe("/about");
    expect(pathOnSite("https://x.test/s/onetwo", "https://x.test/s/one")).toBeNull();
  });
});

describe("the native views", () => {
  beforeEach(() => vi.resetModules());
  it("of tabs that went away are closed before the next one opens", async () => {
    const calls: string[] = [];
    let release = () => {};
    vi.doMock("../src/desktop/desktop", () => ({
      isDesktop: () => true,
      desktopInfo: () => null,
      call: (path: string, init?: { method?: string }) => {
        calls.push(`${init?.method ?? "GET"} ${path}`);
        return init?.method === "DELETE" ? new Promise<void>((r) => (release = r)) : Promise.resolve({ ok: true });
      },
    }));
    const { freshStart, keepViews } = await import("../src/desktop/browser");
    keepViews(["a", "b"]);
    keepViews(["a", "c"]);
    expect(calls).toEqual(["DELETE /canvas/b"]);
    let ready = false;
    const next = freshStart().then(() => (ready = true));
    await new Promise((r) => setTimeout(r, 10));
    expect(ready).toBe(false);
    release();
    await next;
    vi.doUnmock("../src/desktop/desktop");
  });
});

describe("Studio's layers over the Canvas", () => {
  it("include the lightbox, the quote popovers and wide toasts", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync("src/ai/ui/NativeCanvas.tsx", "utf8");
    const over = /const OVER = "([^"]*)"/.exec(src)![1]!.split(", ");
    for (const c of [".lightbox-backdrop", ".quote-popover", ".quote-comment-pop", ".modal-backdrop", ".popover"]) expect(over).toContain(c);
    expect(readFileSync("src/ai/ui/ImageLightbox.tsx", "utf8")).toContain('className="lightbox-backdrop"');
  });
});

describe("Canvas hardening guards", () => {
  it("rejects same-origin previewBase in isSameStudioOrigin and LiveSiteFrame", () => {
    expect(isSameStudioOrigin("https://studio.overtcms.com/preview", "https://studio.overtcms.com")).toBe(true);
    expect(isSameStudioOrigin("https://preview.overtcms.app", "https://studio.overtcms.com")).toBe(false);
    expect(isSameStudioOrigin("https://studio.overtcms.com", "null")).toBe(false);

    vi.stubGlobal("location", { origin: "https://studio.overtcms.com" });
    try {
      const blocked = renderToStaticMarkup(
        createElement(LiveSiteFrame, { baseUrl: "https://studio.overtcms.com", path: "/", revision: 1, device: "fill", zoom: 1, theme: null }),
      );
      expect(blocked).toBe("");

      const allowed = renderToStaticMarkup(
        createElement(LiveSiteFrame, { baseUrl: "https://preview.overtcms.app", path: "/", revision: 1, device: "fill", zoom: 1, theme: null }),
      );
      expect(allowed).toContain('<iframe src="https://preview.overtcms.app/?__v=1"');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("consumes Point-to-Ask gate synchronously and drops rapid duplicates", () => {
    const gate = { point: true };
    let count = 0;
    expect(consumePointPick(gate, () => count++)).toBe(true);
    expect(gate.point).toBe(false);
    expect(consumePointPick(gate, () => count++)).toBe(false);
    expect(count).toBe(1);
  });

  it("calls POST /canvas/{id}/pick and notifies navigation listeners", async () => {
    vi.resetModules();
    const calls: Array<{ path: string; body?: string }> = [];
    vi.doMock("../src/desktop/desktop", () => ({
      isDesktop: () => true,
      desktopInfo: () => null,
      call: (path: string, init?: { method?: string; body?: string }) => {
        calls.push({ path, body: init?.body });
        return Promise.resolve({ ok: true });
      },
    }));
    try {
      const { canvasApi, onCanvasNavigate } = await import("../src/desktop/browser");
      const seen: Array<[string, string]> = [];
      const off = onCanvasNavigate((id, url) => seen.push([id, url]));
      await canvasApi.pick("v1", true);
      await canvasApi.pick("v1", false);
      await canvasApi.navigate("v1", "https://example.com/a");
      off();
      expect(calls).toEqual([
        { path: "/canvas/v1/pick", body: JSON.stringify({ picking: true }) },
        { path: "/canvas/v1/pick", body: JSON.stringify({ picking: false }) },
        { path: "/canvas/v1/navigate", body: JSON.stringify({ url: "https://example.com/a" }) },
      ]);
      expect(seen).toEqual([["v1", "https://example.com/a"]]);
    } finally {
      vi.doUnmock("../src/desktop/desktop");
    }
  });
});

describe.skipIf(!CHROME)("NativeCanvas and PreviewBrowser recovery in browser", () => {
  let server: Server;
  let browser: Browser;
  let origin = "";
  let canvasState: { url: string; committed: string; title: string; loading: boolean; progress: number; canBack: boolean; canForward: boolean };
  let openedUrls: string[];
  let navigated: string[];
  let statePolls: number;
  let failOpen: boolean;

  beforeAll(async () => {
    const virtualEntry = {
      name: "virtual-native-canvas-entry",
      resolveId(id: string) {
        if (id === "virtual:native-entry.js") return "\0virtual:native-entry.js";
      },
      load(id: string) {
        if (id !== "\0virtual:native-entry.js") return;
        return `
          import { createElement, useState } from "react";
          import { createRoot } from "react-dom/client";
          import { PreviewBrowser } from ${JSON.stringify(new URL("../src/ai/ui/PreviewBrowser.tsx", import.meta.url).pathname)};
          import { NativeCanvas } from ${JSON.stringify(new URL("../src/ai/ui/NativeCanvas.tsx", import.meta.url).pathname)};
          import { startDesktop } from ${JSON.stringify(new URL("../src/desktop/desktop.ts", import.meta.url).pathname)};
          import { canvasApi, setViewFailure, viewFailure, isViewOpen } from ${JSON.stringify(new URL("../src/desktop/browser.ts", import.meta.url).pathname)};
          import { store } from ${JSON.stringify(new URL("../src/lib/store.ts", import.meta.url).pathname)};
          window.__testApi = { canvasApi, setViewFailure, viewFailure, isViewOpen, store };

          await startDesktop({
            previewUrl: "http://127.0.0.1:4321",
            desktop: { version: "1", platform: "macos", connection: null, devServer: true, localCore: true, cloud: null },
          });
          store.slug = "default";
          store.config = { previewUrl: "http://127.0.0.1:4321" };
          store.site = { id: "s1", slug: "default", name: "Test Site", baseUrl: "https://site.test" };
          store.schema = { postTypes: [], components: [] };
          store.ready = true;

          const mode = new URLSearchParams(location.search).get("mode") || "native";
          function NativeHarness() {
            const [reloadKey, setReloadKey] = useState(0);
            window.__bumpReload = () => setReloadKey((n) => n + 1);
            return createElement(NativeCanvas, {
              id: "v-main",
              url: "http://127.0.0.1:4321/",
              front: true,
              device: "fill",
              zoom: 1,
              mobile: false,
              theme: null,
              reloadKey,
            });
          }
          function PreviewHarness() {
            return createElement(PreviewBrowser, {
              rt: null,
              site: "default",
              onPoint: () => undefined,
            });
          }
          createRoot(document.getElementById("root")).render(createElement(mode === "preview" ? PreviewHarness : NativeHarness));
        `;
      },
    };
    const out = await build({
      configFile: false,
      plugins: [react(), virtualEntry],
      logLevel: "silent",
      build: {
        write: false,
        minify: false,
        rollupOptions: { input: "virtual:native-entry.js", output: { codeSplitting: false } as Record<string, unknown> },
      },
    });
    const chunk = (Array.isArray(out) ? out[0] : out) as { output: Array<{ type: string; isEntry?: boolean; code?: string }> };
    const js = chunk.output.find((o) => o.type === "chunk" && o.isEntry)?.code ?? chunk.output.find((o) => o.type === "chunk")?.code ?? "";
    server = createServer((req, res) => {
      const path = (req.url || "").split("?")[0] || "";
      if (path === "/entry.js") {
        res.writeHead(200, { "Content-Type": "application/javascript" });
        res.end(js);
        return;
      }
      if (path === "/test.html") {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end('<!doctype html><body><div id="root"></div><script type="module" src="/entry.js"></script></body>');
        return;
      }
      if (path === "/desktop-api/v1/secrets/ai-keys") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ value: null }));
        return;
      }
      if (path === "/desktop-api/v1/dev/start") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ state: "ready", url: "http://127.0.0.1:4321", port: 4321, folder: null, error: null, readyMs: 1, generation: 1 }));
        return;
      }
      if (path === "/desktop-api/v1/events") {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
        res.write('data: {"type":"dev","state":"ready","url":"http://127.0.0.1:4321","port":4321,"folder":null,"error":null,"readyMs":1,"generation":1}\n\n');
        return;
      }
      if (path === "/desktop-api/v1/canvas/reset") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      const openMatch = /^\/desktop-api\/v1\/canvas\/([^/]+)\/open$/.exec(path);
      if (openMatch) {
        let body = "";
        req.on("data", (d) => (body += String(d)));
        req.on("end", () => {
          const parsed = JSON.parse(body || "{}") as { url?: string };
          if (parsed.url) openedUrls.push(parsed.url);
          if (failOpen) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: { message: "Initial open failed" } }));
          } else {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
          }
        });
        return;
      }
      const navMatch = /^\/desktop-api\/v1\/canvas\/([^/]+)\/navigate$/.exec(path);
      if (navMatch) {
        let body = "";
        req.on("data", (d) => (body += String(d)));
        req.on("end", () => {
          const parsed = JSON.parse(body || "{}") as { url?: string };
          if (parsed.url) navigated.push(parsed.url);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        });
        return;
      }
      const stateMatch = /^\/desktop-api\/v1\/canvas\/([^/]+)\/state$/.exec(path);
      if (stateMatch) {
        statePolls++;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(canvasState));
        return;
      }
      if (/^\/desktop-api\/v1\/canvas\/[^/]+\/(place|zoom|device|theme|reload|pick|focus)$/.test(path) || /^\/desktop-api\/v1\/canvas\/[^/]+$/.test(path)) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    browser = await chromium.launch({ executablePath: CHROME, headless: true });
  }, 60_000);

  afterAll(async () => {
    server?.closeAllConnections?.();
    server?.close();
    await browser?.close().catch(() => undefined);
  }, 30_000);

  beforeEach(() => {
    canvasState = { url: "http://127.0.0.1:4321/", committed: "http://127.0.0.1:4321/", title: "Home", loading: false, progress: 1, canBack: false, canForward: false };
    openedUrls = [];
    navigated = [];
    statePolls = 0;
    failOpen = false;
  });

  it("tracks reactive navUrl in look() and retry(), and re-arms look() when re-submitting the same URL", async () => {
    const page = await browser.newPage();
    try {
      await page.goto(`${origin}/test.html?mode=native`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => Boolean((window as unknown as { __testApi?: { isViewOpen: (id: string) => boolean } }).__testApi?.isViewOpen("v-main")), undefined, { timeout: 5000 });

      // Navigate via canvasApi.navigate while the React `url` prop stays http://127.0.0.1:4321/.
      canvasState = { url: "", committed: "", title: "", loading: false, progress: 0, canBack: false, canForward: false };
      await page.evaluate(async () => {
        const api = (window as unknown as { __testApi: { canvasApi: { navigate: (id: string, url: string) => Promise<unknown> } } }).__testApi;
        await api.canvasApi.navigate("v-main", "https://broken-target.example/page");
      });

      // look() must report the navigated host (broken-target.example), NOT 127.0.0.1:4321.
      const errBanner = page.locator("[data-canvas-failed]");
      await errBanner.waitFor({ timeout: 5000 });
      expect(await errBanner.textContent()).toContain("broken-target.example could not be reached.");

      // Re-submit the EXACT SAME URL via canvasApi.navigate: look() must clear failure and re-arm state polls.
      const pollsBefore = statePolls;
      await page.evaluate(async () => {
        const api = (window as unknown as { __testApi: { canvasApi: { navigate: (id: string, url: string) => Promise<unknown> } } }).__testApi;
        await api.canvasApi.navigate("v-main", "https://broken-target.example/page");
      });
      await errBanner.waitFor({ state: "detached", timeout: 3000 });
      await errBanner.waitFor({ state: "visible", timeout: 5000 });
      expect(statePolls).toBeGreaterThanOrEqual(pollsBefore + 3);

      // retry() must retry https://broken-target.example/page, NOT the stale initial prop url.
      navigated = [];
      await page.locator("[data-canvas-retry]").click();
      await expect.poll(() => navigated.length).toBeGreaterThanOrEqual(1);
      expect(navigated[0]).toBe("https://broken-target.example/page");
    } finally {
      await page.close();
    }
  }, 30_000);

  it("PreviewBrowser goTo() recovers on MAIN when initial open failed (!isViewOpen)", async () => {
    failOpen = true;
    const page = await browser.newPage();
    try {
      await page.goto(`${origin}/test.html?mode=preview`, { waitUntil: "domcontentloaded" });
      const errBanner = page.locator("[data-canvas-failed]");
      await errBanner.waitFor({ state: "visible", timeout: 5000 });
      expect(await errBanner.textContent()).toContain("Initial open failed");
      expect(openedUrls).toEqual(["http://127.0.0.1:4321/"]);

      // Now allow open to succeed and navigate via PreviewBrowser's address bar (MAIN tab, !isViewOpen).
      failOpen = false;
      canvasState = { url: "https://recovered.example/ok", committed: "https://recovered.example/ok", title: "Recovered", loading: false, progress: 1, canBack: false, canForward: false };
      const addrInput = page.locator("[data-address-bar] input");
      await addrInput.fill("https://recovered.example/ok");
      await addrInput.press("Enter");

      // Should clear failure, re-open once at the new URL (no double-open), and stay open without spinner hang.
      await errBanner.waitFor({ state: "detached", timeout: 5000 });
      await expect.poll(() => openedUrls.slice(1)).toEqual(["https://recovered.example/ok"]);
      await page.waitForFunction(() => Boolean((window as unknown as { __testApi?: { isViewOpen: (id: string) => boolean } }).__testApi?.isViewOpen("default-f73o3a-canvas")), undefined, { timeout: 5000 }).catch(async () => {
        // Check whichever MAIN view id is open (depends on hash in viewIdFor).
        const openCount = await page.evaluate(() => {
          const api = (window as unknown as { __testApi: { isViewOpen: (id: string) => boolean } }).__testApi;
          return document.querySelectorAll("[data-native-canvas]").length === 1 &&
            Array.from(document.querySelectorAll("[data-native-canvas]")).every((el) => api.isViewOpen(el.getAttribute("data-native-canvas") || ""));
        });
        expect(openCount).toBe(true);
      });
      expect(openedUrls).toHaveLength(2);
      expect(await errBanner.count()).toBe(0);
    } finally {
      await page.close();
    }
  }, 30_000);
});
