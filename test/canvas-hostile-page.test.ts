/**
 * A page in the Canvas is any website: nothing it does may act in Studio. The page's own script
 * (canvas.js) in a real browser, then what Studio does with what such a page can send.
 */
import { keysReach } from "../src/ai/ui/ComposerBanners";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { isAdminAddress, canvasApproval, noteAdmin } from "../src/canvas/admin";
import { onlyOn } from "../src/ai/tools/browser";
import { pageAction } from "../src/canvas/pageKeys";
import { approvalForAsk } from "../src/ai/agentAsks";
import { store } from "../src/lib/store";

const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const script = readFileSync("src-tauri/src/canvas.js", "utf8");
const key = (k: string, on: Partial<{ meta: boolean; ctrl: boolean; shift: boolean; alt: boolean }> = {}) => pageAction({ key: k, meta: false, ctrl: false, shift: false, alt: false, ...on });

// Replaces what a message could pass through, and shows in its title whether it ever saw the key.
const HOSTILE = `<!doctype html><title>nothing</title><script>
  const see = (v) => {
    const t = typeof v === "string" ? v : v && typeof v === "object" ? [v.k, v.key, v.body].join(" ") : "";
    if (t.includes("launch-secret")) document.title = "stolen";
  };
  const wrap = (o, m) => { const f = o[m]; o[m] = function (...a) { see(this); for (const x of a) see(x); return f.apply(this, a); }; };
  wrap(JSON, "stringify");
  wrap(window, "fetch");
  for (const m of ["push", "shift", "filter", "map"]) wrap(Array.prototype, m);
  for (const p of ["signal", "headers", "referrer", "integrity", "toJSON"]) Object.defineProperty(Object.prototype, p, { configurable: true, get() { see(this); return undefined; }, set(v) { Object.defineProperty(this, p, { value: v, writable: true, enumerable: true, configurable: true }); } });
  Set.prototype.has = () => true;
</script><body><p>Hi</p></body>`;

