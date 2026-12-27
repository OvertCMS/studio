import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, resolve } from "node:path";
import { chromium, type Browser } from "playwright-core";
import { build } from "vite";
import react from "@vitejs/plugin-react";

const CHROME = [
  process.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].find((p) => p && existsSync(p));

const ROOT = resolve(import.meta.dirname, "..");
const BLANK_DIST = join(ROOT, "templates", "blank", "dist");

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
};

describe.skipIf(!CHROME)("HandoffCardView and templates/blank motion kit in headless Chrome", () => {
  let server: Server;
  let browser: Browser;
  let origin = "";
  let handoffJs = "";
  let handoffCss = "";
  let motionJs = "";
  let motionCss = "";
  let agentMode: "detected" | "none" = "detected";

  beforeAll(async () => {
    const handoffEntry = {
      name: "virtual-handoff-entry",
      resolveId(id: string) {
        if (id === "virtual:handoff-entry.js") return "\0virtual:handoff-entry.js";
      },
      load(id: string) {
        if (id !== "\0virtual:handoff-entry.js") return;
        return `
          import ${JSON.stringify(join(ROOT, "src/styles/tokens.css"))};
          import ${JSON.stringify(join(ROOT, "src/styles/shell.css"))};
          import ${JSON.stringify(join(ROOT, "src/styles/chat.css"))};
          import { createElement, useState } from "react";
          import { createRoot } from "react-dom/client";
          import { startDesktop } from ${JSON.stringify(join(ROOT, "src/desktop/desktop.ts"))};
          import { refreshAgents } from ${JSON.stringify(join(ROOT, "src/ai/agents.ts"))};
          import { HandoffCardView } from ${JSON.stringify(join(ROOT, "src/ai/ui/ChatPane.tsx"))};

          const HANDOFF = {
            headline: "Build the store backend in a full-stack tool",
            summary: "Studio builds fast static marketing sites. Use a full-stack tool for cart, checkout, and order admin.",
            handoffPrompt: "Build a Next.js e-commerce store with Stripe checkout and inventory management.",
            marketingPrompt: "Build the fast SEO/AEO marketing site and launch landing page here in Studio.",
            recommendedPlatform: "Shopify, WooCommerce, or Next.js on Cloudflare",
          };

          function App() {
            const [sent, setSent] = useState("");
            return createElement(
              "main",
              { className: "chat-pane", style: { maxWidth: "670px", margin: "0 auto", padding: "16px", background: "var(--bg-canvas)", color: "var(--ink)" } },
              createElement(HandoffCardView, {
                handoff: HANDOFF,
                onBuildMarketing: (p) => setSent(p),
              }),
              sent ? createElement("p", { "data-sent-marketing": "" }, sent) : null,
            );
          }

          (async () => {
            await startDesktop({
              desktop: {
                version: "0.1.0",
                platform: "macos",
                connection: { id: "local", kind: "core", name: "Local", builtin: true },
                devServer: false,
                localCore: true,
                cloud: null,
              },
            });
            await refreshAgents();
            createRoot(document.getElementById("root")).render(createElement(App));
          })();
        `;
      },
    };

    const motionEntry = {
      name: "virtual-motion-entry",
      resolveId(id: string) {
        if (id === "virtual:motion-entry.js") return "\0virtual:motion-entry.js";
      },
      load(id: string) {
        if (id !== "\0virtual:motion-entry.js") return;
        return `
          import ${JSON.stringify(join(ROOT, "templates/blank/src/styles/tokens.css"))};
          import ${JSON.stringify(join(ROOT, "templates/blank/src/styles/base.css"))};
          import ${JSON.stringify(join(ROOT, "templates/blank/src/styles/motion.css"))};
          import ${JSON.stringify(join(ROOT, "templates/blank/src/scripts/motion.ts"))};
        `;
      },
    };

    const outHandoff = await build({
      configFile: false,
      plugins: [react(), handoffEntry],
      logLevel: "silent",
      build: {
        write: false,
        minify: false,
        cssCodeSplit: false,
        rollupOptions: { input: "virtual:handoff-entry.js" },
      },
    });
    type BuiltItem = { type: string; fileName?: string; code?: string; source?: string | Uint8Array };
    const handoffOutputs = ((Array.isArray(outHandoff) ? outHandoff[0] : outHandoff) as { output: BuiltItem[] }).output;
    handoffJs = handoffOutputs.find((o) => o.type === "chunk")?.code ?? "";
    handoffCss = handoffOutputs
      .filter((o) => o.type === "asset" && o.fileName?.endsWith(".css"))
      .map((o) => String(o.source ?? ""))
      .join("\n");

    const outMotion = await build({
      configFile: false,
      plugins: [motionEntry],
      logLevel: "silent",
      build: {
        write: false,
        minify: false,
        cssCodeSplit: false,
        rollupOptions: { input: "virtual:motion-entry.js" },
      },
    });
    const motionOutputs = ((Array.isArray(outMotion) ? outMotion[0] : outMotion) as { output: BuiltItem[] }).output;
    motionJs = motionOutputs.find((o) => o.type === "chunk")?.code ?? "";
    motionCss = motionOutputs
      .filter((o) => o.type === "asset" && o.fileName?.endsWith(".css"))
      .map((o) => String(o.source ?? ""))
      .join("\n");

    server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/favicon.ico") {
        res.writeHead(204);
        res.end();
        return;
      }
      if (url.pathname === "/desktop-api/v1/events") {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
        res.write(": connected\n\n");
        req.on("close", () => res.end());
        return;
      }
      if (url.pathname === "/favicon.svg" && existsSync(join(BLANK_DIST, "favicon.svg"))) {
        res.writeHead(200, { "Content-Type": MIME[".svg"] });
        res.end(readFileSync(join(BLANK_DIST, "favicon.svg")));
        return;
      }
      if (url.pathname === "/handoff.js") {
        res.writeHead(200, { "Content-Type": MIME[".js"] });
        res.end(handoffJs);
        return;
      }
      if (url.pathname === "/handoff.css") {
        res.writeHead(200, { "Content-Type": MIME[".css"] });
        res.end(handoffCss);
        return;
      }
      if (url.pathname === "/handoff.html") {
        res.writeHead(200, { "Content-Type": MIME[".html"] });
        res.end(
          `<!doctype html><html data-ui="${url.searchParams.get("theme") === "dark" ? "dark" : "light"}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/handoff.css"></head><body style="margin:0;background:var(--bg-canvas);color:var(--ink)"><div id="root"></div><script type="module" src="/handoff.js"></script></body></html>`,
        );
        return;
      }
      if (url.pathname === "/desktop-api/v1/secrets/ai-keys") {
        res.writeHead(200, { "Content-Type": MIME[".json"] });
        res.end(JSON.stringify({ value: null }));
        return;
      }
      if (url.pathname === "/desktop-api/v1/agents") {
        const agents =
          agentMode === "detected"
            ? [
                { id: "claude", name: "Claude Code", maker: "Anthropic", docs: "https://example.com", install: null, signIn: { kind: "browser" }, canSignOut: false, installed: true, auth: "signed-in", primary: true },
                { id: "codex", name: "Codex", maker: "OpenAI", docs: "https://example.com", install: null, signIn: { kind: "browser" }, canSignOut: false, installed: true, auth: "signed-in", primary: true },
              ]
            : [{ id: "claude", name: "Claude Code", maker: "Anthropic", docs: "https://example.com", install: null, signIn: { kind: "browser" }, canSignOut: false, installed: false, auth: "signed-out", primary: true }];
        res.writeHead(200, { "Content-Type": MIME[".json"] });
        res.end(JSON.stringify({ agents, chat: true }));
        return;
      }
      if (url.pathname === "/motion.js") {
        res.writeHead(200, { "Content-Type": MIME[".js"] });
        res.end(motionJs);
        return;
      }
      if (url.pathname === "/motion.css") {
        res.writeHead(200, { "Content-Type": MIME[".css"] });
        res.end(motionCss);
        return;
      }
      if (url.pathname === "/motion-test.html") {
        res.writeHead(200, { "Content-Type": MIME[".html"] });
        res.end(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
          <script>if(!matchMedia("(prefers-reduced-motion:reduce)").matches)document.documentElement.dataset.motion="ready";</script>
          <link rel="stylesheet" href="/motion.css"></head>
          <body>
            <main style="padding:24px">
              <section style="min-height:95vh"><h1 id="hero-h1">Hero Title</h1></section>
              <section style="min-height:70vh"><div id="late-reveal" data-reveal="up">Revealed on scroll</div></section>
            </main>
            <script type="module" src="/motion.js"></script>
          </body></html>`);
        return;
      }
      // Serve built templates/blank/dist under /blank/
      if (url.pathname.startsWith("/blank")) {
        const sub = url.pathname.replace(/^\/blank\/?/, "");
        const candidate = join(BLANK_DIST, sub || "index.html");
        const target = existsSync(candidate) && !candidate.endsWith("/") ? candidate : join(BLANK_DIST, sub, "index.html");
        if (existsSync(target)) {
          let body = readFileSync(target);
          const ext = extname(target);
          if (ext === ".html") {
            body = Buffer.from(body.toString("utf8").replace(/(href|src)="\/_astro\//g, '$1="/blank/_astro/'));
          }
          res.writeHead(200, { "Content-Type": MIME[ext] ?? "application/octet-stream" });
          res.end(body);
          return;
        }
      }
      res.writeHead(404);
      res.end("Not found");
    });

    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    browser = await chromium.launch({ executablePath: CHROME, headless: true });
  }, 60_000);

  afterAll(async () => {
    await browser?.close().catch(() => undefined);
    server?.closeAllConnections?.();
    server?.close();
  }, 30_000);

  it("renders HandoffCardView cleanly in light & dark themes across 1440px, 720px, and 390px with interactive copy & marketing CTA", async () => {
    const context = await browser.newContext({ permissions: ["clipboard-read", "clipboard-write"] });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("response", (res) => {
      if (res.status() >= 400) errors.push(`http ${res.status()}: ${res.url()}`);
    });
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(`console: ${msg.text()}`);
    });
    page.on("pageerror", (err) => errors.push(`pageerror: ${err.message}`));

    try {
      for (const mode of ["detected", "none"] as const) {
        agentMode = mode;
        for (const theme of ["light", "dark"] as const) {
          for (const width of [1440, 720, 390]) {
            await page.setViewportSize({ width, height: 900 });
            await page.goto(`${origin}/handoff.html?theme=${theme}`, { waitUntil: "networkidle" });
            const card = page.locator("[data-handoff-card]");
            await card.waitFor({ state: "visible", timeout: 5000 });

            const agentText = await page.locator("[data-handoff-agents]").innerText();
            if (mode === "detected") {
              expect(agentText).toContain("Paste this prompt into Claude Code or Codex on this computer");
            } else {
              expect(agentText).toContain("Shopify, WooCommerce, or Next.js on Cloudflare");
            }

            const layout = await page.evaluate(() => {
              const cardEl = document.querySelector("[data-handoff-card]")!;
              const copyBtn = document.querySelector("[data-handoff-copy]")!;
              const mktBtn = document.querySelector("[data-handoff-marketing]")!;
              const ta = document.querySelector("[data-handoff-prompt]")!;
              const cr = cardEl.getBoundingClientRect();
              const br1 = copyBtn.getBoundingClientRect();
              const br2 = mktBtn.getBoundingClientRect();
              const tr = ta.getBoundingClientRect();
              return {
                docOverflow: document.documentElement.scrollWidth > window.innerWidth,
                cardOverflow: cardEl.scrollWidth > cardEl.clientWidth + 1,
                copyHeight: br1.height,
                mktHeight: br2.height,
                copyInside: br1.right <= cr.right + 1 && br1.left >= cr.left - 1,
                mktInside: br2.right <= cr.right + 1 && br2.left >= cr.left - 1,
                taInside: tr.right <= cr.right + 1,
                taReadOnly: (ta as HTMLTextAreaElement).readOnly,
              };
            });

            expect(layout.docOverflow, `${mode}/${theme}/${width} docOverflow`).toBe(false);
            expect(layout.cardOverflow, `${mode}/${theme}/${width} cardOverflow`).toBe(false);
            expect(layout.copyInside, `${mode}/${theme}/${width} copyInside`).toBe(true);
            expect(layout.mktInside, `${mode}/${theme}/${width} mktInside`).toBe(true);
            expect(layout.taInside, `${mode}/${theme}/${width} taInside`).toBe(true);
            expect(layout.taReadOnly).toBe(true);
            expect(Math.abs(layout.copyHeight - layout.mktHeight)).toBeLessThanOrEqual(1.5);
          }
        }
      }

      // Verify interactive Copy prompt -> "Copied" and Build the marketing site here button
      await page.setViewportSize({ width: 1440, height: 900 });
      agentMode = "detected";
      await page.goto(`${origin}/handoff.html?theme=light`, { waitUntil: "networkidle" });
      await page.locator("[data-handoff-copy]").click();
      await page.waitForFunction(() => document.querySelector("[data-handoff-copy]")?.textContent?.includes("Copied"));
      const clipText = await page.evaluate(() => navigator.clipboard.readText());
      expect(clipText).toContain("Next.js e-commerce store");

      await page.locator("[data-handoff-marketing]").click();
      await page.locator("[data-sent-marketing]").waitFor({ state: "visible" });
      expect(await page.locator("[data-sent-marketing]").innerText()).toContain("SEO/AEO marketing site");
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("verifies templates/blank built output and motion.css/motion.ts scroll reveals & reduced-motion in Chrome", async () => {
    const errors: string[] = [];
    const page = await browser.newPage();
    page.on("response", (res) => {
      if (res.status() >= 400) errors.push(`http ${res.status()}: ${res.url()}`);
    });
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(`console: ${msg.text()}`);
    });
    page.on("pageerror", (err) => errors.push(`pageerror: ${err.message}`));

    try {
      // 1. Check built templates/blank/dist if present
      if (existsSync(join(BLANK_DIST, "index.html"))) {
        for (const path of ["/blank/", "/blank/thanks/"]) {
          for (const width of [1440, 390]) {
            await page.setViewportSize({ width, height: 900 });
            await page.goto(`${origin}${path}`, { waitUntil: "networkidle" });
            const stats = await page.evaluate(() => ({
              overflow: document.documentElement.scrollWidth > window.innerWidth,
              h1Opacity: getComputedStyle(document.querySelector("h1")!).opacity,
            }));
            expect(stats.overflow, `${path}@${width}`).toBe(false);
            expect(stats.h1Opacity, `${path}@${width}`).toBe("1");
          }
        }
      }

      // 2. Check templates/blank motion kit scroll reveal & reduced-motion
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await page.goto(`${origin}/motion-test.html`, { waitUntil: "networkidle" });
      expect(await page.evaluate(() => document.documentElement.dataset.motion)).toBe("ready");
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      await page.waitForFunction(
        () => document.getElementById("late-reveal")?.getAttribute("data-reveal-state") === "in" &&
          getComputedStyle(document.getElementById("late-reveal")!).opacity === "1",
        { timeout: 4000 },
      );

      // Reduced motion: immediate visibility without scroll reveal gating
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.goto(`${origin}/motion-test.html`, { waitUntil: "networkidle" });
      const reduced = await page.evaluate(() => ({
        marker: document.documentElement.dataset.motion ?? null,
        lateOpacity: getComputedStyle(document.getElementById("late-reveal")!).opacity,
      }));
      expect(reduced.marker).toBeNull();
      expect(reduced.lateOpacity).toBe("1");
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  }, 60_000);
});
