import { existsSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

// The Canvas's own script (src-tauri/src/canvas.js) in a real page: what the AI's typing does there,
// and what "Point to ask" tells the chat about it.
const CHROME = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find((p) => p && existsSync(p));

const PIXELS = `data:image/png;base64,${"iVBORw0KGgo".repeat(20)}`;
const HTML = `<!doctype html><title>Contact</title><body style="margin:0;height:3000px;width:2400px">
<h1 id="title" style="padding:4px 9px;opacity:0;color:red">Hello</h1>
<form id="f" onsubmit="event.preventDefault();window.sent=(window.sent||0)+1">
  <label>Email address <input id="email" type="email"></label>
  <input id="phone" placeholder="Phone number">
  <label for="msg">Message</label><textarea id="msg" style="display:block;width:200px;height:60px"></textarea>
  <input type="password" value="hunter2"><input type="hidden" name="csrf" value="abc123token">
  <img alt="Logo" src="${PIXELS}"><script>window.key="inline-secret"</script>
</form>
<div id="box" style="width:300px;height:200px">Box</div>
</body>`;

describe.skipIf(!CHROME)("the Canvas's script in a page", () => {
  let browser: Browser;
  let server: Server;
  let base = "";
  let page: Page;
  let posted: Array<{ type: string; info?: Record<string, never> }> = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.method === "POST") {
        let body = "";
        req.on("data", (d) => (body += d));
        req.on("end", () => {
          posted.push(JSON.parse(body));
          res.end();
        });
        return;
      }
      res.setHeader("content-type", "text/html");
      res.end(HTML);
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    browser = await chromium.launch({ executablePath: CHROME, headless: true });
  }, 60_000);
  afterAll(async () => {
    await page?.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
    server?.closeAllConnections?.();
    server?.close();
  }, 30_000);
  beforeEach(async () => {
    await page?.close();
    posted = [];
    page = await browser.newPage({ viewport: { width: 900, height: 700 } });
    const config = JSON.stringify({ id: "t", key: "k", cap: "test-cap", post: `${base}/post`, root: "" });
    // The picker's panel sits in a closed shadow root: opened here so the test can press its buttons.
    await page.addInitScript(`{const a=Element.prototype.attachShadow;Element.prototype.attachShadow=function(){return a.call(this,{mode:"open"})}}`);
    await page.addInitScript(readFileSync("src-tauri/src/canvas.js", "utf8").replace("__OVERT_CANVAS__", config));
    await page.goto(base);
  }, 30_000);

  const canvas = async <T = string>(call: string): Promise<T> => {
    const raw = await page.evaluate(`window.__overtCanvas.__eval("test-cap",function(){return window.__overtCanvas.${call};})`);
    const parsed = JSON.parse(raw as string) as { ok: boolean; value: T; error?: string };
    if (!parsed.ok) throw new Error(parsed.error || "Canvas call failed");
    return parsed.value;
  };
  const picked = async () => {
    await expect.poll(() => posted.find((m) => m.type === "point"), { timeout: 5000 }).toBeTruthy();
    return posted.find((m) => m.type === "point")!.info as unknown as Record<string, any>;
  };
  const addToChat = () => page.locator("#overt-canvas-pick .pn [data-act=send]").click();

  it("types in the field with the label asked for, never looking for the words it types", async () => {
    expect(await canvas(`type({label:"Email address",text:"Hello"})`)).toContain("Email address");
    await canvas(`type({label:"phone",text:"0800"})`);
    expect(await page.inputValue("#email")).toBe("Hello");
    expect(await page.inputValue("#phone")).toBe("0800");
    // With no target, the field that has the focus.
    await page.focus("#msg");
    await canvas(`type({text:"Hi there"})`);
    expect(await page.inputValue("#msg")).toBe("Hi there");
    await expect(canvas(`type({label:"Fax",text:"1"})`)).rejects.toThrow(/No field on the page is labeled/);
  });

  it("submits the form after typing, from a text area too", async () => {
    await canvas(`type({label:"Message",text:"Done",submit:true})`);
    expect(await page.inputValue("#msg")).toBe("Done");
    expect(await page.evaluate("window.sent")).toBe(1);
  });

  it("leaves private fields, embedded files and scripts out of what the chat is given", async () => {
    await canvas("pick(true)");
    const form = (await page.locator("#f").boundingBox())!;
    await page.mouse.click(880, form.y + 3);
    await addToChat();
    const info = await picked();
    expect(info.selector).toContain("#f");
    for (const secret of ["hunter2", "abc123token", "iVBORw0KGgo", "inline-secret"]) expect(info.html).not.toContain(secret);
    // The page itself keeps them.
    expect(await page.inputValue("input[type=password]")).toBe("hunter2");
  });

  it("tells Studio of a person's click in the page, not of the assistant's own", async () => {
    await canvas(`click({text:"Send"})`).catch(() => undefined);
    await page.evaluate(() => document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
    await page.waitForTimeout(300);
    expect(posted.filter((m) => m.type === "focus")).toEqual([]);
    await page.mouse.click(5, 600);
    await expect.poll(() => posted.filter((m) => m.type === "focus").length, { timeout: 5000 }).toBe(1);
  });

  it("reports a region where it is on the page, with no element, and swallows the whole drag", async () => {
    await page.evaluate(() => {
      const w = window as unknown as { heard: string[] };
      w.heard = [];
      for (const t of ["pointerdown", "pointerup", "click"]) document.body.addEventListener(t, () => w.heard.push(t));
      scrollTo(500, 400);
    });
    await canvas("pick(true)");
    await page.mouse.move(200, 300);
    await page.locator("[data-act=mode-region]").click();
    await page.mouse.move(100, 200);
    await page.mouse.down();
    await page.mouse.move(260, 300, { steps: 3 });
    await page.mouse.up();
    await addToChat();
    const info = await picked();
    expect(info.region).toEqual({ x: 600, y: 600, width: 160, height: 100 });
    expect(info.box).toEqual(info.region);
    expect(info.selector).toBe("body");
    expect(await page.evaluate("window.heard")).toEqual([]);
  });

  it("sends the lines that were drawn, for the picture", async () => {
    await canvas("pick(true)");
    await page.locator("[data-act=mode-draw]").click();
    await page.mouse.move(300, 300);
    await page.mouse.down();
    await page.mouse.move(340, 320);
    await page.mouse.up();
    await addToChat();
    const info = await picked();
    expect(info.strokes).toEqual([[[300, 300], [340, 320]]]);
    expect(info.viewport).toEqual({ width: 900, height: 700 });
  });

  it("changes one side at a time, reads a clear element as 0%, and puts the page back", async () => {
    const before = await page.getAttribute("#title", "style");
    await canvas("pick(true)");
    await page.mouse.click(40, 40);
    await page.locator("[data-act=toggle-style]").click();
    expect(await page.inputValue("[data-style=opacity]")).toBe("0");
    await page.fill("[data-style=padding-top]", "30");
    expect(await page.evaluate(() => getComputedStyle(document.querySelector("#title")!).padding)).toBe("30px 9px 4px");
    await addToChat();
    const info = await picked();
    expect(info.styleChanges).toEqual([expect.objectContaining({ property: "padding-top", previousValue: "4px", value: "30px" })]);
    expect(await page.getAttribute("#title", "style")).toBe(before);
  });

  it("drops what was picked and tried when the page moves on", async () => {
    const before = await page.getAttribute("#title", "style");
    await canvas("pick(true)");
    await page.mouse.click(40, 40);
    await page.locator("[data-act=toggle-style]").click();
    await page.fill("[data-style=padding-top]", "30");
    await page.evaluate(() => history.pushState({}, "", "/next"));
    await expect.poll(() => page.getAttribute("#title", "style")).toBe(before);
    expect(await page.locator("#overt-canvas-pick .sel-box").count()).toBe(0);
    expect(await canvas<boolean>("picking()")).toBe(true);
  });
});