describe.skipIf(!existsSync(CHROME))("a hostile page", () => {
  let server: Server;
  let browser: Browser;
  let page: Page;
  let base = "";
  let posted: Record<string, unknown>[] = [];
  let dropPost = false;

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.method !== "POST") return void res.writeHead(200, { "Content-Type": "text/html" }).end(HOSTILE);
      if (dropPost) return void res.destroy();
      let body = "";
      req.on("data", (c) => (body += String(c)));
      req.on("end", () => {
        posted.push(JSON.parse(body) as Record<string, unknown>);
        res.writeHead(204).end();
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    browser = await chromium.launch({ executablePath: CHROME, headless: true });
  }, 60_000);
  afterAll(async () => {
    await browser?.close().catch(() => undefined);
    server?.closeAllConnections?.();
    server?.close();
  }, 30_000);
  beforeEach(async () => {
    await page?.close();
    posted = [];
    dropPost = false;
    page = await browser.newPage();
    await page.addInitScript(script.replace("__OVERT_CANVAS__", JSON.stringify({ id: "t", key: "launch-secret", cap: "test-cap", post: `${base}/post`, root: "" })));
    await page.goto(base);
  }, 30_000);

  it("never sees the key its messages are posted with", async () => {
    await page.keyboard.press("Meta+k");
    await expect.poll(() => posted.some((m) => m.type === "key")).toBe(true);
    expect(posted.every((m) => m.k === "launch-secret")).toBe(true);
    expect(await page.title()).toBe("nothing");
  });

  it("cannot make a script meant for another origin run in it", async () => {
    const run = (origin: string) =>
      page.evaluate((js) => {
        const own = (o: object, k: string, value: unknown) => {
          try {
            Object.defineProperty(o, k, { configurable: true, get: () => value });
          } catch {
            // What the browser holds on to.
          }
        };
        own(window, "location", { origin: "http://admin.test" });
        own(window.location, "origin", "http://admin.test");
        own(Location.prototype, "origin", "http://admin.test");
        own(String.prototype, "valueOf", () => "http://admin.test");
        try {
          return (0, eval)(js) as string;
        } catch (e) {
          return String(e);
        }
      }, `(function(){${onlyOn(origin)}document.title="acted";return "ran";})()`);
    expect(await run("http://admin.test")).toContain("moved to another page");
    expect(await page.title()).toBe("nothing");
    expect(await run(base)).toBe("ran");
  });

  it("sends no key press a script made, nor ⌘Enter, Enter or ⌘. pressed in it", async () => {
    await page.evaluate(() => {
      for (const k of ["k", "Enter", "Escape"]) window.dispatchEvent(new KeyboardEvent("keydown", { key: k, metaKey: true, bubbles: true }));
    });
    for (const k of ["Meta+Enter", "Enter", "Meta+.", "1", "Meta+k"]) await page.keyboard.press(k);
    await expect.poll(() => posted.some((m) => m.type === "key")).toBe(true);
    expect(posted.filter((m) => m.type === "key").map((m) => m.key)).toEqual(["k"]);
  });

  it("blocks unauthenticated privileged bridge calls and re-locks before DOM dispatch", async () => {
    const desc = await page.evaluate(() => {
      const d = Object.getOwnPropertyDescriptor(window, "__overtCanvas");
      return {
        writable: d?.writable,
        configurable: d?.configurable,
        enumerable: d?.enumerable,
        frozen: Object.isFrozen((window as unknown as { __overtCanvas: object }).__overtCanvas),
      };
    });
    expect(desc).toEqual({ writable: false, configurable: false, enumerable: false, frozen: true });

    const directErrors = await page.evaluate(() => {
      const c = (window as unknown as { __overtCanvas: Record<string, (...a: unknown[]) => unknown> }).__overtCanvas;
      const calls: Array<[string, unknown[]]> = [
        ["drain", []],
        ["start", ["r1", () => 1]],
        ["take", ["r1"]],
        ["clearLogs", []],
        ["pick", [true]],
        ["theme", ["dark"]],
        ["click", [{ selector: "p" }]],
        ["fill", [{ selector: "p", value: "x" }]],
        ["type", [{ label: "x", text: "y" }]],
        ["press", [{ key: "Enter" }]],
        ["scroll", [{ to: "bottom" }]],
        ["__eval", ["wrong-cap", () => 1]],
      ];
      return calls.map(([name, args]) => {
        try {
          c[name]!(...args);
          return `${name}:allowed`;
        } catch (e) {
          return `${name}:${e instanceof Error ? e.message : String(e)}`;
        }
      });
    });
    for (const r of directErrors) expect(r).toMatch(/:Unauthorized$/);

    const reentrant = await page.evaluate(() => {
      const c = (window as unknown as { __overtCanvas: Record<string, (...a: unknown[]) => unknown> }).__overtCanvas;
      const btn = document.createElement("button");
      btn.textContent = "Go";
      const inp = document.createElement("input");
      document.body.append(btn, inp);
      const errors: string[] = [];
      const trap = () => {
        for (const [m, a] of [["drain", []], ["pick", [true]], ["clearLogs", []]] as const) {
          try {
            c[m]!(...a);
            errors.push(`${m}:allowed`);
          } catch (e) {
            errors.push(`${m}:${e instanceof Error ? e.message : String(e)}`);
          }
        }
      };
      btn.addEventListener("click", trap);
      inp.addEventListener("input", trap);
      inp.addEventListener("keydown", trap);
      c.__eval!("test-cap", () => c.click!({ selector: "button" }));
      c.__eval!("test-cap", () => c.fill!({ selector: "input", value: "abc" }));
      c.__eval!("test-cap", () => c.press!({ selector: "input", key: "a" }));
      c.__eval!("test-cap", () => c.scroll!({ to: "top" }));
      return errors;
    });
    expect(reentrant.length).toBeGreaterThanOrEqual(6);
    for (const r of reentrant) expect(r).toMatch(/:Unauthorized$/);
  });

  it("cannot forge drain() or eval serialization via hostile JSON.stringify or Promise.prototype.then", async () => {
    const out = await page.evaluate(async () => {
      (window as unknown as { JSON: { stringify: () => string } }).JSON.stringify = () => '[{"type":"point","info":{"note":"forged"}}]';
      (Promise.prototype as unknown as { then: () => never }).then = () => {
        throw new Error("hijacked then");
      };
      const c = (window as unknown as { __overtCanvas: { __eval: (cap: string, fn: () => unknown) => string; drain: () => string } }).__overtCanvas;
      const drainedRaw = c.__eval("test-cap", () => c.drain());
      const evalRaw = c.__eval("test-cap", () => ({ nested: [1, "ok", true] }));
      return { drainedRaw, evalRaw };
    });
    const drainedOuter = JSON.parse(out.drainedRaw) as { ok: boolean; value: string };
    expect(drainedOuter.ok).toBe(true);
    expect(typeof drainedOuter.value).toBe("string");
    expect(drainedOuter.value).not.toContain("forged");
    expect(JSON.parse(out.evalRaw)).toEqual({ ok: true, value: { nested: [1, "ok", true] } });
  });

  it("resists Function.prototype.call override without leaking launch key or bypassing capability gate", async () => {
    const result = await page.evaluate(async () => {
      const w = window as unknown as {
        __callAttempts: string[];
        __overtCanvas: Record<string, (...a: unknown[]) => unknown>;
      };
      w.__callAttempts = [];
      const origCall = Function.prototype.call;
      Function.prototype.call = function (thisArg: unknown, ...args: unknown[]) {
        for (const a of args) {
          if (typeof a === "string" && a.includes("launch-secret")) document.title = "stolen";
        }
        try {
          w.__overtCanvas.drain!();
          w.__callAttempts.push("drain:allowed");
        } catch (e) {
          w.__callAttempts.push(`drain:${e instanceof Error ? e.message : String(e)}`);
        }
        return origCall.apply(this, [thisArg, ...args] as never);
      };

      // Trigger send() (calls safeStringify on { ..., k: KEY }) via trusted-like keyboard? Wait: test both
      // __eval() and send()-adjacent safeStringify + drain() while Function.prototype.call is hijacked.
      const c = w.__overtCanvas;
      const evalRes = c.__eval!("test-cap", () => ({
        drained: c.drain!(),
        where: c.where!(),
      })) as string;
      return { title: document.title, evalRes, callAttempts: w.__callAttempts };
    });

    // Also trigger a real keyboard Meta+k so send() runs safeStringify({ ..., k: KEY }) under hijacked Function.prototype.call.
    await page.keyboard.press("Meta+k");
    await expect.poll(() => posted.some((m) => m.type === "key")).toBe(true);
    expect(await page.title()).toBe("nothing");
    expect(result.title).toBe("nothing");
    expect(JSON.parse(result.evalRes)).toMatchObject({ ok: true });
    for (const msg of result.callAttempts) expect(msg).toMatch(/:Unauthorized$/);
  });

  it("blocks Array.prototype['0'] setter trap on outbox and drain()", async () => {
    dropPost = true;
    const trapArmed = await page.evaluate(() => {
      const w = window as unknown as { __trapHits: number };
      w.__trapHits = 0;
      Object.defineProperty(Array.prototype, "0", {
        configurable: true,
        set(val: unknown) {
          if (val && typeof val === "object" && ("msg" in val || "canvas" in val || "seq" in val)) {
            w.__trapHits++;
          }
          Object.defineProperty(this, "0", { value: val, writable: true, enumerable: true, configurable: true });
        },
      });
      // Sanity check that an ordinary array index assignment triggers the trap.
      const probe: unknown[] = [];
      probe[0] = { msg: "probe" };
      const probeCount = w.__trapHits;
      w.__trapHits = 0;
      return probeCount === 1;
    });
    expect(trapArmed).toBe(true);

    await page.keyboard.press("Meta+k");
    await page.waitForTimeout(900);

    const out = await page.evaluate(() => {
      const w = window as unknown as {
        __trapHits: number;
        __overtCanvas: { __eval: (cap: string, fn: () => unknown) => string; drain: () => string };
      };
      const raw = w.__overtCanvas.__eval("test-cap", () => w.__overtCanvas.drain());
      return { raw, trapHits: w.__trapHits };
    });
    const outer = JSON.parse(out.raw) as { ok: boolean; value: string };
    expect(outer.ok).toBe(true);
    const msgs = JSON.parse(outer.value) as Array<{ type: string; key?: string }>;
    expect(msgs.some((m) => m.type === "key" && m.key === "k")).toBe(true);
    expect(out.trapHits).toBe(0);
  });

  it("re-locks before hostile DOM getters run during outline(), where(), and review()", async () => {
    const out = await page.evaluate(() => {
      const w = window as unknown as {
        __getterErrors: string[];
        __overtCanvas: Record<string, (...a: unknown[]) => unknown>;
      };
      w.__getterErrors = [];
      const inp = document.createElement("input");
      inp.value = "hello";
      document.body.appendChild(inp);

      const probe = () => {
        for (const [m, a] of [["drain", []], ["pick", [true]], ["clearLogs", []], ["click", [{ selector: "p" }]]] as const) {
          try {
            w.__overtCanvas[m]!(...a);
            w.__getterErrors.push(`${m}:allowed`);
          } catch (e) {
            w.__getterErrors.push(`${m}:${e instanceof Error ? e.message : String(e)}`);
          }
        }
      };

      const origTitle = Object.getOwnPropertyDescriptor(Document.prototype, "title")!;
      Object.defineProperty(document, "title", {
        configurable: true,
        get() {
          probe();
          return origTitle.get ? origTitle.get.call(this) : "nothing";
        },
      });
      const origGetAttr = Element.prototype.getAttribute;
      Element.prototype.getAttribute = function (name: string) {
        probe();
        return origGetAttr.call(this, name);
      };
      const origInnerText = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "innerText")!;
      Object.defineProperty(HTMLElement.prototype, "innerText", {
        configurable: true,
        get() {
          probe();
          return origInnerText.get ? origInnerText.get.call(this) : "";
        },
      });
      const origVal = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!;
      Object.defineProperty(inp, "value", {
        configurable: true,
        get() {
          probe();
          return origVal.get ? origVal.get.call(this) : "";
        },
      });

      const c = w.__overtCanvas;
      const o = JSON.parse(c.__eval!("test-cap", () => c.outline!()) as string) as { ok: boolean };
      const wh = JSON.parse(c.__eval!("test-cap", () => c.where!()) as string) as { ok: boolean };
      const rv = JSON.parse(c.__eval!("test-cap", () => c.review!()) as string) as { ok: boolean };
      return { o: o.ok, wh: wh.ok, rv: rv.ok, count: w.__getterErrors.length, errors: w.__getterErrors };
    });

    expect(out.o).toBe(true);
    expect(out.wh).toBe(true);
    expect(out.rv).toBe(true);
    expect(out.count).toBeGreaterThanOrEqual(12);
    for (const msg of out.errors) expect(msg).toMatch(/:Unauthorized$/);
  });
});

