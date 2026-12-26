/**
 * The Canvas's browser, for the AI (desktop app only): it sees the site as it runs (a screenshot,
 * the page's outline with a ref for each element and, on the dev server, the file and line each
 * comes from), uses it as a visitor would (click, type, keys, scroll, hover, go to a page, wait for
 * something), and reads what a developer would (the console, the network, a script's value, the
 * dev server's own output). It works on the canvas in front, opening the Canvas when it is closed.
 *
 * Every tool waits for the page to settle first: just after a code change the dev server reloads
 * the page, so a look right away would show the old one.
 */
import { adminAddresses, canvasApproval, isAdminAddress } from "../../canvas/admin";
import { canvasApi, canvasController, canvasStateOf, devServer, hasDevServer, hasNativeCanvas, isViewOpen, openCanvas, viewFailure, type DevLogLine } from "../../desktop/browser";
import { store } from "../../lib/store";
import type { Data } from "../../lib/types";
import { lastWorkspaceCodeChange, workspacePreviewState } from "../../lib/workspace";
import { int, obj, str, text, ToolError, type ToolDef, type ToolEnv } from "./kit";

const unfit = () => (hasNativeCanvas() ? null : "The Canvas's browser tools need the OvertCMS Studio desktop app.");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const bool = (description: string) => ({ type: "boolean" as const, description });
const oneOf = (description: string, values: string[]) => ({ type: "string" as const, description, enum: values });

/** How long a closed Canvas may take to come back, and its view to open once the site is up. */
const OPENS_IN = 5_000;
const VIEW_OPENS_IN = 20_000;
const SERVER_STARTS_IN = 90_000;

