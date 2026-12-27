import { existsSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isPrivateIp, safeWebFetch } from "../scripts/workspace-middleware";

const CHROME = [
  process.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].find((p) => p && existsSync(p));

const ROOT = resolve(import.meta.dirname, "..");

describe("Gate 2 challenger regressions", () => {
  it("blocks IPv4-compatible IPv6 hex literals and expanded IPv4-mapped IPv6 addresses in workspace-middleware SSRF guard", async () => {
    for (const ip of ["::7f00:1", "::a9fe:a9fe", "::a00:1", "0:0:0:0:0:ffff:7f00:1", "0:0:0:0:0:ffff:127.0.0.1"]) {
      expect(isPrivateIp(ip), `expected isPrivateIp(${ip}) === true`).toBe(true);
    }

    for (const target of [
      "http://[::127.0.0.1]/",
      "http://[::169.254.169.254]/latest/meta-data/",
      "http://[::10.0.0.1]/",
    ]) {
      let connected = false;
      const res = await safeWebFetch(target, {
        sendHop: async () => {
          connected = true;
          return { status: 200, headers: { "content-type": "text/plain" }, body: "should never connect" };
        },
      });
      expect(connected, `safeWebFetch(${target}) must not connect`).toBe(false);
      expect(res.status, target).toBe(403);
    }
  });
});

describe.skipIf(!CHROME)("Gate 2 challenger browser regressions", () => {
  let browser: Browser;
  let server: Server;
  let origin = "";

  const canvasJs = readFileSync(join(ROOT, "src-tauri/src/canvas.js"), "utf8").replace(
    "__OVERT_CANVAS__",
    JSON.stringify({ post: null, key: "k", cap: "c", root: "" }),
  );
  const tokensCss = readFileSync(join(ROOT, "templates/blank/src/styles/tokens.css"), "utf8");
  const baseCss = readFileSync(join(ROOT, "templates/blank/src/styles/base.css"), "utf8");
  const motionCss = readFileSync(join(ROOT, "templates/blank/src/styles/motion.css"), "utf8");

  beforeAll(async () => {
    server = createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      if (path === "/hover-rules") {
        res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Hover Rules</title><meta name="description" content="D"><style>
          .btn { color: #111; background: #fff; padding: 12px 16px; }
          .btn:hover { transition: all 0.25s ease; background: #eee; }
          .btn:focus-visible { outline: 2px solid #000; }
        </style></head><body><main><h1>Hi</h1><button class="btn">Save</button></main></body></html>`);
        return;
      }
      if (path === "/gap-mobile") {
        res.end(`<!doctype html><html lang="en" data-motion="ready"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Gap</title><meta name="description" content="D"><style>${tokensCss}\n${baseCss}\n${motionCss}</style></head><body><main><section style="padding:1rem"><h1>Gap</h1><div data-scroll="gap" style="display:flex;justify-content:space-between;align-items:center;width:100%;--m-p:1"><span data-gap-left>Left Word</span><div data-gap-media style="width:80px;height:80px"></div><span data-gap-right>Right Word</span></div></section></main></body></html>`);
        return;
      }
      res.end("<!doctype html><title>Ok</title>");
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ["--no-sandbox"] });
  }, 30_000);

  afterAll(async () => {
    await browser?.close().catch(() => undefined);
    server?.closeAllConnections?.();
    server?.close();
  }, 30_000);

  it("canvas.js walkRules inspects CSSStyleRule hover/focus selectors and :hover transition: all in Chromium", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await page.addInitScript(canvasJs);
      await page.goto(`${origin}/hover-rules`, { waitUntil: "load" });
      const rep = await page.evaluate(() => (window as unknown as { __overtCanvas: { review: () => Record<string, unknown> } }).__overtCanvas.review());
      const motion = rep.motion as { transitionAll: string[]; hasAnimations: boolean; missingReducedMotion: boolean };
      const craft = rep.craft as { missingHoverFocusFeedback: unknown[] };
      expect(motion.transitionAll.length).toBeGreaterThan(0);
      expect(motion.hasAnimations).toBe(true);
      expect(motion.missingReducedMotion).toBe(true);
      expect(craft.missingHoverFocusFeedback).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it("templates/blank [data-scroll='gap'] does not cause horizontal overflow on 390px mobile", async () => {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    try {
      await page.goto(`${origin}/gap-mobile`, { waitUntil: "load" });
      const dims = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }));
      expect(dims.scrollWidth).toBeLessThanOrEqual(dims.clientWidth);
    } finally {
      await page.close();
    }
  });
});
