import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser, type Page } from "playwright-core";
import { build } from "vite";
import react from "@vitejs/plugin-react";

const CHROME = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find((p) => p && existsSync(p));

describe.skipIf(!CHROME)("SelectionQuoteBar comment popover dismissal", () => {
  let server: Server;
  let browser: Browser;
  let origin = "";

  beforeAll(async () => {
    const virtualEntry = {
      name: "virtual-quote-entry",
      resolveId(id: string) {
        if (id === "virtual:quote-entry.js") return "\0virtual:quote-entry.js";
      },
      load(id: string) {
        if (id !== "\0virtual:quote-entry.js") return;
        return `
          import { createElement, useRef } from "react";
          import { createRoot } from "react-dom/client";
          import { SelectionQuoteBar } from ${JSON.stringify(new URL("../src/ai/ui/SelectionQuoteBar.tsx", import.meta.url).pathname)};
          function Harness() {
            const box = useRef(null);
            return createElement(
              "div",
              { style: { height: "2000px", padding: "80px" } },
              createElement(
                "div",
                { ref: box, id: "chat-container", style: { height: "220px", overflowY: "auto" } },
                createElement("div", { className: "msg-assistant" }, createElement("p", { id: "reply-text" }, "Selectable assistant response text for testing quote and comment popover.")),
                createElement("div", { style: { height: "600px" } }),
              ),
              createElement("button", { id: "outside-btn", type: "button" }, "Outside"),
              createElement(SelectionQuoteBar, { containerRef: box, onQuote: () => undefined, onSendComment: () => undefined }),
            );
          }
          createRoot(document.getElementById("root")).render(createElement(Harness));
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
        rollupOptions: { input: "virtual:quote-entry.js" },
      },
    });
    const chunk = (Array.isArray(out) ? out[0] : out) as { output: Array<{ type: string; code?: string }> };
    const js = chunk.output.find((o) => o.type === "chunk")?.code ?? "";
    server = createServer((req, res) => {
      if (req.url === "/entry.js") {
        res.writeHead(200, { "Content-Type": "application/javascript" });
        res.end(js);
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end('<!doctype html><style>.quote-popover,.quote-comment-pop{position:fixed}</style><body><div id="root"></div><script type="module" src="/entry.js"></script></body>');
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

  async function openCommentPopover(page: Page) {
    await page.evaluate(() => {
      const p = document.getElementById("reply-text")!;
      const range = document.createRange();
      range.selectNodeContents(p);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
    });
    const commentBtn = page.locator("[data-comment-selection]");
    await commentBtn.waitFor({ state: "visible", timeout: 3000 });
    await commentBtn.click();
    await page.locator("[data-quote-comment]").waitFor({ state: "visible", timeout: 3000 });
  }

  it("closes comment popover on outside pointerdown, scroll, and global Escape", async () => {
    const page = await browser.newPage();
    page.on("pageerror", (err) => {
      throw err;
    });
    page.on("console", (m) => {
      if (m.type() === "error") console.error("CONSOLE:", m.text());
    });
    try {
      await page.goto(`${origin}/test.html`, { waitUntil: "domcontentloaded" });
      await page.locator("#reply-text").waitFor({ state: "visible", timeout: 5000 });

      // 1. Outside pointerdown dismisses the open comment popover.
      await openCommentPopover(page);
      await page.locator("#outside-btn").click();
      await page.locator("[data-quote-comment]").waitFor({ state: "detached", timeout: 3000 });

      // 2. Scroll dismisses the open comment popover.
      await openCommentPopover(page);
      await page.evaluate(() => {
        const container = document.getElementById("chat-container")!;
        container.scrollTop = 120;
      });
      await page.locator("[data-quote-comment]").waitFor({ state: "detached", timeout: 3000 });
      await page.waitForTimeout(50);

      // 3. Global Escape dismisses the open comment popover even when input does not have focus.
      await openCommentPopover(page);
      await page.locator("[data-quote-comment] button[type=submit]").focus();
      await page.keyboard.press("Escape");
      await page.locator("[data-quote-comment]").waitFor({ state: "detached", timeout: 3000 });
    } finally {
      await page.close();
    }
  }, 30_000);
});