/** The browser view of the canvas in front, opened (and the dev server ready) if need be. */
async function view(): Promise<string> {
  // Only the new chat page needs telling: an open chat shows its Canvas when `openCanvas` asks.
  if (!store.ui.preview && !/^\/chat\//.test(globalThis.location?.pathname ?? "")) store.setUi({ preview: true });
  openCanvas();
  const since = Date.now();
  let revealed = false;
  for (;;) {
    const c = canvasController();
    if (c && !revealed) {
      c.reveal();
      revealed = true;
    }
    const waited = Date.now() - since;
    if (!c && waited > OPENS_IN) throw new ToolError("The Canvas is closed and could not be opened from here. Ask the person to open the Canvas beside this chat, then try again.");
    const dev = devServer.current();
    if (hasDevServer() && dev.state === "error") throw new ToolError(`The site's dev server is not running: ${clip(dev.error ?? "it stopped", 1500)}\nFix the code it names (dev_server_logs shows its output), then try again.`);
    const id = c?.view();
    const failed = id ? viewFailure(id) : null;
    if (failed) throw new ToolError(`The Canvas could not show the page: ${failed}`);
    if (id && isViewOpen(id)) return id;
    const starting = hasDevServer() && dev.state !== "ready";
    if (waited > (starting ? SERVER_STARTS_IN : VIEW_OPENS_IN)) throw new ToolError(starting ? "The site's dev server is still starting. Try again in a moment." : "The Canvas did not open.");
    await sleep(120);
  }
}

/** What a tool is about to do on the page, for the card that asks. */
interface Doing {
  does: string;
  detail?: string;
  reads?: boolean;
}

/** The page a tool may use: the view that was looked at, and the origin it was on. */
interface CanvasPage {
  id: string;
  origin: string;
}

const MOVED = "The Canvas moved to another page, so nothing was done there. Look at the page again first.";
const ownOrigins = () => [devServer.current().url, workspacePreviewState().previewUrl];
const isOwnOrigin = (url: string): boolean => {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  return ownOrigins().some((own) => {
    if (!own) return false;
    try {
      const b = new URL(own);
      return (b.protocol === "http:" || b.protocol === "https:") && b.origin === u.origin;
    } catch {
      return false;
    }
  });
};
const needsApproval = (url: string) => Boolean(url) && !/^about:/i.test(url) && !isOwnOrigin(url);
const isAdmin = (url: string, admins: string[]) => isAdminAddress(url, admins, ownOrigins());
const originOf = (url: string) => {
  try {
    return new URL(url).origin;
  } catch {
    return "null";
  }
};

/**
 * A script's first statement: it ends there unless the page it runs in is on `origin`. The page answers
 * for itself in the same run, so nothing can move in between, and no script can replace `window.location`.
 */
export const onlyOn = (origin: string) => `if(window.location.origin!==${JSON.stringify(origin)})throw new Error(${JSON.stringify(MOVED)});`;

/** The page that is there, in the browser's own words: a page can claim another address, and one still loading is not there yet. */
async function addressOf(id: string): Promise<string> {
  try {
    const st: { url: string; committed?: string } = await canvasApi.state(id);
    return st.committed ?? st.url;
  } catch (err) {
    throw new ToolError(err instanceof Error ? err.message : String(err));
  }
}

async function admins(): Promise<string[]> {
  try {
    return await adminAddresses();
  } catch {
    throw new ToolError("Studio could not check whether this page is the site's Admin, so nothing was done. Try again.");
  }
}

/** Outside the site's own dev server or preview (`to`: where it is about to go, else the page in front) the person is asked first, in every mode. */
async function allowed(env: ToolEnv, id: string, doing: Doing, to?: string): Promise<CanvasPage> {
  const page = to ?? (await addressOf(id));
  const on = { id, origin: originOf(page) };
  if (!needsApproval(page)) return on;
  const admin = isAdmin(page, await admins());
  const ok = await env.approveAction?.(canvasApproval({ page: page.replace(/[?#].*$/, ""), does: doing.does, detail: doing.detail, reads: doing.reads === true, admin }));
  if (!ok) throw new ToolError(admin ? "The person declined this in the Admin, so nothing was done. Do not retry unless they ask." : "The person declined this on another website, so nothing was done. Do not retry unless they ask.");
  if (!to && (await addressOf(id)) !== page) throw new ToolError(MOVED);
  return on;
}

/** The page there now, when it may be read without asking: after a click it can be another one than `was`. */
async function readable(id: string, was?: CanvasPage): Promise<CanvasPage | null> {
  const page = await addressOf(id);
  const origin = originOf(page);
  return origin === was?.origin || isOwnOrigin(page) ? { id, origin } : null;
}

/** A picture of the page, only while the Canvas is on it: before and after. */
async function picture(page: CanvasPage, maxWidth: number, quality: number) {
  const check = async () => {
    if (originOf(await addressOf(page.id)) !== page.origin) throw new ToolError(MOVED);
  };
  await check();
  const shot = await canvasApi.screenshot(page.id, maxWidth, quality);
  await check();
  return shot;
}

const READS: Doing = { does: "read the page", reads: true };

/** Waits until the page has loaded and stopped changing (and any code change has reached it). */
async function settle(id: string, max = 10_000) {
  const since = Date.now() - lastWorkspaceCodeChange();
  if (since < 1200) await sleep(1200 - since);
  const until = Date.now() + max;
  let quiet = 0;
  while (Date.now() < until) {
    const st = await canvasApi.state(id).catch(() => null);
    const page = st && !st.loading ? await canvasApi.eval<{ ready: boolean } | null>(id, "window.__overtCanvas ? window.__overtCanvas.idle(300) : null", 2000).catch(() => null) : null;
    if (page?.ready) {
      if (++quiet >= 2) return;
    } else quiet = 0;
    await sleep(120);
  }
}

/** A helper's arguments as script text: a list is one argument each. */
export const argsOf = (arg: unknown) => (arg === undefined ? "" : Array.isArray(arg) ? arg.map((a) => JSON.stringify(a)).join(",") : JSON.stringify(arg));

/** Runs one of the page's Canvas helpers (canvas.js) with JSON arguments. */
async function helper<T>(page: CanvasPage, name: string, arg?: unknown, timeoutMs = 8000): Promise<T> {
  try {
    return await canvasApi.eval<T>(page.id, `(function(){${onlyOn(page.origin)}var c=window.__overtCanvas;if(!c)throw new Error("The page has not finished loading.");return c.${name}(${argsOf(arg)});})()`, timeoutMs);
  } catch (err) {
    throw new ToolError(err instanceof Error ? err.message : String(err));
  }
}

const where = (id: string) => {
  const st = canvasStateOf(id);
  if (!st) return {};
  return needsApproval(st.url) ? { url: st.url.replace(/[?#].*$/, "") } : { url: st.url, title: st.title };
};

/** The element a tool acts on: a ref from browser_snapshot, a CSS selector or its visible text. */
const target = {
  ref: str("The element's ref from browser_snapshot, like `e12` (preferred)."),
  selector: str("A CSS selector, when there is no ref."),
  label: str("The element's visible text or accessible name, when there is no ref (a link's or button's text, a field's label)."),
};
const targetOf = (input: Data) => {
  const t: Record<string, unknown> = {};
  if (text(input.ref).trim()) t.ref = text(input.ref).trim();
  else if (text(input.selector).trim()) t.selector = text(input.selector).trim();
  else if (text(input.label).trim()) t.text = text(input.label).trim();
  return t;
};
const named = (input: Data) => text(input.label).trim() || text(input.ref).trim() || text(input.selector).trim() || "the element";

/** After an action: the page settles; the tool says where it is now and what broke, if anything. */
async function after(id: string, result: string, was?: CanvasPage) {
  await sleep(80);
  await settle(id, 6000);
  const page = await readable(id, was).catch(() => null);
  const overlay = page && (await helper<string | null>(page, "errorOverlay").catch(() => null));
  const errors = page ? await helper<{ text: string }[]>(page, "logs", [0, "error"]).catch(() => []) : [];
  return { result, ...where(id), ...(overlay ? { errorOverlay: overlay } : {}), ...(errors.length ? { consoleErrors: errors.slice(-5).map((e) => clip(e.text, 400)) } : {}) };
}

export const browserScreenshotTool: ToolDef = {
  name: "browser_screenshot",
  tier: "read",
  description:
    "Take a screenshot of the Canvas: the site as it shows right now in the browser beside the chat (the dev server's live page after your code edits). Look at it to check a design change, spot layout problems, or see what the person sees. Optionally scroll an element into view first (ref/selector/label) or scroll to the top or bottom.",
  input_schema: obj({ ...target, scroll: oneOf("Scroll the page first.", ["top", "bottom"]) }),
  allowed: (u) => Boolean(u),
  unfit,
  describe: () => "Looking at the Canvas",
  async run(env, input) {
    const id = await view();
    await settle(id);
    const page = await allowed(env, id, READS);
    const t = targetOf(input);
    if (Object.keys(t).length) await helper(page, "scroll", { ...t, block: "center" });
    else if (input.scroll === "top" || input.scroll === "bottom") await helper(page, "scroll", { to: input.scroll });
    if (Object.keys(t).length || input.scroll) await sleep(150);
    let shot;
    try {
      shot = await picture(page, 1280, 0.75);
    } catch (err) {
      throw new ToolError(err instanceof Error ? err.message : String(err));
    }
    const shown = await helper<{ viewport: { width: number; height: number; scrollY: number; scrollHeight: number }; errorOverlay: string | null }>(page, "where").catch(() => null);
    const errors = await helper<{ text: string }[]>(page, "logs", [0, "error"]).catch(() => []);
    return {
      output: {
        ...where(id),
        ...(shown ? { viewport: shown.viewport } : {}),
        ...(shown?.errorOverlay ? { errorOverlay: shown.errorOverlay } : {}),
        ...(errors.length ? { consoleErrors: errors.slice(-5).map((e) => clip(e.text, 400)) } : {}),
        note: "The screenshot is attached as an image.",
      },
      summary: "Looked at the Canvas",
      images: [shot],
    };
  },
};

export const browserSnapshotTool: ToolDef = {
  name: "browser_snapshot",
  tier: "read",
  description:
    "Read the page in the Canvas as text: its outline (landmarks, headings, paragraphs, links, buttons, fields, images), each element with a ref (`e12`) for browser_click, browser_type and the other browser tools, and, on the dev server, the source file and line that rendered it ({src/components/Hero.astro:12}). Faster and more exact than a screenshot for reading text and finding elements. `selector` reads one part only.",
  input_schema: obj({ selector: str("Only this part of the page (a CSS selector), e.g. `main` or `footer`."), maxChars: int("How long the outline may be (default 16000).", 1000) }),
  allowed: (u) => Boolean(u),
  unfit,
  describe: () => "Reading the page",
  async run(env, input) {
    const id = await view();
    await settle(id);
    const page = await allowed(env, id, READS);
    const out = await helper<{ url: string; title: string; viewport: unknown; outline: string; errorOverlay: string | null }>(page, "outline", {
      selector: text(input.selector).trim() || undefined,
      maxChars: typeof input.maxChars === "number" ? Math.min(60_000, input.maxChars) : 16_000,
      sources: true,
    });
    return { output: out, summary: `Read ${out.title ? `“${clip(out.title, 40)}”` : "the page"}` };
  },
};

export const browserClickTool: ToolDef = {
  name: "browser_click",
  tier: "read",
  description: "Click an element of the page in the Canvas (a link, a button, a menu, a tab…), as a visitor would. Give its ref from browser_snapshot, or a selector, or its text. Returns where the page is afterwards and any error it shows.",
  input_schema: obj({ ...target, double: bool("A double click.") }),
  allowed: (u) => Boolean(u),
  unfit,
  describe: (_e, input) => `Clicking ${clip(named(input), 40)}`,
  async run(env, input) {
    const id = await view();
    await settle(id, 4000);
    const page = await allowed(env, id, { does: `click “${clip(named(input), 80)}”` });
    const result = await helper<string>(page, "click", { ...targetOf(input), double: input.double === true });
    return { output: await after(id, result, page), summary: `Clicked ${clip(named(input), 40)}` };
  },
};

export const browserTypeTool: ToolDef = {
  name: "browser_type",
  tier: "read",
  description: "Type into a field of the page in the Canvas (an input, a text area, an editable element), or choose an option of a select, or check a checkbox (value true/false). Replaces what the field holds unless `append`. `submit` presses Enter afterwards.",
  input_schema: obj({ ...target, value: str("What to type, the option to choose, or true/false for a checkbox."), append: bool("Add to what the field holds instead of replacing it."), submit: bool("Press Enter afterwards (submits a search or a form).") }, ["value"]),
  allowed: (u) => Boolean(u),
  unfit,
  describe: (_e, input) => `Typing in ${clip(named(input), 40)}`,
  async run(env, input) {
    const id = await view();
    await settle(id, 4000);
    const page = await allowed(env, id, { does: `type in “${clip(named(input), 80)}”`, detail: text(input.value) });
    const result = await helper<string>(page, "fill", { ...targetOf(input), value: text(input.value), append: input.append === true, submit: input.submit === true });
    return { output: await after(id, result, page), summary: `Typed in ${clip(named(input), 40)}` };
  },
};

export const browserPressKeyTool: ToolDef = {
  name: "browser_press_key",
  tier: "read",
  description: "Press a key in the page in the Canvas: Enter, Escape, Tab, ArrowDown, PageDown, Home, End, a letter… On an element (ref/selector/label) or on whatever has the focus. Modifiers: shift, meta (⌘), ctrl, alt.",
  input_schema: obj({ key: str("The key, as KeyboardEvent.key names it: `Enter`, `Escape`, `Tab`, `ArrowDown`, `a`."), ...target, shift: bool("With Shift."), meta: bool("With ⌘ (Meta)."), ctrl: bool("With Ctrl."), alt: bool("With Alt (Option).") }, ["key"]),
  allowed: (u) => Boolean(u),
  unfit,
  describe: (_e, input) => `Pressing ${text(input.key)}`,
  async run(env, input) {
    const key = text(input.key).trim();
    if (!key) throw new ToolError("Which key?");
    const id = await view();
    const page = await allowed(env, id, { does: `press ${clip(key, 20)}` });
    const result = await helper<string>(page, "press", { ...targetOf(input), key, shift: input.shift === true, meta: input.meta === true, ctrl: input.ctrl === true, alt: input.alt === true });
    return { output: await after(id, result, page), summary: `Pressed ${key}` };
  },
};

export const browserScrollTool: ToolDef = {
  name: "browser_scroll",
  tier: "read",
  description: "Scroll the page in the Canvas: an element into view (ref/selector/label), to the top or bottom, or by a number of pixels up or down (default: most of a screen).",
  input_schema: obj({ ...target, to: oneOf("Scroll to the top or the bottom.", ["top", "bottom"]), direction: oneOf("Scroll up or down.", ["up", "down"]), pixels: int("How far, in pixels.", 1) }),
  allowed: (u) => Boolean(u),
  unfit,
  describe: () => "Scrolling the page",
  async run(env, input) {
    const id = await view();
    const page = await allowed(env, id, READS);
    const t = targetOf(input);
    const result = await helper<string>(page, "scroll", Object.keys(t).length ? t : { to: input.to, direction: input.direction, y: typeof input.pixels === "number" ? input.pixels * (input.direction === "up" ? -1 : 1) : undefined });
    return { output: { result, ...where(id) }, summary: "Scrolled the page" };
  },
};

export const browserHoverTool: ToolDef = {
  name: "browser_hover",
  tier: "read",
  description: "Move the pointer over an element of the page in the Canvas, for menus and tooltips its scripts open on hover. (CSS :hover styles do not apply to a scripted pointer: read the CSS for those.)",
  input_schema: obj(target),
  allowed: (u) => Boolean(u),
  unfit,
  describe: (_e, input) => `Hovering ${clip(named(input), 40)}`,
  async run(env, input) {
    const id = await view();
    const page = await allowed(env, id, READS);
    const result = await helper<string>(page, "hover", targetOf(input));
    return { output: await after(id, result, page), summary: `Hovered ${clip(named(input), 40)}` };
  },
};

export const browserNavigateTool: ToolDef = {
  name: "browser_navigate",
  tier: "read",
  description: "Go somewhere in the Canvas: a page of the site by its path (`/about`), any web address (`https://…`), or back, forward or reload.",
  input_schema: obj({ url: str("A path of the site (`/blog`) or a full address."), action: oneOf("Instead of an address: back, forward or reload.", ["back", "forward", "reload"]) }),
  allowed: (u) => Boolean(u),
  unfit,
  describe: (_e, input) => (input.action ? `Going ${text(input.action)}` : `Opening ${clip(text(input.url), 50)}`),
  async run(env, input) {
    const id = await view();
    const action = text(input.action);
    if (action === "back") await canvasApi.back(id);
    else if (action === "forward") await canvasApi.forward(id);
    else if (action === "reload") await canvasApi.reload(id);
    else {
      const raw = text(input.url).trim();
      if (!raw) throw new ToolError("Give a path like `/about` or a full address.");
      const here = canvasStateOf(id)?.url;
      let url: string;
      try {
        url = /^https?:\/\//i.test(raw) ? raw : new URL(raw.startsWith("/") ? raw : `/${raw}`, here && /^https?:/.test(here) ? here : devServer.current().url ?? undefined).href;
      } catch {
        throw new ToolError(`Not an address: ${raw}`);
      }
      await allowed(env, id, { does: "open a page" }, url);
      await canvasApi.navigate(id, url);
    }
    await sleep(250);
    const out = await after(id, action ? `Went ${action}` : "Opened the page");
    return { output: out, summary: action ? `Went ${action}` : `Opened ${clip(text(input.url), 50)}` };
  },
};

export const browserConsoleTool: ToolDef = {
  name: "browser_console",
  tier: "read",
  description: "Read the console of the page in the Canvas (its logs, warnings and errors, uncaught exceptions, files that failed to load), the latest last. Use after a change to check nothing broke.",
  input_schema: obj({ level: oneOf("Which entries (default all).", ["all", "errors", "warnings"]), limit: int("How many of the latest (default 60).", 1) }),
  allowed: (u) => Boolean(u),
  unfit,
  describe: () => "Reading the console",
  async run(env, input) {
    const id = await view();
    const page = await allowed(env, id, READS);
    const level = input.level === "errors" ? "error" : input.level === "warnings" ? "warn+" : undefined;
    const logs = await helper<{ level: string; text: string; at: number }[]>(page, "logs", [0, level]);
    const limit = typeof input.limit === "number" ? Math.min(400, input.limit) : 60;
    const shown = logs.slice(-limit).map((l) => ({ level: l.level, text: clip(l.text, 2000) }));
    const errors = logs.filter((l) => l.level === "error").length;
    return { output: { ...where(id), entries: shown, total: logs.length, errors }, summary: errors ? `Read the console (${errors} error${errors === 1 ? "" : "s"})` : "Read the console" };
  },
};

export const browserNetworkTool: ToolDef = {
  name: "browser_network",
  tier: "read",
  description: "List the requests the page in the Canvas made (documents, scripts, styles, images, fonts, fetch and XHR calls) with status and timing, the latest last. `failed` keeps only failures (status 0 or ≥ 400); `filter` keeps addresses containing that text.",
  input_schema: obj({ failed: bool("Only failed requests."), filter: str("Only addresses containing this text."), limit: int("How many of the latest (default 80).", 1) }),
  allowed: (u) => Boolean(u),
  unfit,
  describe: () => "Reading network requests",
  async run(env, input) {
    const id = await view();
    const page = await allowed(env, id, READS);
    const all = await helper<{ kind: string; method: string; url: string; status?: number; error?: string; ms: number; size?: number }[]>(page, "network", [0]);
    const filter = text(input.filter).trim();
    const rows = all.filter((r) => (!input.failed || r.status === 0 || (r.status ?? 0) >= 400 || r.error) && (!filter || r.url.includes(filter)));
    const limit = typeof input.limit === "number" ? Math.min(400, input.limit) : 80;
    const failed = all.filter((r) => r.status === 0 || (r.status ?? 0) >= 400 || r.error).length;
    return { output: { ...where(id), requests: rows.slice(-limit).map((r) => ({ ...r, url: clip(r.url, 300) })), total: all.length, failed }, summary: failed ? `Read network requests (${failed} failed)` : "Read network requests" };
  },
};

export const browserEvalTool: ToolDef = {
  name: "browser_eval",
  tier: "read",
  description:
    "Run JavaScript in the page in the Canvas and get its value back (JSON). The script is the body of an async function: use `return`, and `await` if needed. For measuring and checking what the other tools do not show (computed styles, sizes, element counts, a script's state). It changes only this page view, never the site's code.",
  input_schema: obj({ script: str("The function body, e.g. `return getComputedStyle(document.querySelector('h1')).fontSize`."), timeoutMs: int("How long it may take (default 10000).", 100) }, ["script"]),
  allowed: (u) => Boolean(u),
  unfit,
  describe: () => "Running a script in the page",
  async run(env, input) {
    const script = text(input.script);
    if (!script.trim()) throw new ToolError("Which script?");
    const id = await view();
    const page = await allowed(env, id, { does: "run a script", detail: script });
    let value: unknown;
    try {
      value = await canvasApi.run(id, `${onlyOn(page.origin)}return await (async function(){\n${script}\n})();`, typeof input.timeoutMs === "number" ? Math.min(60_000, input.timeoutMs) : 10_000);
    } catch (err) {
      throw new ToolError(err instanceof Error ? err.message : String(err));
    }
    const json = JSON.stringify(value) ?? "null";
    return { output: { value: json.length > 12_000 ? `${json.slice(0, 12_000)}… (cut)` : value, ...where(id) }, summary: "Ran a script in the page" };
  },
};

export const browserWaitTool: ToolDef = {
  name: "browser_wait",
  tier: "read",
  description: "Wait in the Canvas: until a text appears on the page (or, with `gone`, disappears), or for a number of milliseconds.",
  input_schema: obj({ text: str("Text to wait for."), gone: bool("Wait for the text to disappear instead."), ms: int("Or just wait this long (max 10000).", 1), timeoutMs: int("Give up after (default 10000).", 100) }),
  allowed: (u) => Boolean(u),
  unfit,
  describe: (_e, input) => (text(input.text) ? `Waiting for “${clip(text(input.text), 30)}”` : "Waiting"),
  async run(env, input) {
    const id = await view();
    const want = text(input.text).trim();
    if (!want) {
      await sleep(Math.min(10_000, typeof input.ms === "number" ? input.ms : 1000));
      return { output: { ...where(id) }, summary: "Waited" };
    }
    const page = await allowed(env, id, READS);
    const gone = input.gone === true;
    const until = Date.now() + Math.min(60_000, typeof input.timeoutMs === "number" ? input.timeoutMs : 10_000);
    while (Date.now() < until) {
      // It may be waiting for another page: that one is read only if it needs no asking either.
      const now = await readable(id, page);
      if (!now) throw new ToolError(MOVED);
      const has = await canvasApi.eval<boolean>(id, `(function(){${onlyOn(now.origin)}return (document.body&&document.body.innerText||"").includes(${JSON.stringify(want)});})()`, 2000).catch(() => gone);
      if (has !== gone) return { output: { found: !gone, ...where(id) }, summary: gone ? `“${clip(want, 30)}” went away` : `“${clip(want, 30)}” appeared` };
      await sleep(200);
    }
    throw new ToolError(gone ? `“${want}” is still on the page.` : `“${want}” did not appear on the page.`);
  },
};

export const browserDeviceTool: ToolDef = {
  name: "browser_device",
  tier: "read",
  description: "Show the Canvas as a phone (Mobile: 390 × 844, a phone's user agent) or as a desktop browser filling the pane (Desktop), to check a responsive layout. The person sees the change too.",
  input_schema: obj({ device: oneOf("Mobile or Desktop.", ["mobile", "desktop"]) }, ["device"]),
  allowed: (u) => Boolean(u),
  unfit,
  describe: (_e, input) => (input.device === "mobile" ? "Switching the Canvas to Mobile" : "Switching the Canvas to Desktop"),
  async run(_env, input) {
    await view();
    const c = canvasController();
    if (!c) throw new ToolError("The Canvas is not open.");
    const mobile = input.device === "mobile";
    c.setMobile(mobile);
    await sleep(600);
    const id = await view();
    await settle(id);
    return { output: { device: mobile ? "mobile" : "desktop", ...where(id) }, summary: mobile ? "Showing Mobile" : "Showing Desktop" };
  },
};

export const devServerLogsTool: ToolDef = {
  name: "dev_server_logs",
  tier: "read",
  description: "Read the output of the site's dev server (the latest last): build and compile errors, failed imports, server-side errors of the pages, warnings. Use when the Canvas shows an error or a blank page. `restart` starts the dev server again first (after a config or package change).",
  input_schema: obj({ errorsOnly: bool("Only lines from its error output."), restart: bool("Restart the dev server first."), limit: int("How many of the latest lines (default 120).", 1) }),
  allowed: (u) => Boolean(u),
  unfit: () => unfit() ?? (hasDevServer() ? null : "The site has no dev server here (it needs a Core connection with the site's folder)."),
  describe: (_e, input) => (input.restart ? "Restarting the dev server" : "Reading the dev server's output"),
  async run(_env, input) {
    if (input.restart === true) {
      await devServer.restart().catch((err) => {
        throw new ToolError(err instanceof Error ? err.message : String(err));
      });
    }
    const { lines, status } = await devServer.logs(0);
    const limit = typeof input.limit === "number" ? Math.min(600, input.limit) : 120;
    const shown = (input.errorsOnly ? lines.filter((l: DevLogLine) => l.stream === "err") : lines).slice(-limit).map((l) => (l.stream === "err" ? `! ${l.text}` : l.text));
    return {
      output: { state: status.state, url: status.url, ...(status.error ? { error: clip(status.error, 3000) } : {}), lines: shown },
      summary: input.restart ? `Restarted the dev server (${status.state})` : "Read the dev server's output",
    };
  },
};

/** What one viewport of review_page found wrong, a line each. */
export function reviewIssues(label: string, r: Record<string, unknown> | null): string[] {
  if (!r) return [];
  const list: string[] = [];
  // Checks that never ran are not checks that passed.
  if (typeof r.error === "string") return [`${label}: the checks could not run (${clip(r.error, 200)}); look at the screenshot and dev_server_logs`];
  if (r.errorOverlay) list.push(`${label}: dev error overlay present`);
  const ce = Array.isArray(r.consoleErrors) ? r.consoleErrors.length : 0;
  if (ce) list.push(`${label}: ${ce} console error(s)`);
  const fr = Array.isArray(r.failedRequests) ? r.failedRequests.length : 0;
  if (fr) list.push(`${label}: ${fr} failed network request(s)`);
  if (r.horizontalOverflow) list.push(`${label}: horizontal overflow detected`);
  const head = r.head as Record<string, unknown> | undefined;
  if (head) {
    if (typeof head.title === "string" && !head.title.trim()) list.push(`${label}: missing page title`);
    if (head.h1Count !== 1) list.push(`${label}: expected 1 H1, found ${String(head.h1Count)}`);
    if (!head.hasDescription) list.push(`${label}: missing meta description`);
    if (Array.isArray(head.jsonLdErrors) && head.jsonLdErrors.length) list.push(`${label}: invalid JSON-LD`);
  }
  const imgs = r.images as Record<string, unknown[]> | undefined;
  if (imgs) {
    if (imgs.broken?.length) list.push(`${label}: ${imgs.broken.length} broken image(s)`);
    if (imgs.missingAlt?.length) list.push(`${label}: ${imgs.missingAlt.length} image(s) missing alt`);
    if (imgs.oversizedOver300KB?.length) list.push(`${label}: ${imgs.oversizedOver300KB.length} image(s) over 300 KB`);
    if (imgs.missingDimensions?.length) list.push(`${label}: ${imgs.missingDimensions.length} image(s) missing dimensions`);
  }
  const a11y = r.accessibility as Record<string, unknown[]> | undefined;
  if (a11y) {
    if (a11y.unlabeledInputs?.length) list.push(`${label}: ${a11y.unlabeledInputs.length} unlabeled form input(s)`);
    if (a11y.lowContrast?.length) list.push(`${label}: ${a11y.lowContrast.length} low-contrast text sample(s)`);
  }
  if (Array.isArray(r.invisibleAboveFold) && r.invisibleAboveFold.length) {
    list.push(`${label}: ${r.invisibleAboveFold.length} above-the-fold element(s) stuck at opacity 0`);
  }
  return list;
}

/** Worth a look but not wrong by itself: a site with no address yet has no canonical, and links inside a sentence may be small. */
export function reviewNotes(desktop: Record<string, unknown>, mobile: Record<string, unknown> | null): string[] {
  const head = desktop.head as Record<string, unknown> | undefined;
  const small = (mobile?.accessibility as Record<string, unknown[]> | undefined)?.smallTargets?.length ?? 0;
  return [
    ...(head && !head.canonical ? ["No canonical link: expected until the site has its address, otherwise add it to the head."] : []),
    ...(head && !head.ogImage ? ["No share image (og:image): set one in Visibility or on the entry."] : []),
    ...(small ? [`${small} tap target(s) under 24px on mobile: enlarge them unless they are links inside a sentence.`] : []),
  ];
}

export const reviewPageTool: ToolDef = {
  name: "review_page",
  tier: "read",
  description:
    "Run a full visual and technical review of a page in the Canvas at both Desktop and Mobile (390px) viewports in one call. Checks error overlay, console errors, failed network requests, horizontal overflow (naming the offending element), H1/title/description/canonical/OG/JSON-LD, missing image dimensions or alt text, oversized images (>300 KB), unlabeled inputs, contrast, touch target size, above-the-fold visibility, and local lab CLS/LCP — and attaches both screenshots.",
  input_schema: obj({
    path: str("Optional site path to open before reviewing, e.g. `/` or `/pricing`. Defaults to the current Canvas page."),
  }),
  allowed: (u) => Boolean(u),
  unfit,
  describe: (_e, input) => (text(input.path).trim() ? `Reviewing ${clip(text(input.path).trim(), 40)}` : "Reviewing the page"),
  async run(env, input) {
    const id = await view();
    const rawPath = text(input.path).trim();
    if (rawPath) {
      const here = canvasStateOf(id)?.url;
      let targetUrl: string;
      try {
        targetUrl = /^https?:\/\//i.test(rawPath)
          ? rawPath
          : new URL(rawPath.startsWith("/") ? rawPath : `/${rawPath}`, here && /^https?:/.test(here) ? here : devServer.current().url ?? undefined).href;
      } catch {
        throw new ToolError(`Not an address: ${rawPath}`);
      }
      await allowed(env, id, { does: "open a page" }, targetUrl);
      await canvasApi.navigate(id, targetUrl);
      // Until it is there, the page before it still is.
      await sleep(300);
      await settle(id);
    }
    const page = await allowed(env, id, READS);
    const c = canvasController();
    const wasMobile = Boolean(c?.mobile());
    const same = async () => {
      if ((await view()) !== id) throw new ToolError(MOVED);
    };
    const images: { mediaType: string; data: string }[] = [];

    // 1. Desktop pass
    if (c && wasMobile) {
      c.setMobile(false);
      await sleep(500);
      await same();
    }
    await settle(id);
    await helper(page, "scroll", { to: "top" }).catch(() => undefined);
    await sleep(120);
    const desktop = await helper<Record<string, unknown>>(page, "review").catch((e) => ({ error: String(e) }));
    const desktopShot = await picture(page, 1280, 0.72).catch(() => null);
    if (desktopShot) images.push(desktopShot);

    // 2. Mobile (390px) pass
    let mobile: Record<string, unknown> | null = null;
    if (c) {
      try {
        c.setMobile(true);
        await sleep(550);
        await same();
        await settle(id, 5000);
        await helper(page, "scroll", { to: "top" }).catch(() => undefined);
        await sleep(120);
        mobile = await helper<Record<string, unknown>>(page, "review").catch((e) => ({ error: String(e) }));
        const mobileShot = await picture(page, 780, 0.72).catch(() => null);
        if (mobileShot) images.push(mobileShot);
      } finally {
        // Back to how the person had it, even when the page stopped answering.
        if (!wasMobile) {
          c.setMobile(false);
          await sleep(250);
        }
      }
    }

    const issues = [...reviewIssues("desktop", desktop), ...reviewIssues("mobile", mobile)];
    const notes = reviewNotes(desktop, mobile);
    return {
      output: {
        pass: issues.length === 0,
        issueCount: issues.length,
        issues,
        ...(notes.length ? { notes } : {}),
        desktop,
        ...(mobile ? { mobile } : {}),
        note: images.length === 2 ? "Desktop and Mobile (390px) screenshots are attached." : images.length === 1 ? "Screenshot is attached." : "No screenshot captured.",
      },
      summary: issues.length ? `Reviewed page (${issues.length} issue${issues.length === 1 ? "" : "s"} found)` : "Reviewed page (all checks passed)",
      ...(images.length ? { images } : {}),
    };
  },
};

export const BROWSER_TOOLS: ToolDef[] = [
  reviewPageTool,
  browserScreenshotTool,
  browserSnapshotTool,
  browserClickTool,
  browserTypeTool,
  browserPressKeyTool,
  browserScrollTool,
  browserHoverTool,
  browserNavigateTool,
  browserWaitTool,
  browserConsoleTool,
  browserNetworkTool,
  browserEvalTool,
  browserDeviceTool,
  devServerLogsTool,
];