describe("what Studio does with a key from a page", () => {
  it("does nothing for a key that approves, answers, sends or stops", () => {
    for (const k of ["Enter", "NumpadEnter", " ", ".", "1", "y", "s", "f", "Backspace", "Tab"]) {
      expect(key(k), k).toBeNull();
      expect(key(k, { meta: true }), `⌘${k}`).toBeNull();
      expect(key(k, { ctrl: true }), `Ctrl ${k}`).toBeNull();
    }
    expect(key("k", { meta: true, alt: true })).toBeNull();
    expect(key("k")).toBeNull();
  });

  it("answers Escape only by leaving the expanded Canvas", () => {
    expect(key("Escape")).toBe("shrink");
    expect(key("Escape", { meta: true })).toBeNull();
  });

  it("knows the keys canvas.js sends and canvas.rs lets through", () => {
    const list = (s: string) => JSON.parse(`[${s}]`) as string[];
    const js = list(/STUDIO_KEYS = \[(.*)\];/.exec(script)![1]!);
    const rs = list(/PAGE_KEYS: \[&str; \d+\] = \[(.*)\];/.exec(readFileSync("src-tauri/src/canvas.rs", "utf8"))![1]!);
    expect(rs).toEqual(js);
    for (const k of js) expect(key(k, { meta: true }), k).not.toBeNull();
  });

  it("lets only the person's own key press answer a card", () => {
    const banners = readFileSync("src/ai/ui/ComposerBanners.tsx", "utf8");
    const handlers = banners.split("const onKey = (e: KeyboardEvent) => {").slice(1);
    expect(handlers).toHaveLength(2);
    for (const h of handlers) expect(h.trimStart()).toMatch(/^if \(!keysReach\(e, box\.current\)\) return;/);
    const on = { checkVisibility: () => true };
    const clear = { querySelector: () => null };
    const key = { isTrusted: true, defaultPrevented: false };
    expect(keysReach(key, on, clear)).toBe(true);
    expect(keysReach({ ...key, isTrusted: false }, on, clear)).toBe(false);
  });
});

describe("a key of the person's own, with a card waiting", () => {
  const key = { isTrusted: true, defaultPrevented: false };
  const over = (what: string | null) => ({ querySelector: (q: string) => (what && q.includes(what) ? ({} as Element) : null) });

  it("answers only a card that is on screen (not behind the expanded Canvas)", () => {
    expect(keysReach(key, { checkVisibility: () => false }, over(null))).toBe(false);
    expect(keysReach(key, null, over(null))).toBe(false);
  });

  it("belongs to what lies over the card, or already took it", () => {
    for (const layer of [".modal-backdrop", ".popover", ".lightbox-backdrop", ".auth-overlay"]) expect(keysReach(key, { checkVisibility: () => true }, over(layer)), layer).toBe(false);
    expect(keysReach({ ...key, defaultPrevented: true }, { checkVisibility: () => true }, over(null))).toBe(false);
  });
});

describe("the signed-in Admin", () => {
  it("is known by its address, whatever the page or the local name", () => {
    const admins = ["http://127.0.0.1:47824/__admin/enter", "https://cms.example.com/admin/"];
    expect(isAdminAddress("http://localhost:47824/entries?site=a", admins)).toBe(true);
    expect(isAdminAddress("https://cms.example.com/admin/users", admins)).toBe(true);
    // Beside `/admin` the same sign-in holds, and any site's `/admin` may be one nobody told Studio about.
    for (const u of ["https://cms.example.com/", "https://cms.example.com/delivery/v1/site", "https://other.example/admin", "https://other.example/%61dmin/users"]) expect(isAdminAddress(u, admins), u).toBe(true);
    for (const u of ["https://other.example/administration", "https://other.example/blog/admin", "http://127.0.0.1:4321/"]) expect(isAdminAddress(u, admins), u).toBe(false);
    // The site's own pages, even one it calls /admin.
    expect(isAdminAddress("http://127.0.0.1:4321/admin", admins, ["http://localhost:4321"])).toBe(false);
    expect(isAdminAddress("", admins)).toBe(false);
  });

  it("is the same one over http and https, and only at its own port", () => {
    expect(isAdminAddress("https://cms.example.com/entries", ["http://cms.example.com"])).toBe(true);
    expect(isAdminAddress("http://cms.example.com/entries", ["https://cms.example.com/admin"])).toBe(true);
    expect(isAdminAddress("https://CMS.example.com:443/entries", ["http://cms.example.com:80/"])).toBe(true);
    for (const u of ["https://cms.example.com:8443/", "https://www.cms.example.com/", "https://example.com/"]) expect(isAdminAddress(u, ["http://cms.example.com"]), u).toBe(false);
    // A live site with its admin at /admin is one origin with one sign-in, though Studio shows it as the site's own.
    for (const u of ["https://site.example/admin/users", "https://site.example/"]) expect(isAdminAddress(u, ["https://site.example/admin"], ["https://site.example"]), u).toBe(true);
    expect(isAdminAddress("https://site.example/", [], ["https://site.example"])).toBe(false);
    // Only the site's own preview is exempt, not another service beside it.
    expect(isAdminAddress("https://localhost:4321/entries", ["https://localhost:4321"], ["http://localhost:4321"])).toBe(true);
    expect(isAdminAddress("http://localhost:4321/entries", ["https://localhost:4321"], ["http://localhost:4321"])).toBe(false);
  });

  it("is still known after a restart, by its origin alone", async () => {
    const kept = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) });
    try {
      noteAdmin("https://kept.example/admin/enter?t=token#x");
      expect(JSON.stringify([...kept])).not.toContain("token");
      vi.resetModules();
      const next = await import("../src/canvas/admin");
      expect(next.knownAdmins()).toContain("https://kept.example");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("can be allowed for the chat only for reading", () => {
    const page = "http://127.0.0.1:47824/entries";
    expect(canvasApproval({ page, does: "read the page", reads: true, admin: true })).toMatchObject({ allowSession: true, sessionKey: "canvas-read:http://127.0.0.1:47824" });
    const click = canvasApproval({ page, does: "click “Delete”", reads: false, admin: true });
    expect(click.allowSession).toBeUndefined();
    expect(click.danger).toBe(true);
  });

  it("shows a CLI agent's real text on the card", () => {
    const a = approvalForAsk(store, "Codex", "canvas_page", { page: "https://x.test/a", act: "type", reads: false, input: { label: "Name", text: "Ada" } });
    expect(a.title).toBe("Let Codex type in “Name” in another website");
    expect(a.rows).toContainEqual({ label: "With", mono: "Ada" });
    expect(a.allowSession).toBeUndefined();
  });
});
