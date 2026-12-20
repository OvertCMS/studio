#!/usr/bin/env node
/**
 * Acceptance tests for Studio: headless Google Chrome (playwright-core) against fresh OvertCMS
 * Cores, Studio's own preview server and static builds of the sites.
 *
 *   npm run e2e                       every suite
 *   E2E_SUITES=shell,xss npm run e2e  some of them
 *
 * Suites (each starts what it needs and stops it again):
 *   shell   Dock's Core and site: first-run setup and sign-in; the four places (/, /chat/:id,
 *           /media, /settings/:tab) and older addresses landing on a new chat with their site
 *           active; the sidebar's chats grouped by day, renamed and deleted; ⌘\ and the
 *           slide-over below 900px; Light, Dark and System; the demo assistant drafting into the
 *           canvas (two runs of steps with a sentence between, the Edited card and its
 *           word counts), Publish stopping at an Approval Card, Cancel, Undo changes; the
 *           browser's route switcher, Back and Forward, Point to ask, Changes, Files, Mobile, the
 *           site's theme, the Publish dialog and an image dropped on the composer; a chat saved by
 *           an earlier version; screenshots light and dark, 1440 and 390 wide, in $E2E_SHELL_SHOTS,
 *           scanned for WCAG contrast and controls with no name.
 *   xss     A page on another origin frames Dock's /studio-canvas and sends it scripts: nothing
 *           runs; a canvas opened as a window ignores messages; STUDIO_ORIGINS shuts others out
 *           while Studio's own live preview still connects.
 *   empty   A Core with no content model: a new chat that offers to set the site up.
 *   auth    On that empty Core: change password, two-step sign-in (TOTP), sign in with it, a
 *           security key (a virtual WebAuthn authenticator), and the SSO button when OIDC is on.
 *   settings  Dock's Core without a site address: Export & import (export → dry run → apply),
 *           every site settings tab (a webhook from a preset tested against a local receiver, its
 *           delivery replayed; an API key revealed once and revoked; agents paused and resumed; a
 *           redirect; the four visibility files), a large upload in Media, the Publish dialog,
 *           workspace settings (an invitation, audit logs), and a forced step-up with TOTP. Then
 *           screenshots of every settings screen, light and dark, 1440 and 800 wide.
 *   ai      The AI chat, against Dock's Core and site and a mock model (e2e/mock-llm.mjs; no real
 *           key, no network): no key → Send → the key modal → a Custom provider tested and saved →
 *           the prompt runs; its run of steps one closed line saying what it did ("Read Home,
 *           updated Home +4 −1"), its rows opening to their detail and "Show Home in the browser",
 *           the Edited card's View changes opening Changes, a waiting run closed; draft tools
 *           change blocks and the preview browser shows them; Undo changes; the Anthropic
 *           adapter (routed to the mock): Publish stops at an Approval Card, Cancel then Approve;
 *           tools drive the browser; a guarded tool asks for a step-up code; Wipe all keys; the
 *           test keys never reach Core, the console or thread storage. Screenshots in $E2E_AI_SHOTS.
 *   audit   Dock and Ledger at https://dock.example.com and https://ledger.example.com, Anthropic
 *           through the mock: a new chat, a chat with the preview browser, Media, Search & AI, AI
 *           models, Connect external AI and Team, light and dark at 1440×900 in $E2E_AUDIT_SHOTS,
 *           scanned for contrast and names; keyboard-only runs (the shell, the composer, the
 *           browser's chrome, the Approval Card, Media, the modals, ⌘K) with a ring on every stop
 *           and no trap; reduced motion. With $E2E_IMAGES set, it also writes preview.png and
 *           screenshots/*.png there.
 *   languages  Dock's Core in English, then English and French: no language switch on one
 *           language; a translate_entry demo turn drafts Home in French and the browser shows it at
 *           /fr; the switch goes to English and back; a page with no French version shows the quiet
 *           state, whose Translate puts the request in the composer; FR on the French row in Changes
 *           and the Publish dialog, then published; no console errors and no per-language singleton
 *           reads. Screenshots in $E2E_SHOTS/languages.
 *
 * Needs: `overtcms` on PATH (or OVERTCMS_BIN), Google Chrome (CHROME_PATH), and Dock's own
 * dependencies installed in the templates checkout's clients/dock (beside Studio, or TEMPLATES_DIR) for the
 * site builds. No browser
 * is downloaded. Studio is built into $E2E_OUT/studio-dist, never into dist/.
 *
 * Ports (env): DOCK_CORE_PORT 8192, DOCK_SITE_PORT 4492, DOCK_STUDIO_PORT 5192, ATTACKER_PORT 5193,
 * EMPTY_CORE_PORT 8193, EMPTY_STUDIO_PORT 5191, SETTINGS_CORE_PORT 8291, SETTINGS_HOOK_PORT 8292
 * (the webhook receiver), SETTINGS_STUDIO_PORT 5191, AI_CORE_PORT 8193, AI_SITE_PORT 4491,
 * AI_STUDIO_PORT 5193, AI_MODEL_PORT 8293 (the mock model), LEDGER_CORE_PORT 8191, LEDGER_SITE_PORT 4491,
 * LEDGER_STUDIO_PORT 5191 (the audit runs Dock on the DOCK_* ports), LANG_CORE_PORT 8194, LANG_SITE_PORT 4494,
 * LANG_STUDIO_PORT 5194.
 * Output: $E2E_OUT (default e2e/out): results.json, logs, site builds; screenshots in $E2E_SHOTS
 * (default $E2E_OUT/shots), the shell's in $E2E_SHELL_SHOTS (default $E2E_SHOTS/shell), the
 * settings tour in $E2E_TOUR_SHOTS (default $E2E_SHOTS/tour). Generated owner credentials are written to
 * $E2E_OUT/<suite>/creds.txt (mode 600) and never printed.
 */
import { spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { chmodSync, createReadStream, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { contrastScan, focusState, nameScan } from "./a11y.mjs";
import { mockLlm } from "./mock-llm.mjs";
import { qrPath } from "../src/lib/qr.ts";

const STUDIO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// The templates' sites (clients/dock, clients/ledger): TEMPLATES_DIR, else the templates checkout
// beside Studio's own, else the one Studio used to live in (admins/studio).
const TEMPLATES = resolve(
  process.env.TEMPLATES_DIR ?? [resolve(STUDIO, "..", "overt-cms-templates"), resolve(STUDIO, "..", "..")].find((dir) => existsSync(join(dir, "clients"))) ?? resolve(STUDIO, "..", "overt-cms-templates"),
);
const CLIENTS = join(TEMPLATES, "clients");
const OUT = resolve(process.env.E2E_OUT ?? join(STUDIO, "e2e", "out"));
const SHOTS = resolve(process.env.E2E_SHOTS ?? join(OUT, "shots"));
const SUITES = new Set((process.env.E2E_SUITES ?? "shell,xss,empty,auth,settings,ai,audit,languages").split(",").map((s) => s.trim()).filter(Boolean));
const BIN = process.env.OVERTCMS_BIN ?? "overtcms";
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const port = (name, fallback) => Number(process.env[name] ?? fallback);
const PORTS = {
  dockCore: port("DOCK_CORE_PORT", 8192),
  dockSite: port("DOCK_SITE_PORT", 4492),
  dockStudio: port("DOCK_STUDIO_PORT", 5192),
  attacker: port("ATTACKER_PORT", 5193),
  emptyCore: port("EMPTY_CORE_PORT", 8193),
  emptyStudio: port("EMPTY_STUDIO_PORT", 5191),
  settingsCore: port("SETTINGS_CORE_PORT", 8291),
  settingsHook: port("SETTINGS_HOOK_PORT", 8292),
  settingsStudio: port("SETTINGS_STUDIO_PORT", 5191),
  aiCore: port("AI_CORE_PORT", 8193),
  aiSite: port("AI_SITE_PORT", 4491),
  aiStudio: port("AI_STUDIO_PORT", 5193),
  aiModel: port("AI_MODEL_PORT", 8293),
  ledgerCore: port("LEDGER_CORE_PORT", 8191),
  ledgerSite: port("LEDGER_SITE_PORT", 4491),
  ledgerStudio: port("LEDGER_STUDIO_PORT", 5191),
  langCore: port("LANG_CORE_PORT", 8194),
  langSite: port("LANG_SITE_PORT", 4494),
  langStudio: port("LANG_STUDIO_PORT", 5194),
};
const TOUR = resolve(process.env.E2E_TOUR_SHOTS ?? join(SHOTS, "tour"));
const AI_SHOTS = resolve(process.env.E2E_AI_SHOTS ?? join(SHOTS, "ai"));
const SHELL_SHOTS = resolve(process.env.E2E_SHELL_SHOTS ?? join(SHOTS, "shell"));
const AUDIT = resolve(process.env.E2E_AUDIT_SHOTS ?? join(SHOTS, "audit"));
const IMAGES = process.env.E2E_IMAGES ? resolve(process.env.E2E_IMAGES) : "";
const SITE_API = "/admin-api/v1/sites/default";

// Processes ----------------------------------------------------------------------------------

const children = new Set();

function run(cmd, args, { cwd = STUDIO, env = process.env, log } = {}) {
  return new Promise((ok, fail) => {
    const fd = log ? openSync(join(OUT, log), "a") : "ignore";
    const child = spawn(cmd, args, { cwd, env, stdio: ["ignore", fd, fd] });
    child.on("error", fail);
    child.on("exit", (code) => (code === 0 ? ok() : fail(new Error(`${[cmd, ...args].join(" ").slice(0, 120)} exited with ${code}${log ? ` (see ${log})` : ""}`))));
  });
}

function start(cmd, args, { cwd = STUDIO, env = process.env, log }) {
  const fd = openSync(join(OUT, log), "w");
  const child = spawn(cmd, args, { cwd, env, stdio: ["ignore", fd, fd] });
  children.add(child);
  child.on("exit", () => children.delete(child));
  return child;
}

function stop(child) {
  if (!child || child.exitCode !== null) return Promise.resolve();
  return new Promise((done) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      done();
    }, 4000);
    child.once("exit", () => {
      clearTimeout(timer);
      done();
    });
    child.kill("SIGTERM");
  });
}

const stopAll = () => Promise.all([...children].map(stop));

// Interrupted or crashed: still stop every Core, Studio server and Chrome.
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    for (const child of children) child.kill("SIGTERM");
    process.exit(130);
  });
}
process.once("exit", () => {
  for (const child of children) child.kill("SIGTERM");
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitUrl(url, ms = 30000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // Not up yet.
    }
    await sleep(200);
  }
  throw new Error(`${url} did not come up`);
}

/** A fresh Core: SQLite and media under $E2E_OUT/<name>, a template's schema and seed (or none), a random setup token. */
async function startCore(name, corePort, { template, siteName, baseUrl = "", email = "", env: extra = {} }) {
  const dir = join(OUT, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, "media"), { recursive: true });
  const db = join(dir, "core.db");
  const token = randomBytes(24).toString("hex");
  const env = {
    ...process.env,
    OVERTCMS_DB_DRIVER: "sqlite",
    OVERTCMS_DB_DSN: db,
    OVERTCMS_SETUP_TOKEN: token,
    OVERTCMS_SECRET_KEY: randomBytes(32).toString("hex"),
    OVERTCMS_DEFAULT_SITE_NAME: siteName,
    OVERTCMS_DEFAULT_SITE_BASE_URL: baseUrl,
    OVERTCMS_MEDIA_DRIVER: "local",
    OVERTCMS_MEDIA_LOCAL_DIR: join(dir, "media"),
    OVERTCMS_COOKIE_SECURE: "false",
    ...extra,
  };
  const log = `${name}/core-setup.log`;
  await run(BIN, ["migrate"], { env, log });
  if (template) {
    await run(BIN, ["schema", "apply", "--db-driver=sqlite", `--db-dsn=${db}`, "--file", join(CLIENTS, template, "schema/schema.json")], { env, log });
    await run(BIN, ["import", "--db-driver=sqlite", `--db-dsn=${db}`, "--in", join(CLIENTS, template, "schema/seed.ndjson")], { env, log });
  }
  const child = start(BIN, ["serve"], { env: { ...env, OVERTCMS_BIND: `127.0.0.1:${corePort}` }, log: `${name}/core.log` });
  const url = `http://127.0.0.1:${corePort}`;
  await waitUrl(`${url}/readyz`);
  // Generated test values: never printed; the owner credentials are kept in creds.txt (0600).
  const creds = { email: email || `owner-${randomBytes(3).toString("hex")}@studio.test`, password: randomBytes(18).toString("base64url") };
  saveCreds(name, creds);
  return { url, token, creds, child };
}

function saveCreds(name, creds) {
  const file = join(OUT, name, "creds.txt");
  writeFileSync(file, `EMAIL=${creds.email}\nPASSWORD=${creds.password}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
}

let studioDist = "";
/** `vite preview` of the Studio build, against one Core. */
async function startStudio(name, studioPort, coreUrl, env = {}) {
  const child = start(process.execPath, [join(STUDIO, "node_modules/vite/bin/vite.js"), "preview", "--outDir", studioDist, "--bypass-lock"], {
    // The preview sends the Docker image's Content-Security-Policy; local sites and the mock model are http.
    env: { ...process.env, OVERTCMS_API_URL: coreUrl, STUDIO_PORT: String(studioPort), STUDIO_CANVAS_URL: "", STUDIO_THEME: "", STUDIO_DEMO: "", STUDIO_CONNECT_SRC: "", ...env },
    log: `${name}/studio.log`,
  });
  const url = `http://127.0.0.1:${studioPort}`;
  await waitUrl(`${url}/`);
  return { url, child };
}

// Sites: static builds served like a host would ------------------------------------------------

const TYPES = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp", ".mp4": "video/mp4", ".woff2": "font/woff2", ".xml": "application/xml", ".txt": "text/plain", ".md": "text/markdown" };

/** `hidden`: paths it answers 404 for, like a host still serving a build from before they existed. */
function staticServer(listenPort, origin = `http://127.0.0.1:${listenPort}`) {
  const s = { root: "", url: origin, server: null, hidden: new Set() };
  s.server = createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url ?? "/", origin).pathname);
    const tries = s.hidden.has(path.replace(/\.html$/, "")) ? [] : path.endsWith("/") ? [`${path}index.html`] : [path, `${path}.html`, `${path}/index.html`];
    for (const t of tries) {
      const file = join(s.root, t);
      if (file.startsWith(s.root + sep) && existsSync(file) && statSync(file).isFile()) {
        res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
        createReadStream(file).pipe(res);
        return;
      }
    }
    res.writeHead(404, { "content-type": TYPES[".html"] });
    if (existsSync(join(s.root, "404.html"))) createReadStream(join(s.root, "404.html")).pipe(res);
    else res.end("Not found");
  });
  s.listen = () => new Promise((ok) => s.server.listen(listenPort, "127.0.0.1", ok));
  s.close = () => new Promise((done) => s.server.close(() => done()));
  return s;
}

async function buildSite(client, coreUrl, name, env = {}) {
  const dir = join(OUT, name);
  rmSync(dir, { recursive: true, force: true });
  const cwd = join(CLIENTS, client);
  await run(process.execPath, [join(cwd, "node_modules/astro/bin/astro.mjs"), "build", "--outDir", dir], {
    cwd,
    env: { ...process.env, OVERTCMS_URL: coreUrl, OVERTCMS_SEED_PREVIEW: "", ...env },
    log: `${name}.log`,
  });
  return dir;
}
const read = (dir, file) => readFileSync(join(dir, file), "utf8");

// Results ------------------------------------------------------------------------------------

const results = [];
const writes = [];
let page;
let suite = "";

async function check(n, title, fn) {
  const t0 = Date.now();
  const label = `[${suite}] ${title}`;
  try {
    const detail = (await fn()) ?? "";
    results.push({ n, suite, title, ok: true, detail, ms: Date.now() - t0 });
    console.log(`  PASS ${n}. ${label}${detail ? ` (${detail})` : ""}`);
  } catch (err) {
    const detail = err instanceof Error ? err.message.split("\n")[0] : String(err);
    results.push({ n, suite, title, ok: false, detail, ms: Date.now() - t0 });
    console.log(`  FAIL ${n}. ${label}: ${detail}`);
    await page?.screenshot({ path: join(OUT, `fail-${suite}-${n}-${results.length}.png`) }).catch(() => undefined);
  }
}

function expect(cond, message) {
  if (!cond) throw new Error(message);
}

// Studio helpers -----------------------------------------------------------------------------

let APP = "";
const json = async (res) => {
  const body = await res.json().catch(() => ({}));
  if (!res.ok()) throw new Error(`${res.status()} ${res.url()}: ${JSON.stringify(body).slice(0, 200)}`);
  return body;
};
const admin = (path) => page.request.get(`${APP}${path}`).then(json);
/**
 * The middle of the page's first heading, in the window: the preview shows the site at its real
 * size (zoom 100%), so a fixed offset from the top could land in the page's margin.
 */
async function heroPoint(p) {
  const box = await p
    .frameLocator("[data-browser] .canvas-frame")
    .locator("h1")
    .first()
    .boundingBox({ timeout: 5000 })
    .catch(() => null);
  if (box) return { x: box.x + Math.min(box.width / 2, 120), y: box.y + Math.min(box.height / 2, 30) };
  const stage = await p.locator("[data-browser] .stage").boundingBox();
  return { x: stage.x + stage.width / 2, y: stage.y + Math.min(180, stage.height / 4) };
}
const delivery = (path) => page.request.get(`${APP}/delivery/v1/${path}`).then(json);
const adminPatch = (path, body) => page.request.patch(`${APP}${path}`, { data: body, headers: { Origin: APP, "Content-Type": "application/json" } }).then(json);

const shot = (name) => page.screenshot({ path: join(SHOTS, `${name}.png`) });
/** The authenticator setup key on the screen, without the spaces it is shown with. */
const setupKey = async () => (await page.textContent("[data-totp-secret]")).replace(/\s+/g, "");
/** Waits until no toast is showing (they leave after 4.5 to 9 s), for the screenshots the template's images are made from. */
const quiet = () => page.waitForFunction(() => !document.querySelector("[data-toast]"), null, { timeout: 10000 }).catch(() => undefined);

/** Console errors a check should see: not the 401s before signing in, not a missing canvas page being probed. */
function watchConsole(p) {
  const errors = [];
  p.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  p.on("console", (m) => {
    if (m.type() !== "error") return;
    const text = m.text();
    const where = m.location()?.url ?? "";
    // Signed out (me, refresh) and the deliberate wrong password and wrong code checks.
    if (/status of 401/.test(text) && /\/auth\/(me|refresh|login|mfa\/verify|mfa\/totp\/confirm)$/.test(where)) return;
    if (/status of 404/.test(text) && /\/studio-canvas\/?$/.test(where)) return;
    // Connect external AI asks whether Core signs MCP clients in with OAuth; off, Core says 404.
    if (/status of 404/.test(text) && /\/\.well-known\/oauth-authorization-server$/.test(where)) return;
    // A save against a stale version: Studio reads the entry again and merges (the conflict check).
    if (/status of 409/.test(text) && /\/admin-api\/v1\//.test(where)) return;
    errors.push(`${text.slice(0, 200)}${where ? ` @ ${where}` : ""}`);
  });
  return errors;
}

/** First-run setup through Studio's own screen. */
async function setupOwner(core, name = "Site owner") {
  await page.goto(`${APP}/`);
  await page.waitForSelector("[data-setup]");
  await page.fill("#su-token", core.token);
  await page.fill("#su-name", name);
  await page.fill("#su-email", core.creds.email);
  await page.fill("#su-password", core.creds.password);
  await page.click("[data-setup] button[type=submit]");
}

async function signIn(creds) {
  await page.waitForSelector("[data-sign-in]");
  await page.fill("#si-email", creds.email);
  await page.fill("#si-password", creds.password);
  await page.click("[data-sign-in] button[type=submit]");
}

/** RFC 6238: the six-digit code an authenticator app shows for a base32 secret. */
function totp(secret, at = Date.now()) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const c of secret.replace(/=+$/, "").replace(/\s+/g, "").toUpperCase()) bits += alphabet.indexOf(c).toString(2).padStart(5, "0");
  const key = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30000)));
  const h = createHmac("sha1", key).update(counter).digest();
  const o = h[h.length - 1] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, "0");
}

// 1. The shell: Dock's Core and site; sign-in, the four places, the sidebar, themes, a demo chat --

const THREADS_KEY = "overtcms.studio.ai.threads.default";
const HOME_ID = "0195a1e1-4c00-7000-8000-000000000901";

/** From a new chat, sends `prompt` with the demo assistant (turned on from the key dialog Send opens when no model is set). */
async function demoChat(p, prompt) {
  await p.goto(`${APP}/`);
  await p.waitForSelector('[data-page="home"] [data-prompt]', { timeout: 20000 });
  await p.fill("[data-prompt]", prompt);
  await p.click("[data-send]");
  const modal = await p.waitForSelector("[data-key-modal]", { timeout: 2500 }).catch(() => null);
  if (modal) await p.click("[data-ai-try-demo]");
  await p.waitForURL(/\/chat\/[^/]+$/, { timeout: 15000 });
  await p.waitForSelector('[data-msg="assistant"]', { timeout: 30000 });
  await p.waitForSelector('[data-chat][data-chat-status="idle"]', { timeout: 30000 });
  return new URL(p.url()).pathname;
}

/** Five chats of the default site, changed today (two), yesterday, three days ago and three weeks ago. */
function seedThreads() {
  const day = 24 * 3600 * 1000;
  const now = Date.now();
  // Never in the future: before 9 in the morning, today's chats move to just before now, still in
  // their order (the later hour, the nearer now).
  const at = (days, hour) => {
    const d = new Date(now);
    d.setDate(d.getDate() - days);
    d.setHours(hour, 0, 0, 0);
    return Math.min(d.getTime(), now - (25 - hour) * 60000);
  };
  const t = (id, title, updatedAt) => ({ id, site: "default", title, createdAt: updatedAt - day, updatedAt, messages: [], items: [], tabs: [], activeTab: null });
  return [t("e2e-today-1", "Rewrite the Home hero", at(0, 9)), t("e2e-today-2", "Pricing page copy", at(0, 8)), t("e2e-yesterday", "Add an FAQ section", at(1, 15)), t("e2e-week", "Audit SEO & llms.txt", at(3, 11)), t("e2e-older", "Draft a launch post", at(21, 10))];
}

async function shellSuite(browser) {
  suite = "shell";
  console.log("Shell: starting Core, Dock's site and Studio…");
  const core = await startCore("dock", PORTS.dockCore, { template: "dock", siteName: "Dock", baseUrl: `http://localhost:${PORTS.dockSite}` });
  const site = staticServer(PORTS.dockSite);
  site.root = await buildSite("dock", core.url, "dock-site-0");
  await site.listen();
  const studio = await startStudio("dock", PORTS.dockStudio, core.url);
  APP = studio.url;
  mkdirSync(SHELL_SHOTS, { recursive: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: "light", deviceScaleFactor: 1 });
  page = await context.newPage();
  const consoleErrors = watchConsole(page);
  const creds = core.creds;
  const hero = async () => {
    const r = await admin(`${SITE_API}/collections/pages/entries/${HOME_ID}`);
    const e = r.entry ?? r;
    return (e.draftData?.blocks ?? []).map((b) => b.heading ?? "").join(" | ");
  };
  let chatPath = "";

  try {
    await check(1, "First-run setup and sign-in through Studio's proxy", async () => {
      const status = await (await fetch(`${APP}/admin-api/v1/auth/status`)).json();
      expect(status.setupRequired === true, "fresh Core should ask for setup");
      await setupOwner(core);
      await page.waitForSelector("[data-sidebar] [data-site-switcher=default]", { timeout: 30000 });
      await page.click("[data-account]");
      await page.click("[data-sign-out]");
      await page.waitForSelector("[data-sign-in]");
      expect((await page.request.get(`${APP}/admin-api/v1/auth/me`)).status() === 401, "still signed in after sign-out");
      // The screenshot shows a stand-in address, never the generated account.
      await page.fill("#si-email", "theo@example.com");
      await shot("sign-in");
      await page.fill("#si-email", creds.email);
      await page.fill("#si-password", "not the password");
      await page.click("[data-sign-in] button[type=submit]");
      await page.waitForSelector(".form-error");
      await page.fill("#si-password", "");
      await page.fill("#si-password", creds.password);
      await page.click("[data-sign-in] button[type=submit]");
      await page.waitForSelector('[data-page="home"]', { timeout: 20000 });
      const me = await admin("/admin-api/v1/auth/me");
      expect(me.user?.role === "owner", "signed-in user is not the owner");
      const cookies = await page.context().cookies();
      expect(cookies.length > 0 && cookies.every((c) => c.domain === "127.0.0.1"), "session cookie is not on Studio's origin");
      return "setup → sign out → wrong password rejected → sign in";
    });

    await check(1, "Four places; older addresses open a new chat with their site active; back, forward and refresh", async () => {
      const places = [
        ["/", '[data-page="home"]'],
        ["/media", '[data-page="media"]'],
        ["/settings/visibility", '[data-page="settings"][data-tab="visibility"]'],
        ["/settings/team", '[data-page="settings"][data-tab="team"]'],
      ];
      for (const [path, selector] of places) {
        await page.goto(`${APP}${path}`);
        await page.waitForSelector(selector, { timeout: 20000 });
      }
      await page.goto(`${APP}/settings`);
      await page.waitForURL(/\/settings\/ai$/);
      // All sites: one card per site, the open one marked; a click on it opens its new chat.
      await page.goto(`${APP}/sites`);
      await page.waitForSelector('[data-page="sites"] [data-site-card="default"]', { timeout: 20000 });
      expect((await page.getAttribute('[data-site-card="default"] [data-open-site]', "aria-current")) === "true", "All sites does not mark the open site");
      expect(await page.isVisible("[data-sites-note]"), "All sites does not say where sites are created");
      await page.click('[data-site-card="default"] [data-open-site]');
      await page.waitForSelector('[data-page="home"]', { timeout: 20000 });
      expect(new URL(page.url()).pathname === "/", "opening a site from All sites did not go to its new chat");
      await page.click("[data-site-switcher]");
      await page.click("[data-all-sites]");
      await page.waitForSelector('[data-page="sites"]', { timeout: 20000 });
      await page.keyboard.press("Escape");
      const old = ["/sites/default", "/sites/default/editor", "/sites/default/content/posts/x", "/sites/default/settings/site", "/publish", "/chat"];
      for (const path of old) {
        await page.evaluate(() => localStorage.removeItem("studio:site"));
        await page.goto(`${APP}${path}`);
        await page.waitForSelector('[data-page="home"]', { timeout: 20000 });
        expect(new URL(page.url()).pathname === "/", `${path} stayed at ${page.url()}`);
        expect((await page.getAttribute("[data-site-switcher]", "data-site-switcher")) === "default", `${path}: the active site is not default`);
      }
      expect((await page.evaluate(() => localStorage.getItem("studio:site"))) === "default", "the site named by /sites/default is not remembered");
      await page.goto(`${APP}/nowhere`);
      await page.waitForSelector("text=Page not found");
      await page.goto(`${APP}/media`);
      await page.waitForSelector('[data-page="media"]');
      await page.click("[data-nav=settings]");
      await page.waitForSelector('[data-page="settings"]');
      await page.goBack();
      await page.waitForSelector('[data-page="media"]');
      await page.goForward();
      await page.waitForSelector('[data-page="settings"]');
      await page.reload();
      await page.waitForSelector('[data-page="settings"]');
      return `${places.length} places; ${old.join(", ")} → /`;
    });

    await check(1, "The sidebar: chats grouped by day; Rename and Delete from a chat's menu", async () => {
      await page.evaluate(([key, list]) => localStorage.setItem(key, JSON.stringify(list)), [THREADS_KEY, seedThreads()]);
      await page.goto(`${APP}/`);
      await page.waitForSelector("[data-thread-group]");
      const groups = await page.locator("[data-thread-group]").evaluateAll((els) => els.map((e) => `${e.dataset.threadGroup}: ${[...e.querySelectorAll("[data-thread-link]")].map((a) => a.textContent).join(", ")}`));
      const want = ["Today: Rewrite the Home hero, Pricing page copy", "Yesterday: Add an FAQ section", "Previous 7 days: Audit SEO & llms.txt", "Older: Draft a launch post"];
      expect(JSON.stringify(groups) === JSON.stringify(want), `groups: ${groups.join(" / ")}`);
      await page.hover('[data-thread-link="e2e-today-2"]');
      await page.click('[data-thread-menu="e2e-today-2"]');
      await page.click('[data-rename-thread="e2e-today-2"]');
      await page.fill('[data-thread-rename-input="e2e-today-2"]', "Launch checklist");
      await page.keyboard.press("Enter");
      await page.locator('[data-thread-link="e2e-today-2"]', { hasText: "Launch checklist" }).waitFor();
      await page.hover('[data-thread-link="e2e-week"]');
      await page.click('[data-thread-menu="e2e-week"]');
      await page.click('[data-pin-thread="e2e-week"]');
      await page.waitForSelector('[data-thread-group="Pinned"] [data-thread-link="e2e-week"]');
      const first = await page.locator("[data-thread-group]").first().getAttribute("data-thread-group");
      expect(first === "Pinned", `the first group is ${first}`);
      await page.hover('[data-thread-link="e2e-week"]');
      await page.click('[data-thread-menu="e2e-week"]');
      await page.click('[data-pin-thread="e2e-week"]');
      await page.waitForSelector('[data-thread-group="Pinned"]', { state: "detached" });
      await page.hover('[data-thread-link="e2e-older"]');
      await page.click('[data-thread-menu="e2e-older"]');
      await page.click('[data-delete-thread="e2e-older"]');
      await page.click("[data-confirm]");
      await page.waitForSelector('[data-thread-link="e2e-older"]', { state: "detached" });
      const stored = await page.evaluate((key) => JSON.parse(localStorage.getItem(key)).map((t) => t.title), THREADS_KEY);
      expect(stored.includes("Launch checklist") && !stored.includes("Draft a launch post"), `stored: ${stored.join(", ")}`);
      await page.click('[data-thread-link="e2e-week"]');
      await page.waitForURL(/\/chat\/e2e-week$/);
      await page.waitForSelector('[data-thread-link="e2e-week"][aria-current="page"]');
      await page.click("[data-new-chat]");
      await page.waitForSelector('[data-page="home"]');
      return "4 groups in order; renamed; pinned first and unpinned; deleted (with a confirmation); the open chat is marked";
    });

    await check(1, "⌘\\ hides the sidebar and it stays hidden; below 900px it slides over the page", async () => {
      await page.keyboard.press("ControlOrMeta+Backslash");
      await page.waitForSelector(".app.sidebar-hidden [data-show-sidebar]");
      await page.reload();
      await page.waitForSelector(".app.sidebar-hidden [data-show-sidebar]");
      await page.click("[data-show-sidebar]");
      await page.waitForSelector(".app:not(.sidebar-hidden) [data-sidebar]");
      await page.setViewportSize({ width: 800, height: 800 });
      await page.waitForSelector(".app.narrow.sidebar-hidden");
      await page.click("[data-show-sidebar]");
      await page.waitForSelector(".app.narrow [data-sidebar].open");
      await page.waitForTimeout(250);
      await shot("shell-narrow-open");
      await page.keyboard.press("Escape");
      await page.waitForSelector(".app.narrow.sidebar-hidden");
      await page.click("[data-show-sidebar]");
      await page.click(".scrim", { position: { x: 700, y: 400 } });
      await page.waitForSelector(".app.narrow.sidebar-hidden");
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.waitForSelector(".app:not(.sidebar-hidden):not(.narrow)");
      return "hidden across a reload; shown again; the slide-over closes with Esc and the scrim";
    });

    await check(1, "Account menu › Appearance, in its row: Light, Dark and System; the dark theme is charcoal, never black", async () => {
      const pick = async (label) => {
        await page.click("[data-account]");
        // In the menu itself (no submenu); the menu stays open to show the change.
        await page.click(`[data-appearance] [data-appearance-menu] [data-theme-pick="${label.toLowerCase()}"]`);
        await page.waitForSelector(`[data-theme-pick="${label.toLowerCase()}"][aria-checked="true"]`);
        await page.keyboard.press("Escape");
        await page.waitForSelector(".account-menu", { state: "detached" });
      };
      await pick("Dark");
      expect((await page.getAttribute("html", "data-ui")) === "dark", "not dark");
      const dark = await page.evaluate(() => [".app-main", ".sidebar"].map((s) => getComputedStyle(document.querySelector(s)).backgroundColor));
      expect(dark.join() === "rgb(24, 24, 24),rgb(33, 33, 33)", `dark surfaces: ${dark.join(" / ")}`);
      await pick("Light");
      const light = await page.evaluate(() => [".app-main", ".sidebar"].map((s) => getComputedStyle(document.querySelector(s)).backgroundColor));
      expect(light.join() === "rgb(255, 255, 255),rgb(247, 246, 243)", `light surfaces: ${light.join(" / ")}`);
      await pick("System");
      expect((await page.evaluate(() => localStorage.getItem("studio:ui-theme"))) === null, "System is stored");
      expect((await page.getAttribute("html", "data-ui")) === "light", "System does not follow the light system setting");
      return `dark ${dark.join(" / ")}; light ${light.join(" / ")}`;
    });

    await check(1, "The demo: a hero rewrite shows in the preview browser; Publish waits on an Approval Card; Cancel; Undo changes", async () => {
      const before = await hero();
      chatPath = await demoChat(page, "Rewrite the Home hero");
      await page.waitForSelector('[data-tool="update_block"][data-tool-status="done"]', { state: "attached", timeout: 30000 });
      await page.waitForSelector('[data-thread-group="Today"] [data-thread-link][aria-current="page"]');
      // Done, each run of steps is one closed line that says what it did, with a sentence between the runs.
      const group = await page.getAttribute("[data-tool-group]", "data-tool-group");
      expect(Number(group) >= 2, `the tool calls are not grouped (${group})`);
      expect((await page.getAttribute("[data-tool-group-toggle]", "aria-expanded")) === "false", "the finished group is still open");
      const lines = await page.locator(".turn").last().locator("[data-tool-group-toggle]").allInnerTexts();
      expect(lines.length === 2 && /^Listed \d+ pages, read Home$/.test(lines[0].trim()) && /^Updated Home · Hero/.test(lines[1].trim()), `the runs read ${JSON.stringify(lines)}`);
      expect((await page.locator(".turn").last().locator('[data-msg="assistant"]', { hasText: "Found it." }).count()) === 1, "no sentence between the runs");
      // The turn ends with what it edited, in words.
      await page.waitForSelector("[data-edited-card]", { timeout: 10000 });
      const edited = await page.locator("[data-edited-card]").innerText();
      const counts = await page.locator('[data-edited-entry="Home"] [data-word-counts]').getAttribute("data-word-counts");
      expect(/^Edited 1 page/.test(edited) && /^\+[1-9]\d* -\d+$/.test(counts ?? ""), `the Edited card: ${edited.replace(/\s+/g, " ")} (${counts})`);
      expect((await page.locator(".steps").nth(1).locator("[data-word-counts]").getAttribute("data-word-counts")) === counts, "the update's line and the Edited card count different words");
      let changed = "";
      for (let i = 0; i < 50 && (!changed || changed === before); i++) {
        changed = await hero();
        if (changed === before) await sleep(300);
      }
      expect(changed !== before, "Core's draft of Home did not change");
      const heading = changed.split(" | ").find((h, i) => h !== before.split(" | ")[i]);
      await page.waitForSelector('[data-browser="browser"] [data-canvas-state="ready"]', { timeout: 30000 });
      await page.frameLocator("[data-browser] .canvas-frame").locator(`text=${heading}`).first().waitFor({ timeout: 20000 });
      expect((await page.getAttribute("[data-address]", "data-address")) === "/", "the browser is not on /");
      expect((await page.locator('[data-publish-pill="drafts"]').innerText()).includes("1"), "the Publish pill does not count the draft");
      await page.fill("[data-prompt]", "Publish");
      await page.click("[data-send]");
      await page.waitForSelector("[data-approval]", { timeout: 20000 });
      expect((await page.locator('[data-browser="browser"]').count()) === 1, "the approval moved the browser away from the page");
      await page.click("[data-decline]");
      await page.waitForSelector('[data-tool="publish_entries"][data-tool-status="cancelled"]', { state: "attached", timeout: 15000 });
      await page.waitForSelector('[data-chat][data-chat-status="idle"]', { timeout: 30000 });
      expect((await hero()) === changed, "Cancel changed the draft");
      await page.click("[data-undo-turn]");
      await page.locator("[data-notice]", { hasText: "Undid the last AI turn" }).waitFor({ timeout: 10000 });
      // The undo is saved to Core a moment later, like any draft.
      let back = "";
      for (let i = 0; i < 50 && back !== before; i++) {
        back = await hero();
        if (back !== before) await sleep(300);
      }
      expect(back === before, `Undo left Core's Home at ${back.slice(0, 80)}`);
      await page.waitForSelector('[data-publish-pill="live"]', { timeout: 10000 });
      expect((await page.locator("[data-edited-card]").count()) === 0, "the Edited card stayed after Undo");
      return `${lines.join(" | ")} · Edited 1 page ${counts} · "${heading}" drafted and shown → Publish card → Cancel → Undo → back to "${before.split(" | ")[0]}", Edited card gone`;
    });

    await check(1, "The preview browser: route switcher, Back, Point to ask, Changes, Files, Mobile, the site's theme, the Publish dialog, drag-and-drop", async () => {
      await page.fill("[data-prompt]", "Rewrite the Home hero");
      await page.click("[data-send]");
      await page.waitForSelector('[data-chat][data-chat-status="idle"]', { timeout: 30000 });
      await page.waitForSelector('[data-browser="browser"] [data-canvas-state="ready"]', { timeout: 30000 });
      // A new tab lists every page and file to start from; the address bar is an input, as a browser's.
      await page.click("[data-new-canvas]");
      await page.waitForSelector("[data-new-tab]");
      const routes = await page.locator("[data-new-tab-page]").evaluateAll((els) => els.map((e) => e.dataset.newTabPage));
      expect(routes.includes("/") && routes.length >= 4 && routes.includes("/llms.txt"), `routes: ${routes.join(", ")}`);
      expect((await page.locator('[data-new-tab-page="/"] .draft-dot').count()) === 1, "Home has no draft dot");
      await page.locator(".canvas-tab").last().hover();
      await page.locator("[data-close-canvas]").last().click();
      await page.waitForSelector("[data-new-tab]", { state: "detached" });
      const target = routes.find((r) => r !== "/" && !r.endsWith(".txt") && !r.endsWith(".xml"));
      await page.fill("[data-address]", target);
      await page.press("[data-address]", "Enter");
      await page.waitForSelector(`[data-address="${target}"]`, { timeout: 10000 });
      await page.click("[data-browser-back]");
      await page.waitForSelector('[data-address="/"]', { timeout: 10000 });
      await page.click("[data-browser-forward]");
      await page.waitForSelector(`[data-address="${target}"]`, { timeout: 10000 });
      await page.click("[data-browser-back]");
      await page.waitForSelector('[data-address="/"]');
      // Point to ask: the hero becomes a chip in the composer.
      await page.click("[data-point-to-ask]");
      await page.waitForSelector("[data-point-hint]");
      const hero = await heroPoint(page);
      await page.mouse.move(hero.x, hero.y);
      await page.waitForSelector(".ov-hover", { timeout: 10000 });
      await page.mouse.click(hero.x, hero.y);
      await page.waitForSelector('[data-attached-kind="block"]', { timeout: 10000 });
      const chip = await page.locator('[data-attached-kind="block"]').innerText();
      expect(/ · \/$/.test(chip.trim()), `the chip says ${chip}`);
      expect(await page.waitForFunction(() => document.activeElement?.matches("[data-prompt]"), null, { timeout: 3000 }).then(() => true, () => false), "the composer is not focused");
      expect((await page.locator("[data-point-hint]").count()) === 0, "Point to ask is still on");
      await page.click('[data-attached-kind="block"] button');
      await page.waitForSelector("[data-attached]", { state: "detached" });
      // Point to ask again, then Esc leaves it.
      await page.click("[data-point-to-ask]");
      await page.waitForSelector("[data-point-hint]");
      await page.keyboard.press("Escape");
      await page.waitForSelector("[data-point-hint]", { state: "detached" });
      // Changes: a row per change (its words +N −M), opening to a unified diff, word by word; Revert is there.
      await page.click('[data-browser-view="changes"]');
      const homeRow = `[data-changes] [data-diff-entry="${HOME_ID}"]`;
      await page.waitForSelector(`${homeRow} [data-change-toggle]`, { timeout: 10000 });
      expect(/^\+\d+/.test((await page.getAttribute(`${homeRow} [data-word-counts]`, "data-word-counts")) ?? ""), "the Home row does not count its words");
      if ((await page.getAttribute(`${homeRow} [data-change-toggle]`, "aria-expanded")) !== "true") await page.click(`${homeRow} [data-change-toggle]`);
      await page.waitForSelector(`${homeRow} .udiff-line.add ins`, { timeout: 10000 });
      // Each change is named in the site's words ("Hero · Heading"), never by the field's storage.
      const fields = await page.locator(`[data-diff-entry="${HOME_ID}"] .diff-field`).allInnerTexts();
      expect(fields.length > 0 && fields.every((f) => !/blocks|\b\d+ · /i.test(f)), `the changes are labelled ${fields.join(", ")}`);
      await page.waitForSelector(`[data-revert="${HOME_ID}"]`);
      await page.waitForSelector("[data-changes-undo]:not([disabled])");
      // Files: llms.txt as Core serves it, typed in the address bar.
      await page.fill("[data-address]", "/llms.txt");
      await page.press("[data-address]", "Enter");
      await page.waitForSelector('[data-files="llms.txt"] [data-artifact-state="on"]', { timeout: 15000 });
      const llms = await page.locator('[data-files="llms.txt"] .code-t').allInnerTexts();
      expect(llms.some((l) => l.startsWith("# ")), "llms.txt has no title line");
      // Mobile, from the one device button's menu: the page is laid out 390px wide (the phone is
      // scaled down only to fit a short pane, as the frame's transform, never its layout).
      await page.click('[data-browser-view="browser"]');
      await page.click("[data-device-menu]");
      await page.click('[data-device="mobile"]');
      await page.waitForSelector('[data-device-frame="mobile"]');
      await page.waitForTimeout(400);
      const phone = await page.locator("[data-browser] .canvas-frame").evaluate((el) => el.offsetWidth);
      expect(phone === 390, `the device is ${phone}px wide`);
      await page.click("[data-device-menu]");
      await page.click('[data-device="desktop"]');
      // The site's own Light and Dark (in ⋯), apart from Studio's.
      await page.click("[data-browser-more]");
      await page.click('[data-site-theme-pick="dark"]');
      await page.waitForSelector('[data-device-frame][data-site-theme="dark"]');
      expect((await page.getAttribute("html", "data-ui")) !== "dark", "the site's theme changed Studio's");
      await page.click("[data-browser-more]");
      await page.click('[data-site-theme-pick="light"]');
      await page.waitForSelector('[data-device-frame][data-site-theme="light"]');
      // The Publish dialog: what changed, one action; closed without publishing.
      await page.click('[data-publish-pill="drafts"]');
      await page.waitForSelector(".modal [data-confirm-publish]");
      expect((await page.locator(".modal [data-confirm-publish]").innerText()).includes("Publish live"), "the dialog's action is not Publish live");
      expect((await page.locator(".modal [data-publish-list] li, .modal .publish-row").count()) >= 1, "the dialog lists nothing");
      await page.keyboard.press("Escape");
      await page.waitForSelector(".modal", { state: "detached" });
      // Drag an image onto the composer: it goes to Media and comes back as a chip.
      const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
      const dt = await page.evaluateHandle((b64) => {
        const d = new DataTransfer();
        const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        d.items.add(new File([bytes], "dropped-dot.png", { type: "image/png" }));
        return d;
      }, png);
      await page.dispatchEvent(".chat-compose .composer", "dragenter", { dataTransfer: dt });
      await page.dispatchEvent(".chat-compose .composer", "dragover", { dataTransfer: dt });
      await page.waitForSelector(".composer.dragging .composer-drop");
      await page.dispatchEvent(".chat-compose .composer", "drop", { dataTransfer: dt });
      await page.waitForSelector('[data-attached-kind="media"]', { timeout: 15000 });
      const media = await admin(`${SITE_API}/media?limit=100`);
      const files = JSON.stringify(media);
      expect(files.includes("dropped-dot"), "the dropped image is not in Media");
      await page.click('[data-attached-kind="media"] button');
      return `${routes.length} routes; ${target} and back; chip "${chip.trim()}"; Changes; llms.txt; 390px; Publish live; dropped-dot.png uploaded`;
    });

    await check(1, "The browser fills the pane; zoom 50–200% from ⋯ and ⌘−/⌘=/⌘0 (in the page too), kept per site; ⤢ hides the chat; the chat's ⋯ renames and pins", async () => {
      await page.click('[data-browser-view="browser"]');
      if (await page.$('[data-device-frame="mobile"]')) {
        await page.click("[data-device-menu]");
        await page.click('[data-device="desktop"]');
      }
      await page.waitForSelector('[data-browser="browser"] [data-canvas-state="ready"]', { timeout: 30000 });
      const frame = () =>
        page.evaluate(() => {
          const c = document.querySelector("[data-browser] .canvas");
          const f = c.querySelector(".canvas-frame");
          return { zoom: Number(c.dataset.zoom), area: c.clientWidth, frame: f.offsetWidth, stage: c.querySelector(".stage").offsetWidth };
        });
      const at100 = await frame();
      expect(at100.zoom === 100 && Math.abs(at100.frame - at100.area) <= 2, `at 100% the page is ${at100.frame}px in a ${at100.area}px pane`);
      // ⋯ › Zoom in, three steps: 150%. The page is laid out at pane/zoom and scaled up to fill it.
      await page.click("[data-browser-more]");
      for (let i = 0; i < 3; i++) await page.click("[data-zoom-in]");
      expect((await page.getAttribute(".browser-menu .menu-zoom", "data-zoom")) === "150", "the menu does not say 150%");
      await page.keyboard.press("Escape");
      const at150 = await frame();
      expect(at150.zoom === 150 && Math.abs(at150.frame * 1.5 - at150.area) <= 3, `at 150% the page is ${at150.frame}px for a ${at150.area}px pane`);
      expect((await page.evaluate(() => localStorage.getItem("studio:zoom:default"))) === "1.5", "the zoom is not kept for the site");
      await page.reload();
      await page.waitForSelector('[data-browser="browser"] [data-canvas-state="ready"]', { timeout: 30000 });
      expect((await frame()).zoom === 150, "the zoom is lost on reload");
      // The keys, with the focus in the browser.
      await page.focus("[data-browser-reload]");
      await page.keyboard.press("ControlOrMeta+Minus");
      await page.waitForSelector('[data-browser] .canvas[data-zoom="125"]');
      await page.keyboard.press("ControlOrMeta+Equal");
      await page.waitForSelector('[data-browser] .canvas[data-zoom="150"]');
      await page.keyboard.press("ControlOrMeta+Digit0");
      await page.waitForSelector('[data-browser] .canvas[data-zoom="100"]');
      for (let i = 0; i < 12; i++) await page.keyboard.press("ControlOrMeta+Minus");
      await page.waitForSelector('[data-browser] .canvas[data-zoom="50"]');
      await page.keyboard.press("ControlOrMeta+Digit0");
      await page.waitForSelector('[data-browser] .canvas[data-zoom="100"]');
      // The same keys with the focus inside the page itself: the canvas sends them up to Studio,
      // and keeps the browser from zooming the frame on its own (each keydown was prevented).
      const inPage = await (await page.$("[data-browser] .canvas-frame")).contentFrame();
      await inPage.evaluate(() => {
        window.__zoomKeys = [];
        window.addEventListener("keydown", (e) => {
          if (e.key !== "Meta" && e.key !== "Control") window.__zoomKeys.push(e.defaultPrevented);
        });
      });
      await page.frameLocator("[data-browser] .canvas-frame").locator("h1").first().click();
      expect(await inPage.evaluate(() => document.hasFocus()), "the page does not have the focus");
      await page.keyboard.press("ControlOrMeta+Minus");
      await page.waitForSelector('[data-browser] .canvas[data-zoom="90"]');
      await page.keyboard.press("ControlOrMeta+Equal");
      await page.waitForSelector('[data-browser] .canvas[data-zoom="100"]');
      await page.keyboard.press("ControlOrMeta+Equal");
      await page.waitForSelector('[data-browser] .canvas[data-zoom="110"]');
      await page.keyboard.press("ControlOrMeta+Digit0");
      await page.waitForSelector('[data-browser] .canvas[data-zoom="100"]');
      const prevented = await inPage.evaluate(() => window.__zoomKeys);
      expect(prevented.length === 4 && prevented.every(Boolean), `in the page, the zoom keys were prevented: ${JSON.stringify(prevented)}`);
      // A menu over the browser closes when the page itself is clicked: that click never reaches
      // Studio's document, so the menu watches for the focus moving into the frame.
      await page.click("[data-browser-more]");
      await page.waitForSelector(".browser-menu");
      await page.frameLocator("[data-browser] .canvas-frame").locator("h1").first().click();
      await page.waitForSelector(".browser-menu", { state: "detached", timeout: 3000 });
      // ⤢ hides the chat; Esc brings it back.
      await page.click('[data-expand-browser="off"]');
      await page.waitForSelector(".workspace-split.expanded");
      expect(!(await page.isVisible("[data-chat-pane]")), "the chat is still showing");
      const wide = await frame();
      expect(wide.area > at100.area + 200, `expanded, the pane is ${wide.area}px (was ${at100.area})`);
      await page.keyboard.press("Escape");
      await page.waitForSelector(".workspace-split:not(.expanded)");
      await page.waitForSelector("[data-chat-pane]");
      // The chat's ⋯: Rename in place, Pin (the sidebar follows).
      await page.click("[data-chat-menu]");
      await page.click("[data-chat-rename]");
      await page.fill("[data-chat-rename-input]", "Hero rewrite");
      await page.keyboard.press("Enter");
      await page.locator("[data-chat-title]", { hasText: "Hero rewrite" }).waitFor();
      await page.click("[data-chat-menu]");
      await page.click('[data-chat-pin="off"]');
      await page.waitForSelector('[data-thread-group="Pinned"] [aria-current="page"]', { timeout: 5000 });
      await page.click("[data-chat-menu]");
      await page.click('[data-chat-pin="on"]');
      await page.waitForSelector('[data-thread-group="Pinned"]', { state: "detached" });
      // A tooltip, after its short wait.
      await page.hover("[data-browser-reload]");
      await page.waitForSelector('[data-tooltip]:has-text("Reload")', { timeout: 3000 });
      await page.mouse.move(5, 5);
      return `100%: ${at100.frame}/${at100.area}px; 150%: ${at150.frame}px laid out; kept per site; ⌘−/⌘=/⌘0, in the browser and in the page; 50% floor; ⋯ closes on a click in the page; expanded to ${wide.area}px; renamed; pinned and unpinned; a tooltip`;
    });

    await check(1, "Changes: Drafts, History (versions, what changed, Restore), Scheduled and Trash, from Core", async () => {
      await page.click('[data-browser-view="changes"]');
      await page.waitForSelector('[data-changes-list="drafts"]');
      // History of the open page: its versions, newest first, and what changed between two.
      await page.click('[data-changes-tab="history"]');
      await page.waitForSelector("[data-history] [data-version]", { timeout: 10000 });
      const versions = await page.locator("[data-history] [data-version]").evaluateAll((els) => els.map((e) => Number(e.dataset.version)));
      expect(versions.length >= 1 && versions.every((v, i) => i === 0 || v < versions[i - 1]), `versions: ${versions.join(", ")}`);
      const core = await admin(`${SITE_API}/collections/pages/entries/${HOME_ID}/versions`).catch(() => null);
      const coreCount = (core?.versions ?? []).length;
      expect(!core || coreCount === versions.length, `Studio lists ${versions.length} versions, Core ${coreCount}`);
      if (versions.length > 1) {
        await page.click(`[data-version-diff-toggle="${versions[0]}"]`);
        await page.waitForSelector(`[data-version-diff="${versions[0]}"], [data-version="${versions[0]}"] .change-note`, { timeout: 10000 });
      }
      // Scheduled and Trash: Core's own lists (empty here is fine), never an error.
      await page.click('[data-changes-tab="scheduled"]');
      await page.waitForSelector('[data-changes-list="scheduled"] [data-scheduled], [data-changes-list="scheduled"] .center-empty, [data-changes-list="scheduled"] .empty', { timeout: 10000 });
      await page.click('[data-changes-tab="trash"]');
      await page.waitForSelector('[data-changes-list="trash"] [data-trash], [data-changes-list="trash"] .center-empty, [data-changes-list="trash"] .empty', { timeout: 10000 });
      expect((await page.locator('[data-changes] .field-error').count()) === 0, "a list failed to load");
      await page.click('[data-changes-tab="drafts"]');
      await page.click('[data-browser-view="browser"]');
      return `${versions.length} versions of Home; Scheduled and Trash load`;
    });

    await check(1, "Tabs: every tab alike (titled by its page, each closable); + and links open more (⌘-click behind, the link menu in front), each with its own history; × and a middle click close them; Expand, Changes and Publish at the right", async () => {
      await page.waitForSelector('[data-browser="browser"] [data-canvas-page="canvas"] [data-canvas-state="ready"]', { timeout: 30000 });
      const order = await page.evaluate(() => {
        const row = [...document.querySelector(".browser-tabs").children];
        const at = (sel) => row.findIndex((el) => el.matches(sel) || el.querySelector(sel));
        return { tabs: at("[data-canvas-tab]"), plus: at("[data-new-canvas]"), expand: at("[data-expand-browser]"), changes: at('[data-browser-view="changes"]'), publish: at("[data-publish-pill]"), count: row.length };
      });
      expect(order.tabs === 0 && order.plus === 1 && order.expand < order.changes && order.changes < order.publish && order.publish === order.count - 1, `the row: ${JSON.stringify(order)}`);
      expect((await page.locator('[data-close-canvas="canvas"]').count()) === 1, "the first tab has no ×");
      const tabs = () => page.locator("[data-canvas-tab]").evaluateAll((els) => els.map((e) => `${e.textContent.trim()}${e.getAttribute("aria-selected") === "true" ? " *" : ""}`));
      const address = () => page.getAttribute("[data-address]", "data-address");
      const before = await address();
      // ⌘-click a link of the page: a new canvas, behind; the main one stays in front, where it was.
      const main = page.frameLocator('[data-canvas-page="canvas"] .canvas-frame');
      const link = main.locator('a[href^="/"]:not([href="/"]):visible').first();
      const href = (await link.getAttribute("href")).replace(/\/+$/, "");
      await link.click({ modifiers: ["ControlOrMeta"] });
      await page.waitForFunction(() => document.querySelectorAll("[data-canvas-tab]").length === 2);
      let t = await tabs();
      expect(t[0].endsWith("*") && t[0] !== "Canvas *" && !t[1].endsWith("*") && (await address()) === before, `after ⌘-click: ${t.join(" | ")} at ${await address()}`);
      // Right-click it: Studio's own menu; Open in new canvas brings that canvas to the front.
      await link.click({ button: "right" });
      await page.waitForSelector("[data-link-new-tab]");
      expect((await page.locator(".link-menu [data-link-copy]").count()) === 1, "the link menu has no Copy link");
      await page.click("[data-link-new-tab]");
      await page.waitForFunction(() => document.querySelectorAll("[data-canvas-tab]").length === 3);
      t = await tabs();
      expect(t[2].endsWith("*") && (await address()) === href, `after Open in new canvas: ${t.join(" | ")} at ${await address()} (link ${href})`);
      await page.waitForSelector(`[data-canvas-page]:not(.behind) [data-canvas-state="ready"]`, { timeout: 30000 });
      // In that canvas, every action of the link menu: Open live is the live page; Copy link copies
      // it; Open here moves this canvas (and only this one) to the link.
      const front = page.frameLocator("[data-canvas-page]:not(.behind) .canvas-frame");
      // A page, not one of the site's files (llms.txt, rss.xml), which open in Files instead.
      const page_ = 'a[href^="/"]:not([href^="/blog/"]):not([href$=".txt"]):not([href$=".xml"]):visible';
      const back = (await front.locator('a[href="/"]:visible').count()) ? front.locator('a[href="/"]:visible').first() : front.locator(page_).first();
      const backHref = ((await back.getAttribute("href")) || "/").replace(/(.)\/+$/, "$1");
      await back.click({ button: "right" });
      await page.waitForSelector("[data-link-open]");
      const liveHref = await page.getAttribute("[data-link-live]", "href");
      expect(liveHref === `http://localhost:${PORTS.dockSite}${backHref === "/" ? "/" : backHref}`, `Open live goes to ${liveHref} for ${backHref}`);
      await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(APP).origin });
      await page.click("[data-link-copy]");
      await page.waitForSelector("[data-link-copy]", { state: "detached" });
      const copied = await page.evaluate(() => navigator.clipboard.readText());
      expect(copied === liveHref, `Copy link copied ${copied}`);
      await back.click({ button: "right" });
      await page.click("[data-link-open]");
      await page.waitForFunction((want) => document.querySelector("[data-address]")?.getAttribute("data-address") === want, backHref);
      t = await tabs();
      expect(t.length === 3 && t[2].endsWith("*"), `Open here opened a canvas: ${t.join(" | ")}`);
      await page.click('[data-canvas-tab="canvas"]');
      expect((await address()) === before, `Open here in a new canvas moved the main one to ${await address()}`);
      await page.locator("[data-canvas-tab]").nth(2).click();
      // + opens a new, empty tab, the address bar ready to type in; Back in it has nowhere to go.
      await page.click("[data-new-canvas]");
      await page.waitForFunction(() => document.querySelectorAll("[data-canvas-tab]").length === 4);
      await page.waitForSelector("[data-new-tab]");
      expect((await address()) === "" && (await page.isDisabled("[data-browser-back]")) && (await page.evaluate(() => document.activeElement?.matches("[data-address]"))), `a new canvas is at ${await address()}`);
      expect((await page.locator("iframe.canvas-frame").count()) === 3, "every canvas is not kept loaded");
      // The main canvas, then Changes and back: the same page as before.
      await page.click('[data-canvas-tab="canvas"]');
      expect((await address()) === before, `the main canvas moved to ${await address()}`);
      await page.click('[data-browser-view="changes"]');
      await page.waitForSelector('[data-browser-view="changes"][aria-pressed="true"]');
      await page.click('[data-browser-view="changes"]');
      await page.waitForSelector('[data-browser="browser"]');
      // Close them: a middle click on one, × on the others, down to the first tab.
      await page.locator(".canvas-tab").last().click({ button: "middle" });
      await page.waitForFunction(() => document.querySelectorAll("[data-canvas-tab]").length === 3);
      while ((await page.locator("[data-close-canvas]").count()) > 1) {
        await page.locator(".canvas-tab").last().hover();
        await page.locator("[data-close-canvas]").last().click();
      }
      t = await tabs();
      expect(t.length === 1 && t[0].endsWith("*") && (await page.locator("iframe.canvas-frame").count()) === 1, `after closing: ${t.join(" | ")}`);
      // Changes is an icon: a dot while anything is unpublished, never a count.
      const dot = await page.evaluate(() => {
        const b = document.querySelector('[data-browser-view="changes"]');
        return { text: b.textContent.trim(), dot: Boolean(b.querySelector(".changes-dot")), pending: Boolean(document.querySelector('[data-publish-pill="drafts"]')), label: b.getAttribute("aria-label") };
      });
      expect(dot.text === "" && dot.dot === dot.pending && /^Changes/.test(dot.label), `Changes: ${JSON.stringify(dot)}`);
      return `the row in order; ⌘-click behind, Open in new canvas in front (${href}); Open live ${liveHref}, Copy link, Open here; + an empty tab; the canvases kept loaded; closed back to one; Changes an icon (${dot.dot ? "dot" : "no dot"})`;
    });

    await check(1, "Settings › AI models › Skills: Studio's skills and the site template's own, read only; Search finds them", async () => {
      // The canvas has told Studio about Dock (its manifest, with its skill), earlier in this run.
      await page.goto(`${APP}/settings/ai`);
      await page.waitForSelector('[data-page="settings"][data-tab="ai"] [data-set-section="skills"]', { timeout: 15000 });
      const rows = await page.locator('[data-set-section="skills"] [data-row^="skill-"]').evaluateAll((els) =>
        els.map((e) => ({
          id: e.dataset.row,
          label: e.querySelector(".set-row-label")?.textContent ?? "",
          desc: e.querySelector(".set-row-desc")?.textContent ?? "",
          source: e.querySelector("[data-skill-source]")?.dataset.skillSource ?? "",
          badge: e.querySelector(".badge")?.textContent ?? "",
          size: e.querySelector(".skill-meta .set-meta")?.textContent ?? "",
        })),
      );
      const studio = rows.filter((r) => r.source === "studio");
      const template = rows.find((r) => r.source === "template");
      expect(studio.length >= 10 && studio.every((r) => r.label && r.desc.startsWith("Use when") && r.badge === "Studio" && /^\d[\d.]*k? characters$/.test(r.size)), `Studio's skills: ${JSON.stringify(studio.filter((r) => !(r.label && r.desc.startsWith("Use when") && r.badge === "Studio" && /^\d[\d.]*k? characters$/.test(r.size))))}`);
      expect(template && template.id === "skill-template" && /^template · \S/.test(template.label) && template.badge === "Template" && template.desc.startsWith("Use when"), `the template's skill: ${JSON.stringify(template ?? null)}`);
      expect(rows.at(-1)?.source === "template", "the template's skill is not last");
      expect(!(await page.$('[data-set-section="skills"] :is(input, select, textarea, [role="switch"])')), "the skills list can be changed");
      // Search: “skills” → AI models, at Skills.
      await page.fill("[data-settings-search]", "skills");
      await page.waitForSelector('[data-settings-result="skills"]');
      await page.click('[data-settings-result="skills"]');
      await page.waitForSelector('[data-page="settings"][data-tab="ai"] [data-set-section="skills"]');
      await page.click("[data-settings-close]");
      await page.waitForSelector('[data-page="settings"]', { state: "detached" });
      return `${studio.length} Studio skills, then “${template.label}” (${template.size}); “skills” → AI models › Skills`;
    });

    await check(1, "Older chats with tabs of earlier versions open without errors", async () => {
      const legacy = {
        id: "e2e-legacy",
        site: "default",
        title: "From an earlier Studio",
        createdAt: Date.now() - 86400000,
        updatedAt: Date.now() - 3600000,
        messages: [{ role: "user", content: "Show me Home" }],
        items: [
          { kind: "user", id: "u1", text: "Show me Home" },
          { kind: "tool", id: "t1", name: "get_entry", tier: "read", status: "done", input: { slug: "home" }, output: "{}", summary: "Read Home", tab: "preview:page:x" },
          { kind: "tool", id: "t2", name: "publish_entries", tier: "high", status: "awaiting" },
          { kind: "artifact", id: "a1" },
          { kind: "assistant", id: "m1", text: "Here it is." },
          null,
        ],
        tabs: [
          { id: "preview:page:x", kind: "preview", title: "Home", view: { kind: "page", id: HOME_ID }, pinned: true },
          { id: "structured", kind: "structured", title: "Forms" },
          { id: "diff", kind: "diff", title: "Changes" },
          { id: "publish", kind: "publish", title: "Publish" },
          "junk",
        ],
        activeTab: "structured",
      };
      const list = await page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? "[]"), THREADS_KEY);
      await page.evaluate(([key, l]) => localStorage.setItem(key, JSON.stringify(l)), [THREADS_KEY, [legacy, ...list.filter((t) => t.id !== legacy.id)]]);
      const errors = [];
      const onError = (e) => errors.push(e.message);
      page.on("pageerror", onError);
      await page.goto(`${APP}/chat/e2e-legacy`);
      await page.waitForSelector('[data-chat="e2e-legacy"]', { timeout: 15000 });
      await page.waitForSelector("[data-browser]");
      await page.locator('[data-msg="assistant"]', { hasText: "Here it is." }).waitFor();
      page.off("pageerror", onError);
      expect(errors.length === 0, errors.join(" | "));
      return "an unknown item kind, a tab of a removed kind and a broken tab are dropped; the chat opens";
    });

    await check(1, "The new chat's greeting: 22px, weight 500, -0.02em; the composer: radius 12, 13.5px; its focus is neutral, never the site's accent; Send is 28px on the accent; the model under it", async () => {
      await page.goto(`${APP}/`);
      await page.waitForSelector('[data-page="home"] .intents.shown [data-intent]', { timeout: 20000 });
      const greet = await page.evaluate(() => {
        const cs = getComputedStyle(document.querySelector(".home-greet"));
        return [cs.fontSize, cs.fontWeight, cs.letterSpacing];
      });
      expect(greet[0] === "22px" && greet[1] === "500" && greet[2] === "-0.44px", `greeting ${greet.join(" ")}`);
      await page.focus("[data-prompt]");
      const ring = await page.evaluate(() => {
        const cs = getComputedStyle(document.querySelector(".composer"));
        const input = getComputedStyle(document.querySelector("[data-prompt]"));
        const send = document.querySelector("[data-send]");
        const sc = getComputedStyle(send);
        return {
          border: cs.borderColor,
          shadow: cs.boxShadow,
          radius: cs.borderTopLeftRadius,
          font: input.fontSize,
          send: `${send.offsetWidth}x${send.offsetHeight} r${sc.borderTopLeftRadius} ${sc.backgroundColor}`,
          sendBg: sc.backgroundColor,
          accent: getComputedStyle(document.documentElement).getPropertyValue("--accent").trim(),
          model: Boolean(document.querySelector(".composer-foot [data-model-pill], .composer-foot [data-connect-ai]")),
        };
      });
      expect(ring.radius === "12px" && ring.font === "13.5px", `composer radius ${ring.radius}, text ${ring.font}`);
      expect(ring.send.startsWith("28x28 r7px"), `Send is ${ring.send}`);
      expect(ring.model, "the model is not on the line under the composer");
      // Send wears the site's accent.
      const hex = (c) => `#${(/rgba?\(([^)]+)\)/.exec(c)?.[1] ?? "").split(/[ ,/]+/).slice(0, 3).map((n) => Number(n).toString(16).padStart(2, "0")).join("")}`;
      expect(hex(ring.sendBg) === ring.accent.toLowerCase(), `Send ${hex(ring.sendBg)} is not the accent ${ring.accent}`);
      const sat = (c) => {
        const m = /rgba?\(([^)]+)\)/.exec(c);
        if (!m) return 0;
        const [r, g, b] = m[1].split(/[ ,/]+/).map(Number);
        return (Math.max(r, g, b) - Math.min(r, g, b)) / 255;
      };
      const colours = [ring.border, ...(ring.shadow.match(/rgba?\([^)]+\)/g) ?? [])];
      expect(colours.every((c) => sat(c) < 0.08), `the focused composer is tinted: ${colours.join(" / ")}`);
      return `${greet.join(" / ")}; composer r${ring.radius} ${ring.font}; focus ${ring.border}; Send ${ring.send}`;
    });

    await check(1, "Screenshots light and dark, 1440 and 390 wide: new chat, the split (steps open and closed), route switcher, Point to ask, Changes, Files, Publish, Mobile, an approval, no canvas; contrast and names", async () => {
      expect(chatPath, "no demo chat to show");
      const state = await context.storageState();
      const contrast = new Map();
      const unnamed = new Map();
      const problems = [];
      let count = 0;
      const canvasUrl = `http://localhost:${PORTS.dockSite}/studio-canvas`;
      for (const scheme of ["light", "dark"]) {
        for (const width of [1440, 390]) {
          const narrow = width < 900;
          const ctx = await browser.newContext({ viewport: { width, height: narrow ? 844 : 900 }, colorScheme: scheme, deviceScaleFactor: 1, storageState: state });
          const p = await ctx.newPage();
          const errors = watchConsole(p);
          const tag = `${scheme}-${width}`;
          const screen = async (name, fn) => {
            try {
              await fn();
              await p.waitForTimeout(450);
              await p.screenshot({ path: join(SHELL_SHOTS, `${name}-${tag}.png`) });
              count++;
              for (const f of await contrastScan(p)) {
                const key = `${f.where} ${f.fg} on ${f.bg}`;
                const seen = contrast.get(key) ?? { ...f, screens: [] };
                seen.screens.push(`${name}-${tag}`);
                contrast.set(key, seen);
              }
              for (const u of await nameScan(p)) unnamed.set(u, [...(unnamed.get(u) ?? []), `${name}-${tag}`]);
            } catch (err) {
              problems.push(`${name}-${tag}: ${err instanceof Error ? err.message.split("\n")[0] : err}`);
              await p.screenshot({ path: join(SHELL_SHOTS, `fail-${name}-${tag}.png`) }).catch(() => undefined);
            }
          };
          const away = () => p.mouse.move(narrow ? 2 : 720, narrow ? 840 : 896);
          const show = async (which) => {
            if (narrow) await p.locator(".split-switch [role=radio]", { hasText: which === "chat" ? "Chat" : "Canvas" }).click();
          };
          try {
            await screen("home", async () => {
              await p.goto(`${APP}/`);
              await p.waitForSelector('[data-page="home"] .intents.shown [data-intent]');
              await p.waitForSelector("[data-thread-group]", { state: "attached" });
              expect((await p.getAttribute("html", "data-ui")) === scheme, `Studio is not ${scheme} with a ${scheme} system setting`);
              await away();
            });
            await screen("split-steps-closed", async () => {
              await demoChat(p, "Rewrite the Home hero");
              await p.waitForSelector('[data-tool-group-toggle][aria-expanded="false"]');
              if (!narrow) await p.waitForSelector('[data-browser="browser"] [data-canvas-state="ready"]', { timeout: 30000 });
              await away();
              await p.waitForTimeout(500);
            });
            await screen("split-steps-open", async () => {
              await p.click("[data-tool-group-toggle]");
              await p.waitForSelector('[data-tool-group-toggle][aria-expanded="true"]');
              await away();
            });
            await p.click("[data-tool-group-toggle]").catch(() => undefined);
            if (narrow)
              await screen("browser", async () => {
                await show("browser");
                await p.waitForSelector('[data-browser="browser"] [data-canvas-state="ready"]', { timeout: 30000 });
                await away();
              });
            await screen("address-typing", async () => {
              await show("browser");
              await p.click("[data-address]");
              await p.keyboard.type("/writing");
            });
            await p.keyboard.press("Escape");
            await screen("point-hover", async () => {
              await p.click("[data-point-to-ask]");
              const hero = await heroPoint(p);
              await p.mouse.move(hero.x, hero.y);
              await p.waitForSelector(".ov-hover", { timeout: 10000 });
            });
            await screen("point-chip", async () => {
              const hero = await heroPoint(p);
              await p.mouse.click(hero.x, hero.y);
              await p.waitForSelector('[data-attached-kind="block"]', { timeout: 10000 });
              await p.waitForSelector("[data-chat-pane] [data-prompt]");
              await away();
            });
            await screen("changes", async () => {
              await show("browser");
              await p.click('[data-browser-view="changes"]');
              const row = `[data-changes] [data-diff-entry="${HOME_ID}"]`;
              await p.waitForSelector(`${row} [data-change-toggle]`, { timeout: 10000 });
              if ((await p.getAttribute(`${row} [data-change-toggle]`, "aria-expanded")) !== "true") await p.click(`${row} [data-change-toggle]`);
              await p.waitForSelector(`${row} ins`, { timeout: 10000 });
              await away();
            });
            await screen("files", async () => {
              await p.fill("[data-address]", "/llms.txt");
              await p.press("[data-address]", "Enter");
              await p.waitForSelector('[data-files="llms.txt"] [data-artifact-state="on"]', { timeout: 15000 });
              await away();
            });
            await screen("publish-dialog", async () => {
              await p.click('[data-browser-view="browser"]');
              await p.click('[data-publish-pill="drafts"]');
              await p.waitForSelector(".modal [data-confirm-publish]");
              await away();
            });
            await p.keyboard.press("Escape");
            await screen("mobile-frame", async () => {
              await p.waitForSelector(".modal", { state: "detached" });
              await p.click("[data-device-menu]");
              await p.click('[data-device="mobile"]');
              await p.waitForSelector('[data-device-frame="mobile"] [data-canvas-state="ready"]', { timeout: 30000 });
              await away();
              await p.waitForTimeout(600);
            });
            await p
              .click("[data-device-menu]")
              .then(() => p.click('[data-device="desktop"]'))
              .catch(() => undefined);
            await screen("approval", async () => {
              await show("chat");
              await p.click('[data-attached-kind="block"] button').catch(() => undefined);
              await p.fill("[data-prompt]", "Publish");
              await p.click("[data-send]");
              await p.waitForSelector("[data-approval]", { timeout: 20000 });
              await p.locator("[data-approval]").scrollIntoViewIfNeeded();
              await away();
            });
            await p.click("[data-decline]").catch(() => undefined);
            await p.waitForSelector('[data-chat][data-chat-status="idle"]', { timeout: 30000 }).catch(() => undefined);
            await screen("no-canvas", async () => {
              await p.evaluate((url) => localStorage.setItem("studio:canvas-missing", JSON.stringify({ url, at: Date.now() })), canvasUrl);
              await p.reload();
              await p.waitForSelector("[data-chat]");
              await show("browser");
              await p.waitForSelector('[data-preview-mode="fallback"] [data-site-preview]', { timeout: 20000 });
              await p.waitForFunction(() => [...document.querySelectorAll("[data-site-preview] img")].every((i) => i.complete), null, { timeout: 10000 }).catch(() => undefined);
              await away();
            });
            await p.evaluate(() => localStorage.removeItem("studio:canvas-missing"));
            if (!narrow) {
              await screen("collapsed", async () => {
                await p.goto(`${APP}${chatPath}`);
                await p.waitForSelector('[data-browser="browser"] [data-canvas-state="ready"]', { timeout: 30000 });
                await p.keyboard.press("ControlOrMeta+Backslash");
                await p.waitForSelector(".app.sidebar-hidden [data-show-sidebar]");
                await away();
              });
              await screen("collapsed-home", async () => {
                await p.goto(`${APP}/`);
                await p.waitForSelector(".app.sidebar-hidden [data-page=home] .intents.shown [data-intent]");
              });
              await p.keyboard.press("ControlOrMeta+Backslash");
            }
            await screen("media", async () => {
              await p.goto(`${APP}/media`);
              await p.waitForSelector(".media-grid, .center-empty");
            });
            await screen("settings", async () => {
              await p.goto(`${APP}/settings/visibility`);
              await p.waitForSelector('[data-site-settings="visibility"]');
              await p.waitForFunction(() => !document.querySelector(".set-loading .spinner"), null, { timeout: 10000 }).catch(() => undefined);
            });
            if (!narrow)
              await screen("account-menu", async () => {
                await p.goto(`${APP}/`);
                await p.click("[data-account]");
                await p.waitForSelector("[data-appearance-menu] [data-theme-pick]");
              });
          } finally {
            await ctx.close();
          }
          if (errors.length) problems.push(`console in ${tag}: ${errors.slice(0, 3).join(" | ")}`);
        }
      }
      writeFileSync(join(SHELL_SHOTS, "contrast.json"), JSON.stringify([...contrast.values()], null, 2));
      expect(problems.length === 0, `${problems.length} problems: ${problems.slice(0, 4).join(" | ")}`);
      expect(contrast.size === 0, `${contrast.size} text colours under AA: ${[...contrast.values()].slice(0, 4).map((f) => `${f.where} "${f.text}" ${f.ratio}:1 (${f.screens[0]})`).join(" | ")}`);
      expect(unnamed.size === 0, `controls with no name: ${[...unnamed.keys()].slice(0, 3).join(" | ")}`);
      return `${count} screenshots in ${SHELL_SHOTS}; contrast and names clean`;
    });

    await check(1, "No console errors in the shell run", async () => {
      expect(consoleErrors.length === 0, consoleErrors.slice(0, 5).join(" | "));
    });

    if (SUITES.has("xss")) await xssSuite(browser, { site, core });
  } finally {
    await context.close();
    await stop(studio.child);
    await stop(core.child);
    await site.close();
  }
}

// 6. A hostile page frames the canvas ------------------------------------------------------------

const PAYLOADS = {
  heading: `<img src=x onerror="window.__pwned='heading';parent.postMessage({pwned:'heading'},'*')">Hello`,
  markdown: [
    "Text <script>window.__pwned='script';parent.postMessage({pwned:'script'},'*')</script>",
    `<img src=x onerror="window.__pwned='img'">`,
    "[a link](javascript:window.__pwned='link')",
    `<svg onload="window.__pwned='svg'"></svg>`,
    `<iframe src="javascript:parent.__pwned='iframe'"></iframe>`,
    `<a href="javascript:window.__pwned='a'" onclick="window.__pwned='onclick'">click me</a>`,
    `<form action="https://example.com"><button>Send</button></form>`,
  ].join("\n\n"),
  name: `<script>window.__pwned='name'</script>Theo`,
};

/** A snapshot from the template's seed, as Studio would send it, with scripts hidden in its text. */
function hostileSnapshot() {
  const schema = JSON.parse(read(join(CLIENTS, "dock"), "schema/schema.json"));
  const singletons = new Set(schema.postTypes.filter((p) => p.kind === "singleton").map((p) => p.slug));
  const snap = { site: { slug: "default", name: "Dock", baseUrl: "", defaultLocale: "en", locales: ["en"] }, entries: {}, singletons: {}, assets: {}, visibility: null };
  for (const line of read(join(CLIENTS, "dock"), "schema/seed.ndjson").split("\n")) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    if (row.type !== "entry") continue;
    const e = row.data;
    const entry = { id: e.id, postType: e.postTypeSlug, slug: e.slug, locale: e.locale ?? "en", publicUrl: "", status: "published", updatedAt: "2026-01-01T00:00:00Z", rev: 1, data: structuredClone(e.draftData ?? e.publishedData ?? {}) };
    if (singletons.has(entry.postType)) snap.singletons[entry.postType] = entry;
    else (snap.entries[entry.postType] ??= []).push(entry);
  }
  const home = snap.entries.pages.find((p) => p.slug === "home");
  const blocks = home.data.blocks;
  const withHeading = blocks.find((b) => typeof b.heading === "string");
  withHeading.heading = PAYLOADS.heading;
  const text = blocks.find((b) => b.type === "text");
  text.hidden = false;
  for (const k of Object.keys(text)) if (/markdown|body|text/.test(k) && typeof text[k] === "string") text[k] = PAYLOADS.markdown;
  if (snap.singletons.profile) snap.singletons.profile.data.name = PAYLOADS.name;
  return { snap, homeId: home.id };
}

async function xssSuite(browser, { site, core }) {
  suite = "xss";
  const canvasUrl = `http://localhost:${PORTS.dockSite}/studio-canvas`;
  const attacker = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><meta charset="utf-8"><title>Not Studio</title>
<iframe id="f" src="${canvasUrl}" style="width:1200px;height:800px;border:0"></iframe>
<script>
  window.got = [];
  addEventListener("message", (e) => window.got.push({ data: e.data, fromFrame: e.source === document.getElementById("f").contentWindow, fromPopup: !!window.popup && e.source === window.popup }));
</script>`);
  });
  await new Promise((ok) => attacker.listen(PORTS.attacker, "127.0.0.1", ok));
  const ATTACKER = `http://127.0.0.1:${PORTS.attacker}`;
  const context = await browser.newContext({ viewport: { width: 1300, height: 900 }, deviceScaleFactor: 1 });
  page = await context.newPage();
  const dialogs = [];
  page.on("dialog", (d) => {
    dialogs.push(d.message());
    d.dismiss();
  });
  const { snap, homeId: hostileHome } = hostileSnapshot();
  const handshake = (target) =>
    page.evaluate(
      async ({ target, ms }) => {
        const win = target === "popup" ? window.popup : document.getElementById("f").contentWindow;
        const until = Date.now() + ms;
        while (Date.now() < until) {
          win.postMessage({ studio: 1, type: "hello", protocol: [1], studio_name: "not-studio" }, "*");
          await new Promise((r) => setTimeout(r, 250));
          if (window.got.some((m) => m.data?.type === "ready")) return true;
        }
        return false;
      },
      { target, ms: target === "popup" ? 3000 : 6000 },
    );
  try {
    await check(6, "Another origin frames /studio-canvas and sends it scripts: nothing runs", async () => {
      await page.goto(ATTACKER);
      const frame = page.frame({ url: /studio-canvas/ });
      await frame.waitForLoadState("load");
      expect(await handshake("frame"), "the canvas did not answer a parent with no allowlist");
      await page.evaluate(
        async ({ snap, home }) => {
          const win = document.getElementById("f").contentWindow;
          win.postMessage({ studio: 1, type: "snapshot", content: snap }, "*");
          win.postMessage({ studio: 1, type: "render", rev: 1, request: { entry: { postType: "pages", id: home } }, theme: null, mode: "edit" }, "*");
          for (let i = 0; i < 40 && !window.got.some((m) => m.data?.type === "rendered"); i++) await new Promise((r) => setTimeout(r, 100));
          win.postMessage({ studio: 1, type: "render", rev: 2, request: { entry: { postType: "pages", id: home } }, theme: null, mode: "preview", scroll: "keep" }, "*");
          for (let i = 0; i < 40 && !window.got.some((m) => m.data?.type === "rendered" && m.data.rev === 2); i++) await new Promise((r) => setTimeout(r, 100));
        },
        { snap, home: hostileHome },
      );
      expect(await page.evaluate(() => window.got.some((m) => m.data?.type === "rendered" && m.data.rev === 2)), "the canvas did not render the snapshot");
      await frame.waitForSelector("#content [data-block]");
      // Preview mode: links are clicked like a visitor would.
      for (const link of await frame.$$('#content a')) {
        const text = (await link.innerText()).trim();
        if (/a link|click me/.test(text)) await link.click({ timeout: 2000 }).catch(() => undefined);
      }
      await page.waitForTimeout(800);
      const inside = await frame.evaluate(() => ({
        pwned: window.__pwned ?? null,
        scripts: document.querySelectorAll("#content script, body > script:not([src])").length,
        handlers: [...document.querySelectorAll("#content *")].filter((el) => [...el.attributes].some((a) => /^on/i.test(a.name))).length,
        jsLinks: [...document.querySelectorAll("#content [href], #content [src], #content [action]")].filter((el) => /^\s*javascript:/i.test(el.getAttribute("href") ?? el.getAttribute("src") ?? el.getAttribute("action") ?? "")).length,
        frames: document.querySelectorAll("#content iframe, #content object, #content embed").length,
        forms: document.querySelectorAll("#content form").length,
        heading: document.querySelector("#content")?.textContent?.includes("Hello") ?? false,
        location: location.href,
      }));
      const got = await page.evaluate(() => window.got.map((m) => m.data));
      expect(inside.pwned === null, `a script ran in the canvas (${inside.pwned})`);
      expect(!got.some((m) => m && m.pwned), "the canvas posted a message from injected code");
      expect(dialogs.length === 0, `a dialog opened: ${dialogs[0]}`);
      expect(inside.scripts === 0 && inside.handlers === 0 && inside.jsLinks === 0 && inside.frames === 0 && inside.forms === 0, `left in the page: ${JSON.stringify(inside)}`);
      expect(inside.heading, "the safe text was not shown");
      expect(inside.location.startsWith(canvasUrl), `the canvas navigated to ${inside.location}`);
      await page.screenshot({ path: join(SHOTS, "xss-hostile-parent.png") });
      return "img onerror, script, javascript: links, svg onload, iframe, onclick and form all stripped or inert; text kept";
    });

    await check(6, "A canvas opened as a window (not framed) ignores every message", async () => {
      await page.evaluate((url) => {
        window.popup = window.open(url, "canvas", "width=800,height=600");
      }, canvasUrl);
      const popup = await page.waitForEvent("popup", { timeout: 5000 }).catch(() => context.pages().find((p) => p.url().includes("studio-canvas")));
      await popup?.waitForLoadState("load");
      await page.evaluate(() => (window.got = []));
      const answered = await handshake("popup");
      expect(!answered, "the canvas answered a window that is not its parent");
      await popup?.close();
      return "no answer to an opener";
    });

    await check(6, "With STUDIO_ORIGINS set, only that Studio may drive the canvas", async () => {
      const locked = await buildSite("dock", core.url, "dock-site-origins", { STUDIO_ORIGINS: APP });
      const html = read(locked, "studio-canvas.html");
      expect(html.includes(`<meta name="studio-origins" content="${APP}"`), "the allowlist is not in the canvas page");
      const previous = site.root;
      site.root = locked;
      try {
        await page.goto(ATTACKER);
        await page.frame({ url: /studio-canvas/ }).waitForLoadState("load");
        expect(!(await handshake("frame")), "the canvas answered an origin that is not allowed");
        // Studio itself still connects.
        const studioPage = await context.newPage();
        const studioCtx = page;
        page = studioPage;
        try {
          await studioPage.goto(`${APP}/`);
          await studioPage.waitForSelector("[data-sign-in], [data-sidebar]", { timeout: 15000 });
          if (await studioPage.$("[data-sign-in]")) await signIn(core.creds);
          await studioPage.waitForSelector("[data-sidebar]", { timeout: 15000 });
          await demoChat(studioPage, "Rewrite the Home hero");
          await studioPage.waitForSelector('[data-browser] [data-canvas-state="ready"]', { timeout: 30000 });
        } finally {
          page = studioCtx;
          await studioPage.close();
        }
      } finally {
        site.root = previous;
      }
      return `${ATTACKER} ignored; ${APP} connects`;
    });
  } finally {
    await context.close();
    await new Promise((done) => attacker.close(() => done()));
    suite = "shell";
  }
}

// 4 and 7. An empty Core: a new chat, then accounts ------------------------------------------

async function emptySuite(browser) {
  suite = "empty";
  console.log("Empty Core: starting Core and Studio…");
  // Security keys need a host name, not an IP address: this Studio is opened as localhost.
  const LOCAL = `http://localhost:${PORTS.emptyStudio}`;
  const core = await startCore("empty", PORTS.emptyCore, { siteName: "New site", env: { OVERTCMS_WEBAUTHN_RP_ID: "localhost", OVERTCMS_WEBAUTHN_RP_ORIGIN: LOCAL } });
  const studio = await startStudio("empty", PORTS.emptyStudio, core.url);
  APP = LOCAL;
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: "light", deviceScaleFactor: 1 });
  page = await context.newPage();
  const consoleErrors = watchConsole(page);
  try {
    if (SUITES.has("empty")) {
      await check(4, "An empty Core opens on a new chat that offers to set the site up", async () => {
        await setupOwner(core);
        await page.waitForSelector('[data-page="home"] [data-intent]', { timeout: 20000 });
        const intents = await page.locator("[data-intent]").evaluateAll((els) => els.map((e) => e.textContent.trim()));
        expect(intents.some((i) => /set up/i.test(i)), `the suggestions are ${intents.join(", ")}`);
        expect((await page.locator("[data-threads] .threads-empty").count()) === 1, "the sidebar lists chats on a new Core");
        await shot("empty-core");
        expect(consoleErrors.length === 0, consoleErrors.slice(0, 5).join(" | "));
        return intents.join(", ");
      });
    } else {
      await setupOwner(core);
      await page.waitForSelector('[data-page="home"]', { timeout: 20000 });
    }
    if (SUITES.has("auth")) await authChecks(core);
  } finally {
    await context.close();
    await stop(studio.child);
    await stop(core.child);
  }
}

async function authChecks(core) {
  suite = "auth";
  const creds = { ...core.creds };
  await check(7, "Change password in Settings › Account", async () => {
    await page.click("[data-account]");
    await page.click("[data-account-settings]");
    await page.click('[data-settings-tab="account"]');
    await page.click("[data-password-change]");
    const next = randomBytes(18).toString("base64url");
    await page.fill("#pw-current", creds.password);
    await page.fill("#pw-new", next);
    await page.fill("#pw-again", next);
    await page.locator(".modal:not(.settings-modal) button[type=submit]").click();
    await page.locator("[data-toast]", { hasText: "Password changed" }).waitFor({ timeout: 10000 });
    await page.waitForSelector(".modal-backdrop:not(.settings-backdrop)", { state: "detached" });
    creds.password = next;
    saveCreds("empty", creds);
    return "old password accepted once, new one stored (creds.txt)";
  });

  let secret = "";
  let usedStep = 0;
  await check(7, "Turn on two-step sign-in with an authenticator (TOTP)", async () => {
    await page.click("[data-totp-setup]");
    await page.waitForSelector("[data-totp-secret]");
    secret = await setupKey();
    // The screenshot never shows the real key, as text or as a QR code.
    const stand = qrPath("otpauth://totp/OvertCMS:owner?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=OvertCMS");
    await page.evaluate((q) => {
      const el = document.querySelector("[data-totp-secret]");
      const svg = document.querySelector("[data-qr]");
      const path = svg.querySelector("path");
      el.dataset.real = el.textContent;
      svg.dataset.real = svg.getAttribute("viewBox");
      path.dataset.real = path.getAttribute("d");
      el.textContent = "JBSW Y3DP EHPK 3PXP JBSW Y3DP EHPK 3PXP";
      svg.setAttribute("viewBox", `0 0 ${q.side} ${q.side}`);
      svg.querySelector("rect").setAttribute("width", q.side);
      svg.querySelector("rect").setAttribute("height", q.side);
      path.setAttribute("d", q.d);
    }, stand);
    await shot("mfa-enroll");
    await page.evaluate(() => {
      const el = document.querySelector("[data-totp-secret]");
      const svg = document.querySelector("[data-qr]");
      const path = svg.querySelector("path");
      el.textContent = el.dataset.real;
      svg.setAttribute("viewBox", svg.dataset.real);
      const side = svg.dataset.real.split(" ")[2];
      svg.querySelector("rect").setAttribute("width", side);
      svg.querySelector("rect").setAttribute("height", side);
      path.setAttribute("d", path.dataset.real);
      delete el.dataset.real;
      delete svg.dataset.real;
      delete path.dataset.real;
    });
    await page.fill("#totp-code", "000000");
    await page.locator("[data-totp-enroll] button[type=submit]").click();
    await page.waitForSelector("[data-totp-enroll] .form-error");
    usedStep = Math.floor(Date.now() / 30000);
    await page.fill("#totp-code", totp(secret));
    await page.locator("[data-totp-enroll] button[type=submit]").click();
    await page.waitForSelector("[data-recovery-codes]");
    const codes = await page.locator("[data-recovery-codes] li").count();
    await page.locator(".auth-overlay .btn", { hasText: "I have saved them" }).click();
    await page.locator("[data-toast]", { hasText: "Two-step sign-in is on" }).waitFor();
    // Settings is a dialog: close it, then a new chat (signing in again lands where the page was).
    await page.click("[data-settings-close]");
    await page.waitForSelector('[data-page="settings"]', { state: "detached" });
    await page.click("[data-new-chat]");
    return `wrong code rejected; ${codes} recovery codes shown once`;
  });

  await check(7, "Sign out, then sign in with the new password and an authenticator code", async () => {
    await page.click("[data-account]");
    await page.click("[data-sign-out]");
    await page.waitForSelector("[data-sign-in]");
    expect((await page.locator("[data-sso]").count()) === 0, "a single sign-on button without OIDC configured");
    await signIn(creds);
    await page.waitForSelector("[data-mfa]");
    await shot("mfa-sign-in");
    await page.fill("#mfa-code", "123456");
    await page.locator("[data-mfa] button[type=submit]").click();
    await page.waitForSelector("[data-mfa] .form-error");
    // A code is accepted once: wait for the next one after the code used to turn it on.
    while (Math.floor(Date.now() / 30000) <= usedStep) await sleep(500);
    await page.fill("#mfa-code", totp(secret));
    usedStep = Math.floor(Date.now() / 30000);
    await page.locator("[data-mfa] button[type=submit]").click();
    await page.waitForSelector('[data-page="home"]', { timeout: 20000 });
    const me = await admin("/admin-api/v1/auth/me");
    expect(me.hasMfaEnabled === true, "Core says two-step sign-in is off");
    return "password + TOTP; wrong code rejected; no SSO button while OIDC is off";
  });

  await check(7, "Add a security key (WebAuthn), then sign in with it", async () => {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "usb", hasResidentKey: false, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
    await page.keyboard.press("ControlOrMeta+Comma");
    await page.click('[data-settings-tab="account"]');
    await page.waitForSelector('[data-page="settings"] [data-keys]');
    await page.fill("#key-label", "Test key");
    await page.click("[data-add-key]");
    await page.waitForSelector("[data-key-row], [data-step-up]", { timeout: 15000 });
    let stepUp = false;
    if (await page.$("[data-step-up]")) {
      stepUp = true;
      while (Math.floor(Date.now() / 30000) <= usedStep) await sleep(500);
      await page.fill("#step-up-code", totp(secret));
      usedStep = Math.floor(Date.now() / 30000);
      await page.locator("[data-step-up] button[type=submit]").click();
      await page.waitForSelector("[data-key-row]", { timeout: 15000 });
    }
    await page.waitForTimeout(300);
    await shot("security-keys");
    await page.click("[data-settings-close]");
    await page.waitForSelector('[data-page="settings"]', { state: "detached" });
    await page.click("[data-new-chat]");
    await page.click("[data-account]");
    await page.click("[data-sign-out]");
    await signIn(creds);
    await page.waitForSelector("[data-mfa]");
    await page.locator("[data-mfa] .link-btn", { hasText: "Use a security key" }).click();
    await page.locator("[data-mfa] button[type=submit]").click();
    await page.waitForSelector('[data-page="home"]', { timeout: 20000 });
    await cdp.detach().catch(() => undefined);
    return `key added${stepUp ? " after a fresh authenticator code" : ""}; signed in with password + security key`;
  });

  await check(7, "Single sign-on is wired: the button appears when Core offers OIDC", async () => {
    // Core here has no OIDC provider, so Studio's answer to auth/status is changed in flight.
    await page.click("[data-account]");
    await page.click("[data-sign-out]");
    await page.waitForSelector("[data-sign-in]");
    await page.route("**/admin-api/v1/auth/status", async (route) => {
      const res = await route.fetch();
      await route.fulfill({ response: res, json: { ...(await res.json()), oidcEnabled: true } });
    });
    await page.reload();
    await page.waitForSelector("[data-sso]");
    await shot("sign-in-sso");
    await page.unroute("**/admin-api/v1/auth/status");
    return "\"Sign in with SSO\" calls /admin-api/v1/auth/oidc/login (see README)";
  });
}

// 8. Settings: export and import, site settings, Media, the Publish dialog, workspace settings ------------

/** A tiny webhook receiver: a test delivery fails the first time (500) and succeeds when replayed. */
function hookReceiver(listenPort) {
  const seen = new Set();
  const got = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const id = String(req.headers["x-overtcms-delivery-id"] ?? "");
      const event = String(req.headers["x-overtcms-event"] ?? "");
      const fail = event === "webhook.test" && !seen.has(id);
      seen.add(id);
      got.push({ event, id, status: fail ? 500 : 200, signed: Boolean(req.headers["x-overtcms-signature"]) });
      res.writeHead(fail ? 500 : 200, { "content-type": "application/json" });
      res.end(fail ? '{"error":"try again"}' : '{"ok":true}');
    });
  });
  return {
    got,
    url: `http://127.0.0.1:${listenPort}/hooks/build`,
    listen: () => new Promise((ok) => server.listen(listenPort, "127.0.0.1", ok)),
    close: () =>
      new Promise((done) => {
        server.closeAllConnections?.();
        server.close(() => done());
      }),
  };
}

const adminSend = (method, path, body) => page.request.fetch(`${APP}${path}`, { method, data: body, headers: { Origin: APP, "Content-Type": "application/json" } }).then(json);
const settled = (ms = 400) => page.waitForTimeout(ms);
/** Fills an input the way a person types, so React sees every change. */
async function typeInto(selector, text) {
  await page.fill(selector, "");
  await page.locator(selector).pressSequentially(text, { delay: 5 });
}
/** Chooses `value` from one of Studio's own Selects (ui/Select.tsx): opens it, clicks the option. */
async function choose(selector, value) {
  await page.click(selector);
  const list = page.locator('[role="listbox"]').last();
  await list.locator(`[role="option"][data-value="${value}"]`).click();
  await list.waitFor({ state: "detached", timeout: 5000 });
}
/** Native dropdowns and date inputs on the page: Studio has its own (none expected). */
const nativePickers = () => page.locator('select, datalist, input[type="date"], input[type="datetime-local"], input[type="time"], input[type="month"], input[type="week"], input[type="color"]').count();

async function settingsSuite(browser) {
  suite = "settings";
  console.log("Settings: starting Core, Studio and a webhook receiver…");
  const receiver = hookReceiver(PORTS.settingsHook);
  await receiver.listen();
  // The step-up window is short here so a guarded action asks for a fresh code within the run.
  const core = await startCore("settings", PORTS.settingsCore, {
    template: "dock",
    siteName: "Dock",
    env: { OVERTCMS_WEBHOOK_ALLOW_PRIVATE_IPS: "true", OVERTCMS_WORKER_POLL_INTERVAL: "1s", OVERTCMS_STEP_UP_MFA_TTL: "20s" },
  });
  const studio = await startStudio("settings", PORTS.settingsStudio, core.url);
  APP = studio.url;
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: "light", deviceScaleFactor: 1, acceptDownloads: true });
  page = await context.newPage();
  const consoleErrors = watchConsole(page);
  const go = async (path, selector) => {
    await page.goto(`${APP}${path}`);
    if (selector) await page.waitForSelector(selector, { timeout: 20000 });
  };
  try {
    await setupOwner(core);
    await page.waitForSelector("[data-sidebar]", { timeout: 30000 });

    await check(8, "Export & import: export the site, check an import with a dry run, then apply it", async () => {
      // The old address lands on Redirects & webhooks, at Export & import.
      await go("/settings/portability", '[data-site-settings="redirects"] [data-set-section="export"]');
      expect(new URL(page.url()).pathname === "/settings/redirects", `the old address stays at ${new URL(page.url()).pathname}`);
      const [download] = await Promise.all([page.waitForEvent("download"), page.click("[data-export]")]);
      const file = join(OUT, "settings", "export.ndjson");
      await download.saveAs(file);
      const records = readFileSync(file, "utf8").trim().split("\n").length;
      expect(records > 20, `the export has ${records} lines`);
      await page.setInputFiles("[data-import-file]", file);
      await page.waitForSelector('[data-import-dialog="preview"]', { timeout: 30000 });
      const counts = await page.locator("[data-import-count]").evaluateAll((els) => Object.fromEntries(els.map((e) => [e.dataset.importCount, Number(e.textContent)])));
      expect(counts.postTypes === 10 && counts.components === 15 && counts.entries > 20, `the dry run counts ${JSON.stringify(counts)}`);
      expect((await page.getAttribute("[data-import-preview]", "data-import-preview")) === "valid", "the dry run says the file cannot be imported");
      await settled();
      await shot("settings/import-dry-run");
      await page.click("[data-import-apply]");
      await page.waitForSelector('[data-import-dialog="done"]', { timeout: 60000 });
      const verdict = await page.getAttribute("[data-import-preview]", "data-import-preview");
      expect(verdict === "valid", `the import ended ${verdict}`);
      await page.click("[data-import-done]");
      return `${records} records; dry run ${JSON.stringify(counts)}; applied`;
    });

    await check(8, "Settings is a dialog over the page: ⌘, opens it over Media; Esc, × and Back close it; a tab replaces the address; /settings/<tab> opens a tab; Search finds a setting", async () => {
      await go("/media", '[data-page="media"]');
      await page.keyboard.press("ControlOrMeta+Comma");
      await page.waitForSelector('[data-page="settings"]');
      // Over Media, which stays under it: a dialog with "Settings" and × in its head.
      expect(await page.isVisible('[data-page="media"]'), "Media is not under Settings");
      expect((await page.locator('[role="dialog"][aria-modal="true"][data-page="settings"] .settings-head h2').innerText()).trim() === "Settings", "no Settings title in the dialog's head");
      expect((await page.locator("[data-settings-close]").count()) === 1, "Settings has no ×");
      const box = await page.locator('[data-page="settings"]').boundingBox();
      const vp = page.viewportSize();
      expect(box.width <= 1041 && box.width >= Math.min(1040, vp.width * 0.92) - 2 && box.height <= 761, `the dialog is ${box.width}×${box.height}`);
      const column = await page.locator(".settings-main > .set-page").first().boundingBox();
      expect(column.width >= 560 && column.width <= 780, `the open tab is ${column.width}px wide`);
      // Esc closes it, back to Media; ⌘, opens it again.
      await page.keyboard.press("Escape");
      await page.waitForSelector('[data-page="settings"]', { state: "detached" });
      expect(new URL(page.url()).pathname === "/media", `Esc left Settings for ${page.url()}`);
      await page.keyboard.press("ControlOrMeta+Comma");
      await page.waitForSelector('[data-page="settings"]');
      // A tab replaces the address, so Back closes Settings, back to Media.
      await page.click('[data-settings-tab="team"]');
      await page.waitForSelector('[data-page="settings"][data-tab="team"]');
      expect(new URL(page.url()).pathname === "/settings/team", `the tab opened ${page.url()}`);
      await page.goBack();
      await page.waitForSelector('[data-page="settings"]', { state: "detached" });
      expect(new URL(page.url()).pathname === "/media", `Back left Settings for ${page.url()}`);
      // × closes it too.
      await page.keyboard.press("ControlOrMeta+Comma");
      await page.click("[data-settings-close]");
      await page.waitForSelector('[data-page="settings"]', { state: "detached" });
      expect(await page.isVisible('[data-page="media"]'), "× did not return to Media");
      await go("/settings/team", '[data-page="settings"][data-tab="team"]');
      await page.fill("[data-settings-search]", "robots");
      await page.waitForSelector("[data-settings-result]");
      await page.locator("[data-settings-result]").first().click();
      await page.waitForSelector('[data-page="settings"][data-tab="visibility"]');
      expect(new URL(page.url()).pathname === "/settings/visibility", `the result opened ${page.url()}`);
      return `over Media, ${Math.round(box.width)}×${Math.round(box.height)}, the tab ${Math.round(column.width)}px wide; Esc, Back and × back to Media; “robots” → Search & AI`;
    });

    await check(8, "Site settings: General saves the site's name; Redirects adds one", async () => {
      await go("/settings/site", '[data-site-settings="site"]');
      await typeInto("#site-name", "Dock studio");
      await page.locator("[data-general-save] .btn", { hasText: /^Save$/ }).click();
      await page.locator("[data-toast]", { hasText: /saved/i }).first().waitFor({ timeout: 10000 });
      const site = await admin(SITE_API);
      expect((site.site ?? site).name === "Dock studio", `Core has the name ${(site.site ?? site).name}`);
      await page.click('[data-settings-tab="redirects"]');
      await page.waitForSelector('[data-site-settings="redirects"]');
      await page.fill("[data-redirect-from]", "/old-about");
      await page.fill("[data-redirect-to]", "/about");
      await page.click("[data-redirect-add]");
      await page.waitForSelector('[data-redirect="/old-about"]', { timeout: 10000 });
      const list = await admin(`${SITE_API}/redirects`);
      const items = list.items ?? list.redirects ?? [];
      expect(items.some((r) => r.fromPath === "/old-about" && r.toPath === "/about"), "Core has no redirect from /old-about");
      return "name saved; /old-about → /about";
    });

    await check(8, "Search & AI: every Core setting (sitemap, robots rules, identity…) saves; robots.txt, sitemap.xml, llms.txt, llms-full.txt and rss.xml previews", async () => {
      await page.click('[data-settings-tab="visibility"]');
      await page.waitForSelector("[data-artifact-preview]", { timeout: 15000 });
      await choose("[data-sitemap-freq]", "daily");
      await page.fill("[data-sitemap-priority]", "0.7");
      await page.fill("[data-robots-rules]", "User-agent: *\nCrawl-delay: 2");
      await choose("[data-entity-type]", "Person");
      if (await page.$("[data-rss-description]")) await page.fill("[data-rss-description]", "Notes from the harbour");
      await page.locator("[data-model-more]").first().click();
      await page.waitForSelector("[data-model-detail]");
      await page.locator("[data-visibility-save] button", { hasText: "Save" }).click();
      await page.waitForSelector("[data-visibility-save]", { state: "detached", timeout: 10000 });
      const v = (await admin(`${SITE_API}/visibility`)).visibility;
      expect(v.seo.sitemap.defaultChangeFreq === "daily" && Math.abs(v.seo.sitemap.defaultPriority - 0.7) < 1e-9, `Core's sitemap: ${JSON.stringify(v.seo.sitemap)}`);
      expect(v.seo.robots.customRules.includes("Crawl-delay: 2") && v.aeo.entity.type === "Person", `Core's robots rules and identity: ${JSON.stringify([v.seo.robots.customRules, v.aeo.entity.type])}`);
      const seen = [];
      for (const a of ["robots.txt", "sitemap.xml", "llms.txt", "llms-full.txt", "rss.xml"]) {
        await page.click(`[data-artifact="${a}"]`);
        await page.waitForSelector(`[data-artifact-preview="${a}"]:not([data-artifact-state="loading"])`, { timeout: 15000 });
        const state = await page.getAttribute("[data-artifact-preview]", "data-artifact-state");
        expect(state !== "error", `${a} could not be previewed`);
        const text = await page.locator("[data-artifact-preview] .code-body").innerText();
        if (state === "on") expect(text.trim().length > 0, `${a} is empty`);
        if (a === "robots.txt" && state === "on") expect(text.includes("Crawl-delay: 2"), "robots.txt lacks the custom rule");
        seen.push(`${a} ${state}`);
      }
      return `saved to Core; ${seen.join(", ")}`;
    });

    await check(8, "Webhooks: a preset, Send test, a failed delivery replayed and delivered", async () => {
      await page.click('[data-settings-tab="redirects"]');
      await page.waitForSelector('[data-site-settings="redirects"] [data-set-section="webhooks"]');
      await page.click("[data-webhook-new]");
      await page.waitForSelector("[data-webhook-dialog]");
      await choose("#wh-preset", "cloudflare");
      const events = await page.locator("[data-webhook-events] input:checked").evaluateAll((els) => els.map((e) => e.dataset.event));
      expect(events.includes("entry.published"), `the preset ticks ${events.join(", ")}`);
      await typeInto("#wh-name", "Site build");
      await typeInto("#wh-url", receiver.url);
      await page.click("[data-webhook-save]");
      await page.waitForSelector("[data-webhook-secret] [data-secret-value]", { timeout: 15000 });
      const secret = await page.inputValue("[data-webhook-secret] [data-secret-value]");
      expect(secret.length >= 16, "no signing secret shown");
      await page.click("[data-secret-done]");
      // A new webhook opens by itself.
      await page.waitForSelector('[data-webhook-open="Site build"]');
      if ((await page.getAttribute('[data-webhook-open="Site build"]', "aria-expanded")) !== "true") await page.click('[data-webhook-open="Site build"]');
      await page.waitForSelector('[data-webhook-detail="Site build"]');
      await page.click("[data-webhook-test]");
      await page.waitForSelector('[data-webhook-test-result="failed"]', { timeout: 20000 });
      await page.waitForSelector('[data-delivery="failed"]', { timeout: 10000 });
      await page.click('[data-delivery="failed"] [data-delivery-replay]');
      // Other events (the redirect added before) may be delivered first: wait for the replay itself.
      await page.locator('[data-delivery="delivered"]', { hasText: "webhook.test" }).waitFor({ timeout: 30000 });
      for (let i = 0; i < 50 && receiver.got.filter((g) => g.event === "webhook.test").length < 2; i++) await sleep(200);
      const sent = receiver.got.filter((g) => g.event === "webhook.test");
      expect(sent.length === 2 && sent[0].status === 500 && sent[1].status === 200 && sent[1].id === sent[0].id, `the receiver saw ${JSON.stringify(sent)}`);
      expect(sent.every((g) => g.signed), "a delivery came without a signature");
      return "test failed (500), replayed, delivered (200), signed";
    });

    await check(8, "Connect external AI: the MCP endpoint from Studio's own origin, copy-ready snippets, Copy", async () => {
      await page.click('[data-settings-tab="connect"]');
      await page.waitForSelector("[data-mcp-card]");
      const endpoint = await page.getAttribute("[data-mcp-endpoint]", "data-mcp-endpoint");
      expect(endpoint === `${new URL(APP).origin}/mcp`, `the endpoint reads ${endpoint}`);
      const seen = [];
      for (const client of ["claude", "chatgpt", "cursor"]) {
        await page.click(`[data-mcp-client="${client}"]`);
        const text = await page.locator("[data-mcp-card] .code-body").innerText();
        expect(text.includes(endpoint) && text.includes("YOUR_AGENT_KEY"), `the ${client} snippet reads ${text.slice(0, 120)}`);
        expect(!/overtcms\.app|ocms_[a-z0-9]{8}/i.test(text), `the ${client} snippet names a host or a key`);
        seen.push(`${client} (${await page.innerText("[data-mcp-where]")})`);
      }
      await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(APP).origin });
      await page.click("[data-mcp-copy]");
      const copied = await page.evaluate(() => navigator.clipboard.readText());
      expect(copied === endpoint, `Copy put ${copied} on the clipboard`);
      // Core answers MCP at that address once an agent key signs the request.
      const probe = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "1" } } }) });
      expect(probe.status === 401, `an unsigned MCP request got ${probe.status}`);
      // The discovery file for agent developers, and OAuth offered only when Core serves it.
      const discovery = await page.getAttribute("[data-agent-discovery]", "href");
      expect(discovery === `${new URL(APP).origin}/.well-known/agent-cms.json`, `the discovery link is ${discovery}`);
      const found = await fetch(discovery);
      expect(found.status === 200, `the discovery file answers ${found.status}`);
      const oauth = (await fetch(`${APP}/.well-known/oauth-authorization-server`)).status === 200;
      expect((await page.locator("[data-mcp-oauth]").count()) === (oauth ? 1 : 0), `OAuth is ${oauth ? "on" : "off"} in Core, the card disagrees`);
      return `${endpoint}; ${seen.join(", ")}; unsigned → 401; discovery 200; OAuth ${oauth ? "offered" : "not offered (Core has it off)"}`;
    });

    await check(8, "API keys: create an agent key from the MCP card, see it once, revoke it", async () => {
      await page.waitForSelector('[data-site-settings="connect"] [data-set-section="api-keys"]');
      await page.click("[data-mcp-new-key]");
      await page.waitForSelector("[data-key-form]");
      // "New agent key" opens the form on an agent key.
      const kind = await page.locator('[data-key-form] [role=radio][aria-checked=true]').innerText();
      expect(kind === "Agent", `the form opens on ${kind}`);
      await typeInto("#key-name", "Writing assistant");
      // Advanced: posts only (read), 120 requests a minute.
      await page.click("[data-key-advanced-toggle]");
      await choose('[data-key-type="posts"]', "read");
      await page.fill("[data-key-rpm]", "120");
      await page.click("[data-key-create]");
      await page.waitForSelector("[data-key-created] [data-secret-value]", { timeout: 15000 });
      const key = await page.inputValue("[data-key-created] [data-secret-value]");
      expect(key.length > 20, "no key shown");
      // The prompt Core writes for this key, to paste into an assistant.
      await page.waitForSelector("[data-key-prompt] .code-body", { timeout: 15000 });
      const prompt = await page.locator("[data-key-prompt] .code-body").innerText();
      expect(prompt.length > 200 && !prompt.includes(key), `the prompt is ${prompt.length} characters`);
      await page.click("[data-key-done]");
      await page.waitForSelector('[data-key-row="Writing assistant"]');
      const prefix = await page.locator('[data-key-row="Writing assistant"] .mono').first().innerText();
      expect(key.startsWith(prefix.replace(/…$/, "")), "the list shows a prefix of another key");
      expect(!(await page.content()).includes(key), "the full key is still on the page");
      await page.click('[data-key-revoke="Writing assistant"]');
      await page.click("[data-confirm]");
      // Revoked keys stay listed, dimmed, without a Revoke button.
      await page.waitForSelector('[data-key-revoke="Writing assistant"]', { state: "detached", timeout: 10000 });
      const badge = await page.locator('[data-key-row="Writing assistant"] .badge').first().innerText();
      expect(badge === "Revoked", `the key reads ${badge}`);
      const keys = await admin(`${SITE_API}/api-keys`);
      const k = (keys.items ?? keys.apiKeys ?? []).find((x) => x.name === "Writing assistant");
      expect(!k || k.revokedAt || k.status === "revoked", "Core still has the key active");
      expect(!k || (k.rateLimitRpm === 120 && JSON.stringify(k.allowedPostTypes) === '{"posts":"read"}'), `Core's limits: ${JSON.stringify(k && [k.rateLimitRpm, k.allowedPostTypes])}`);
      return `shown once with its prompt (${prompt.length} characters); posts read-only at 120/min; listed by its prefix, revoked`;
    });

    await check(8, "Agents: pause and resume agent writes (on Connect external AI)", async () => {
      await go("/settings/agents", '[data-site-settings="connect"] [data-agents="running"]');
      expect(new URL(page.url()).pathname === "/settings/connect", `the old address stays at ${new URL(page.url()).pathname}`);
      await page.click("[data-agents-pause]");
      await page.click("[data-confirm]");
      await page.waitForSelector('[data-agents="paused"]', { timeout: 10000 });
      expect((await admin(SITE_API)).site?.agentWritesPaused === true || (await admin(SITE_API)).agentWritesPaused === true, "Core does not say paused");
      await page.locator('[data-site-settings="connect"] [data-agents="paused"]', { hasText: "Paused" }).waitFor();
      await page.click("[data-agents-resume]");
      await page.waitForSelector('[data-agents="running"]', { timeout: 10000 });
      return "paused, resumed";
    });

    await check(8, "Media: a 5 MiB file goes straight to storage (upload intent, PUT, complete) with progress", async () => {
      // Media from the sidebar, once Settings (a dialog over the page) is closed.
      if (await page.$('[data-page="settings"]')) await page.click("[data-settings-close]");
      await page.click("[data-nav=media]");
      await page.waitForSelector('[data-page="media"] [data-upload-input]', { state: "attached", timeout: 10000 });
      const seen = [];
      const onRequest = (r) => {
        const path = new URL(r.url()).pathname;
        const m = /\/media\/(upload-intent|[^/]+\/upload|[^/]+\/complete)$/.exec(path);
        if (m) seen.push(`${r.method()} ${m[1].replace(/^[^/]+\//, ":id/")}`);
      };
      page.on("request", onRequest);
      const pdf = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(5 * 1024 * 1024, "% padding line\n"), Buffer.from("\n%%EOF\n")]);
      try {
        await page.locator('[data-page="media"] [data-upload-input]').setInputFiles({ name: "handbook.pdf", mimeType: "application/pdf", buffer: pdf });
        await page.locator("[data-toast]", { hasText: "Uploaded." }).first().waitFor({ timeout: 30000 });
      } finally {
        page.off("request", onRequest);
      }
      expect(seen.join() === "POST upload-intent,PUT :id/upload,POST :id/complete", `requests: ${seen.join(", ")}`);
      const media = await admin(`${SITE_API}/media?limit=100`);
      const asset = (media.items ?? media.assets ?? media.media ?? []).find((a) => a.filename === "handbook.pdf");
      expect(asset && asset.byteSize === pdf.length, `Core has ${JSON.stringify(asset ?? null).slice(0, 160)}`);
      return `${(pdf.length / 1048576).toFixed(1)} MiB: ${seen.join(" → ")}`;
    });

    await check(8, "Media: Upload, the grid, Inspect to set alt text, Copy URL, Use in chat attaches it to a new chat", async () => {
      await go("/media", '[data-page="media"] [data-upload]');
      const photo = join(CLIENTS, "dock", "public", "samples", "photos", "harbour-dusk.webp");
      await page.setInputFiles("[data-upload-input]", photo);
      const card = page.locator('[data-asset="harbour-dusk.webp"]');
      await card.waitFor({ timeout: 30000 });
      const facts = await card.locator(".media-facts").innerText();
      expect(/^\d+×\d+ · \d+ KB$/.test(facts), `the card reads ${facts}`);
      // Hover shows the card's actions; Inspect opens the file up close.
      await card.hover();
      await card.locator("[data-asset-inspect]").click();
      await page.waitForSelector("[data-asset-inspector]");
      const usage = await page.getAttribute("[data-asset-usage]", "data-asset-usage");
      expect(usage === "0", `the file is used ${usage} times`);
      await page.fill("[data-asset-alt]", "Cranes over the harbour at dusk");
      await page.click("[data-asset-save]");
      await page.waitForFunction(() => document.querySelector("[data-asset-save]")?.disabled === true, null, { timeout: 10000 });
      const id = await page.getAttribute("[data-asset-inspector]", "data-asset-inspector");
      const saved = await admin(`${SITE_API}/media/${id}`);
      expect((saved.asset ?? saved).defaultAlt === "Cranes over the harbour at dusk", `Core has the alt ${(saved.asset ?? saved).defaultAlt}`);
      await page.keyboard.press("Escape");
      await page.waitForSelector("[data-asset-inspector]", { state: "detached" });
      await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(APP).origin });
      await card.hover();
      await card.locator("[data-asset-copy]").click();
      const url = await page.evaluate(() => navigator.clipboard.readText());
      expect(/^https?:\/\/[^/]+\/./.test(url), `Copy URL put ${url}`);
      await card.hover();
      await card.locator("[data-asset-use]").click();
      await page.waitForSelector('[data-page="home"] [data-attached-kind="media"]', { timeout: 10000 });
      const chip = await page.locator('[data-attached-kind="media"]').innerText();
      expect(chip.includes("harbour-dusk.webp"), `the composer's chip reads ${chip}`);
      return `${facts}; alt saved; ${url.replace(/^https?:\/\/[^/]+/, "")} copied; chip "${chip.trim()}" on a new chat`;
    });

    await check(8, "Media: Inspect saves a title, a credit and a focal point to Core; Clear removes the point", async () => {
      await go("/media", '[data-asset="harbour-dusk.webp"]');
      const card = page.locator('[data-asset="harbour-dusk.webp"]');
      await card.hover();
      await card.locator("[data-asset-inspect]").click();
      await page.fill("[data-asset-title]", "Harbour at dusk");
      await page.fill("[data-asset-credit]", "Photo: E2E");
      const img = await page.locator("[data-focal-pick]").boundingBox();
      await page.mouse.click(img.x + img.width * 0.25, img.y + img.height * 0.75);
      const focal = await page.getAttribute("[data-focal]", "data-focal");
      const [fx, fy] = focal.split(",").map(Number);
      expect(Math.abs(fx - 0.25) < 0.03 && Math.abs(fy - 0.75) < 0.03, `the point is ${focal}`);
      await page.click("[data-asset-save]");
      await page.waitForFunction(() => document.querySelector("[data-asset-save]")?.matches("[disabled]") && document.querySelector("[data-asset-save]").textContent.trim() === "Save", null, { timeout: 10000 });
      const find = async () => {
        const list = await admin(`${SITE_API}/media?limit=100`);
        return (list.items ?? list.assets ?? list.media ?? []).find((m) => m.filename === "harbour-dusk.webp");
      };
      const saved = await find();
      expect(saved?.defaultTitle === "Harbour at dusk" && saved?.credit === "Photo: E2E", `Core has title ${saved?.defaultTitle}, credit ${saved?.credit}`);
      expect(saved?.focalPoint && Math.abs(saved.focalPoint.x - fx) < 0.01 && Math.abs(saved.focalPoint.y - fy) < 0.01, `Core has the point ${JSON.stringify(saved?.focalPoint)}`);
      await page.click("[data-focal-clear]");
      await page.click("[data-asset-save]");
      await page.waitForFunction(() => document.querySelector("[data-asset-save]")?.matches("[disabled]") && document.querySelector("[data-asset-save]").textContent.trim() === "Save", null, { timeout: 10000 });
      expect(!(await find())?.focalPoint, "Core still has a focal point");
      await page.keyboard.press("Escape");
      return `title, credit and (${focal}) saved; cleared`;
    });

    await check(8, "Media: a file in use warns before it is deleted, and Delete removes it", async () => {
      await go("/media", '[data-asset="harbour-dusk.webp"]');
      const card = page.locator('[data-asset="harbour-dusk.webp"]');
      await card.hover();
      await card.locator("[data-asset-inspect]").click();
      await page.click("[data-asset-delete]");
      await page.waitForSelector("[data-asset-delete-confirm]");
      const text = await page.locator(".modal-body").last().innerText();
      expect(/not used anywhere|Used in/.test(text) && /cannot be undone/.test(text), `the confirmation reads ${text}`);
      await page.click("[data-asset-delete-confirm]");
      // In use, Core says where (409 media_in_use): the dialog lists it and offers Delete anyway.
      await Promise.race([card.waitFor({ state: "detached", timeout: 10000 }), page.waitForSelector("[data-asset-delete-force]", { timeout: 10000 })]);
      let forced = "";
      if (await page.$("[data-asset-delete-force]")) {
        const n = Number(await page.getAttribute("[data-asset-in-use]", "data-asset-in-use"));
        expect(n >= 1, "Core's in-use list is empty");
        forced = `; in use in ${n}, deleted anyway`;
        await page.click("[data-asset-delete-force]");
        await card.waitFor({ state: "detached", timeout: 10000 });
      }
      return text.split("\n")[0] + forced;
    });

    await check(8, "Studio's own pickers: a searchable Select by keyboard, an inline one, the take-down date and time on the site's clock; no native select anywhere", async () => {
      // Time zone (searchable): ↓ opens it with the focus in its search field; typing filters; Enter chooses and gives the focus back.
      await go("/settings/account", '[data-tab="account"]');
      await page.focus("#me-tz");
      await page.keyboard.press("ArrowDown");
      await page.waitForSelector('#me-tz[aria-expanded="true"]');
      expect(await page.evaluate(() => document.activeElement?.hasAttribute("data-select-search")), "the search field does not have the focus");
      await page.keyboard.type("tokyo");
      const found = await page.locator('[role="listbox"] [role="option"]').evaluateAll((os) => os.map((o) => o.dataset.value));
      expect(found.length === 1 && found[0] === "Asia/Tokyo", `searching "tokyo" finds ${found.join(", ")}`);
      await page.keyboard.press("Enter");
      await page.waitForSelector('#me-tz[aria-expanded="false"]');
      const tz = (await page.innerText("#me-tz")).trim();
      expect(tz === "Asia/Tokyo" && (await page.evaluate(() => document.activeElement?.id)) === "me-tz", `the field reads ${tz}, or the focus left it`);
      expect((await nativePickers()) === 0, "a native picker on Account");
      await page.locator("[data-profile-save] .btn", { hasText: "Discard" }).click();
      // An inline Select (no search): Enter opens it on the chosen row, type-ahead and Home move, Esc closes the list only.
      await page.click('[data-settings-tab="visibility"]');
      await page.waitForSelector("[data-sitemap-freq]:not([disabled])");
      const before = (await page.innerText("[data-sitemap-freq]")).trim();
      await page.focus("[data-sitemap-freq]");
      await page.keyboard.press("Enter");
      const active = () =>
        page.evaluate(() => {
          const id = document.activeElement?.getAttribute("aria-activedescendant");
          return id ? (document.getElementById(id)?.textContent?.trim() ?? null) : null;
        });
      expect((await active()) === before, `the list opens on ${await active()}, not on ${before}`);
      await page.keyboard.press("m");
      expect((await active()) === "Monthly", `type-ahead "m" lands on ${await active()}`);
      await page.keyboard.press("Home");
      expect((await active()) === "Always", `Home lands on ${await active()}`);
      await page.keyboard.press("Escape");
      await page.waitForSelector('[data-sitemap-freq][aria-expanded="false"]');
      expect((await page.innerText("[data-sitemap-freq]")).trim() === before && (await page.evaluate(() => document.activeElement?.hasAttribute("data-sitemap-freq"))), "Esc changed the value or lost the focus");
      expect((await page.locator('[data-page="settings"]').count()) === 1, "Esc closed Settings too");
      expect((await nativePickers()) === 0, "a native picker on Search & AI");
      // The take-down time: the calendar on the site's clock, a day picked with the arrow keys, a time from the list.
      const posts = await admin(`${SITE_API}/collections/posts/entries?limit=50`);
      const first = (posts.items ?? posts.entries ?? [])[0];
      const full = await admin(`${SITE_API}/collections/posts/entries/${first.id}`);
      const e = full.entry ?? full;
      await adminSend("PATCH", `${SITE_API}/collections/posts/entries/${e.id}`, { expectedVersion: e.version, data: { ...(e.draftData ?? e.publishedData ?? {}), summary: "A changed summary" } });
      const site = await admin(SITE_API);
      const zone = (site.site ?? site).timezone || "UTC";
      await go("/", '[data-page="home"] .intents.shown');
      await page.keyboard.press("ControlOrMeta+p");
      await page.waitForSelector("[data-publish-list]", { timeout: 20000 });
      await page.click("[data-takedown]");
      await page.waitForSelector("[data-takedown-at]");
      const was = Date.parse(await page.getAttribute("[data-takedown-at]", "data-value"));
      expect(Math.abs(was - (Date.now() + 864e5)) < 20 * 60000, `the take-down starts at ${new Date(was).toISOString()}`);
      await page.click("[data-takedown-at]");
      await page.waitForSelector('.date-panel [role="grid"]');
      expect(await page.evaluate(() => Boolean(document.activeElement?.closest('[role="grid"]')) && document.activeElement?.getAttribute("tabindex") === "0"), "the calendar does not have the focus on a day");
      await page.keyboard.press("ArrowRight");
      await page.keyboard.press("Enter");
      await choose("[data-time-select]", "10:30");
      await page.click("[data-cal-done]");
      await page.waitForSelector(".date-panel", { state: "detached" });
      const iso = await page.getAttribute("[data-takedown-at]", "data-value");
      const fmt = (opts) => new Intl.DateTimeFormat("en-GB", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", ...opts });
      const wall = fmt({ hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(iso));
      const day = fmt({}).format(new Date(was + 864e5));
      expect(wall === `${day}, 10:30`, `the take-down is ${wall} in ${zone}, not ${day}, 10:30`);
      const label = (await page.innerText("[data-takedown-at]")).trim();
      expect(/10:30/.test(label), `the field shows ${label}`);
      expect((await nativePickers()) === 0, "a native picker in the Publish dialog");
      await page.keyboard.press("Escape");
      await page.waitForSelector("[data-publish-list]", { state: "detached" });
      return `a time zone found by search and chosen by keyboard; an inline list (type-ahead, Home, Esc); take-down "${label}" (${zone})`;
    });

    await check(8, "The Publish dialog (⌘P): what changed, with its diff, then publish", async () => {
      const posts = await admin(`${SITE_API}/collections/posts/entries?limit=50`);
      const first = (posts.items ?? posts.entries ?? [])[0];
      const full = await admin(`${SITE_API}/collections/posts/entries/${first.id}`);
      const e = full.entry ?? full;
      await adminSend("PATCH", `${SITE_API}/collections/posts/entries/${e.id}`, { expectedVersion: e.version, data: { ...(e.draftData ?? e.publishedData ?? {}), summary: "A changed summary" } });
      // The new chat shows before the site has loaded; ⌘P waits for the site (its starts show then).
      await go("/", '[data-page="home"] .intents.shown');
      await page.keyboard.press("ControlOrMeta+p");
      await page.waitForSelector("[data-publish-list]", { timeout: 20000 });
      const rows = await page.locator("[data-publish-list] .publish-row").count();
      expect(rows >= 1, `${rows} changes listed`);
      // A live post publishes now only (Core schedules drafts); a note goes with the version.
      expect((await page.isDisabled("[data-schedule]")) === (e.status === "published"), `Later is ${(await page.isDisabled("[data-schedule]")) ? "off" : "on"} for a ${e.status} post`);
      await page.fill("[data-publish-note]", "E2E: a sharper summary");
      await settled();
      await shot("settings/publish-dialog");
      await page.click("[data-confirm-publish]");
      await page.waitForSelector("[data-publish-result]", { timeout: 30000 });
      const ok = await page.getAttribute("[data-publish-result]", "data-publish-result");
      expect(ok === "ok", `publishing ended ${ok}`);
      await page.keyboard.press("Escape");
      const after = await admin(`${SITE_API}/collections/posts/entries/${e.id}`);
      expect(((after.entry ?? after).publishedData ?? {}).summary === "A changed summary", "Core did not publish the summary");
      const versions = (await admin(`${SITE_API}/collections/posts/entries/${e.id}/versions`)).versions ?? [];
      const latest = [...versions].sort((a, b) => b.version - a.version)[0];
      expect(latest?.commitMessage === "E2E: a sharper summary", `the newest version's note is ${latest?.commitMessage}`);
      return `${rows} change(s); Later off for a live post; published with its note`;
    });

    await check(8, "Team: invite someone, see the invitation, revoke it; audit logs load", async () => {
      await go("/settings/team", '[data-tab="team"]');
      await page.click("[data-invite]");
      await page.fill("#invite-email", "new.editor@example.com");
      await choose("#invite-role", "editor");
      await page.click("[data-invite-send]");
      await page.waitForSelector("[data-invite-link], [data-invitation='new.editor@example.com']", { timeout: 15000 });
      if (await page.$("[data-invite-link]")) await page.locator(".modal .btn", { hasText: "Done" }).click();
      await page.waitForSelector('[data-invitation="new.editor@example.com"]', { timeout: 10000 });
      await page.click('[data-invitation-revoke="new.editor@example.com"]');
      await page.click("[data-confirm]");
      await page.waitForSelector('[data-invitation="new.editor@example.com"]', { state: "detached", timeout: 10000 });
      // Core's email settings: Agent pause alerts off, saved, then on again.
      const sw = '[data-row="notify-agentKillSwitchAlerts"] [role=switch]';
      await page.click(sw);
      await page.click("[data-org-save]");
      await page.waitForFunction(() => document.querySelector("[data-org-save]")?.textContent.trim() === "Save" && document.querySelector("[data-org-save]").disabled, null, { timeout: 10000 });
      const org = await admin("/admin-api/v1/organization");
      expect((org.organization ?? org).notifications?.agentKillSwitchAlerts === false, `Core's notifications: ${JSON.stringify((org.organization ?? org).notifications)}`);
      await page.click(sw);
      await page.click("[data-org-save]");
      await page.waitForFunction(() => document.querySelector("[data-org-save]")?.textContent.trim() === "Save" && document.querySelector("[data-org-save]").disabled, null, { timeout: 10000 });
      await go("/settings/audit", "[data-audit-log]");
      await page.waitForSelector("[data-audit-row]", { timeout: 15000 });
      const rows = await page.locator("[data-audit-row]").count();
      const actions = await page.locator("[data-audit-row]").evaluateAll((els) => [...new Set(els.map((e) => e.dataset.auditRow))].slice(0, 4));
      expect(rows > 3, `${rows} audit rows`);
      return `invited and revoked; ${rows} audit rows (${actions.join(", ")}…)`;
    });

    await check(8, "Screenshots: Media and every settings screen, light and dark, 1440 and 800 wide", async () => {
      const state = await context.storageState();
      let count = 0;
      const problems = [];
      for (const scheme of ["light", "dark"]) {
        for (const width of [1440, 800]) {
          const ctx = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: scheme, deviceScaleFactor: 1, storageState: state });
          const p = await ctx.newPage();
          const snap = async (name) => {
            await p.waitForTimeout(450);
            await p.screenshot({ path: join(TOUR, `${name}-${scheme}-${width}.png`) });
            count++;
          };
          const open = async (path, selector) => {
            await p.goto(`${APP}${path}`);
            await p.waitForSelector(selector, { timeout: 20000 });
          };
          // Each screen on its own: one that fails is reported and the tour goes on.
          const screen = async (name, fn) => {
            try {
              await fn();
              await snap(name);
            } catch (err) {
              problems.push(`${name}-${scheme}-${width}: ${err instanceof Error ? err.message.split("\n")[0] : err}`);
              await p.screenshot({ path: join(TOUR, `fail-${name}-${scheme}-${width}.png`) }).catch(() => undefined);
            }
            await p.keyboard.press("Escape").catch(() => undefined);
          };
          try {
            await screen("media", () => open("/media", '.media-grid[aria-label="Media"], .media-empty'));
            await screen("import-preview", async () => {
              await open("/settings/redirects", '[data-site-settings="redirects"] [data-set-section="export"]');
              await p.setInputFiles("[data-import-file]", join(OUT, "settings", "export.ndjson"));
              await p.waitForSelector('[data-import-dialog="preview"]', { timeout: 30000 });
            });
            for (const section of ["site", "visibility", "redirects", "connect"]) {
              await screen(`site-settings-${section}`, async () => {
                await open(`/settings/${section}`, `[data-site-settings="${section}"]`);
                if (section === "redirects") {
                  await p.click('[data-webhook-open="Site build"]');
                  await p.waitForSelector("[data-deliveries]", { timeout: 10000 });
                }
              });
            }
            for (const t of ["ai", "team", "audit", "account"]) {
              await screen(`global-${t}`, async () => {
                await open(`/settings/${t}`, `[data-workspace-settings="${t}"]`);
                await p.waitForFunction(() => !document.querySelector(".set-loading .spinner"), null, { timeout: 10000 }).catch(() => undefined);
              });
            }
          } finally {
            await ctx.close();
          }
        }
      }
      expect(problems.length === 0, `${problems.length} screens failed: ${problems.slice(0, 3).join(" | ")}`);
      return `${count} screenshots in ${TOUR}`;
    });

    // Last: once TOTP is on, Core asks for a fresh code on guarded actions (imports among them).
    await check(8, "Step-up: with TOTP on, a guarded action asks for a fresh code and then succeeds", async () => {
      await go("/settings/account", '[data-tab="account"]');
      await page.click("[data-totp-setup]");
      await page.waitForSelector("[data-totp-secret]");
      const secret = await setupKey();
      await page.fill("#totp-code", totp(secret));
      const usedStep = Math.floor(Date.now() / 30000);
      await page.locator("[data-totp-enroll] button[type=submit]").click();
      await page.waitForSelector("[data-recovery-codes]");
      await page.locator(".auth-overlay .btn", { hasText: "I have saved them" }).click();
      // Core's step-up window here is 20 s, and a code is accepted once: wait for both.
      const enrolledAt = Date.now();
      while (Date.now() - enrolledAt < 22000 || Math.floor(Date.now() / 30000) <= usedStep) await sleep(500);
      await go("/settings/connect", '[data-agents="running"]');
      await page.click("[data-agents-pause]");
      await page.click("[data-confirm]");
      await page.waitForSelector('[data-agents="paused"]', { timeout: 10000 });
      await page.click("[data-agents-resume]");
      await page.waitForSelector("[data-step-up]", { timeout: 15000 });
      await settled();
      await shot("settings/step-up");
      await page.fill("#step-up-code", totp(secret));
      await page.locator("[data-step-up] button[type=submit]").click();
      await page.waitForSelector('[data-agents="running"]', { timeout: 15000 });
      const site = await admin(SITE_API);
      expect((site.site ?? site).agentWritesPaused === false, "Core still says paused");
      // The 403 that asked for the code is expected.
      for (let i = consoleErrors.length - 1; i >= 0; i--) if (/status of 403/.test(consoleErrors[i])) consoleErrors.splice(i, 1);
      return "resume → step-up modal → code → resumed";
    });

    await check(8, "No console errors on these screens", async () => {
      expect(consoleErrors.length === 0, consoleErrors.slice(0, 5).join(" | "));
    });
  } finally {
    await context.close();
    await stop(studio.child);
    await stop(core.child);
    await receiver.close();
  }
}

// AI ---------------------------------------------------------------------------------------------

/** Every localStorage and sessionStorage value of the page, for the key checks. */
const storageDump = (p) => p.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } }));

async function aiSuite(browser) {
  suite = "ai";
  console.log("AI: starting Core, the site, Studio and a mock model…");
  const llm = mockLlm(PORTS.aiModel);
  await llm.listen();
  const core = await startCore("ai", PORTS.aiCore, { template: "dock", siteName: "Dock", baseUrl: `http://localhost:${PORTS.aiSite}`, env: { OVERTCMS_STEP_UP_MFA_TTL: "20s" } });
  const site = staticServer(PORTS.aiSite, `http://localhost:${PORTS.aiSite}`);
  site.root = await buildSite("dock", core.url, "ai-site");
  await site.listen();
  const studio = await startStudio("ai", PORTS.aiStudio, core.url);
  APP = studio.url;
  mkdirSync(AI_SHOTS, { recursive: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: "light", deviceScaleFactor: 1 });
  page = await context.newPage();
  const consoleErrors = watchConsole(page);
  // Test keys made here, never printed. They may reach the mock model only.
  const KEYS = { custom: `sk-e2e-custom-${randomBytes(12).toString("hex")}`, anthropic: `sk-ant-e2e-${randomBytes(16).toString("hex")}` };
  const leaks = [];
  const consoleText = [];
  const watchKeys = (p) => {
    p.on("console", (m) => consoleText.push(m.text()));
    p.on("pageerror", (e) => consoleText.push(e.message));
  };
  watchKeys(page);
  context.on("request", (req) => {
    if (!req.url().startsWith(APP)) return;
    const blob = `${req.url()} ${JSON.stringify(req.headers())} ${req.postData() ?? ""}`;
    for (const [name, k] of Object.entries(KEYS)) if (blob.includes(k)) leaks.push(`${name} key in ${req.method()} ${new URL(req.url()).pathname}`);
  });
  // The Anthropic adapter talks to the mock: nothing leaves this machine.
  const toMock = async (route) => {
    const req = route.request();
    if (req.method() === "OPTIONS") {
      await route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "GET, POST, OPTIONS" } });
      return;
    }
    const u = new URL(req.url());
    try {
      await route.fulfill({ response: await route.fetch({ url: `${llm.url}${u.pathname}${u.search}` }) });
    } catch {
      await route.abort().catch(() => undefined);
    }
  };
  await context.route("https://api.anthropic.com/**", toMock);
  const aiShot = (name) => page.screenshot({ path: join(AI_SHOTS, `${name}.png`) });
  const idle = (p = page, ms = 30000) => p.waitForSelector('[data-chat-status="idle"]', { timeout: ms });
  const ask = async (text, p = page, scope = "") => {
    await p.fill(`${scope} [data-prompt]`.trim(), text);
    await p.click(`${scope} [data-send]`.trim());
    await p.waitForSelector(`${scope ? `${scope}` : "[data-chat]"}[data-chat-status="running"], ${scope ? `${scope}` : "[data-chat]"}[data-chat-status="idle"]`);
  };
  const homeId = "0195a1e1-4c00-7000-8000-000000000901";
  const homeDraft = async () => {
    const r = await admin(`${SITE_API}/collections/pages/entries/${homeId}`);
    const e = r.entry ?? r;
    return { draft: e.draftData ?? {}, published: e.publishedData ?? {} };
  };
  const waitFor = async (fn, ms = 15000) => {
    const until = Date.now() + ms;
    let last;
    while (Date.now() < until) {
      last = await fn();
      if (last) return last;
      await sleep(300);
    }
    return last;
  };
  let threadUrl = "";
  let totpSecret = "";
  try {
    await setupOwner(core);
    await page.waitForSelector("[data-sidebar]", { timeout: 30000 });

    await check(9, "No key: Send opens the key modal; a Custom provider is tested and saved, and the prompt runs", async () => {
      await page.goto(`${APP}/`);
      await page.waitForSelector("[data-connect-ai]");
      // The suggestions follow the site's model, which arrives a moment after the page.
      await page.waitForFunction(() => document.querySelectorAll("[data-intent]").length >= 3, null, { timeout: 15000 }).catch(() => undefined);
      const intents = await page.locator("[data-intent]").allInnerTexts();
      expect(intents.length >= 3 && intents.length <= 4, `${intents.length} quick intents`);
      await aiShot("home-no-key");
      await page.fill("[data-prompt]", "Rewrite the Home hero");
      await page.click("[data-send]");
      await page.waitForSelector("[data-key-modal]");
      await choose("#ai-provider", "custom");
      await page.fill("[data-ai-base]", `${llm.url}/v1`);
      await page.fill("[data-ai-key]", KEYS.custom);
      await page.click("[data-ai-test-button]");
      await page.waitForSelector('[data-ai-test="ok"]', { timeout: 10000 });
      // The model field suggests what the provider lists, in Studio's own list (no datalist).
      await page.click(".combo:has([data-ai-model]) [data-combo-toggle]");
      const options = await page.locator('[role="listbox"] [role="option"]').evaluateAll((os) => os.map((o) => o.dataset.value));
      expect(options.includes("mock-1") && options.includes("mock-2"), `the model list is ${options.join(", ")}`);
      await page.click('[role="listbox"] [role="option"][data-value="mock-1"]');
      expect((await page.inputValue("[data-ai-model]")) === "mock-1", `the model field reads ${await page.inputValue("[data-ai-model]")}`);
      await aiShot("key-modal");
      await page.click("[data-ai-save]");
      await page.waitForURL(/\/chat\/t[a-z0-9]+$/, { timeout: 15000 });
      threadUrl = new URL(page.url()).pathname;
      await page.waitForSelector('[data-msg="user"]');
      const sent = llm.seen.filter((r) => r.path === "/v1/chat/completions");
      await waitFor(async () => llm.seen.some((r) => r.path === "/v1/chat/completions"));
      expect(llm.seen.some((r) => r.path === "/v1/chat/completions" && r.authorization === `Bearer ${KEYS.custom}`), "the mock model never got the custom key");
      return `${intents.join(" · ")}; ${threadUrl}; ${sent.length >= 0 ? "prompt sent" : ""}`;
    });

    await check(9, "A run of steps is one closed line that says what it did; open, a row shows its detail and “Show Home on the canvas”; View changes opens Changes", async () => {
      await page.waitForSelector('[data-tool="get_entry"][data-tool-status="done"]', { state: "attached", timeout: 20000 });
      await page.waitForSelector('[data-tool="update_block"][data-tool-status="done"] >> nth=1', { state: "attached", timeout: 20000 });
      await idle();
      // "Let me read the Home page first." → get_entry, then two update_block: one run, one line.
      const run = page.locator(".steps").first();
      const label = (await run.locator(".steps-text").innerText()).trim();
      const words = await run.locator("[data-word-counts]").getAttribute("data-word-counts");
      expect(label === "Read Home, updated Home" && /^\+[1-9]\d* -\d+$/.test(words ?? ""), `the run says “${label}” ${words}`);
      expect((await run.locator("[data-tool-group-toggle]").getAttribute("aria-expanded")) === "false", "the finished run is open");
      expect(!(await run.locator("[data-steps-card]").isVisible()), "the rows card shows while the run is closed");
      await run.locator("[data-tool-group-toggle]").click();
      await run.locator("[data-steps-card]").waitFor();
      const rows = await run.locator("[data-steps-card] [data-tool-toggle]").allInnerTexts();
      expect(rows.length === 3 && rows[0].trim() === "Read Home" && rows.slice(1).every((r) => r.startsWith("Updated Home")), `the rows read ${JSON.stringify(rows)}`);
      const h = await run.locator('[data-tool="get_entry"] .step-row').boundingBox();
      expect(h && h.height >= 33 && h.height <= 34, `the row is ${h?.height}px tall`);
      // A row opens to its input and output, and where to see it: the page by name, its path in the tooltip.
      await run.locator('[data-tool="get_entry"] [data-tool-toggle]').click();
      const detail = run.locator('[data-tool="get_entry"] [data-step-detail]');
      await detail.waitFor();
      expect((await detail.innerText()).includes("Input"), "the row's detail has no input");
      const pill = detail.locator("[data-tool-pill]");
      const named = (await pill.innerText()).trim();
      expect(named === "Show Home on the canvas" && (await pill.getAttribute("data-pill-path")) === "/" && /\(\/\)/.test((await pill.getAttribute("data-tip")) ?? ""), `the detail offers “${named}”, its tip ${await pill.getAttribute("data-tip")}`);
      await page.click('[data-browser-view="changes"]').catch(() => undefined);
      await pill.click();
      await page.waitForSelector('[data-browser="browser"][data-preview-mode="canvas"]');
      expect((await page.getAttribute("[data-address]", "data-address")) === "/", "the browser is not on Home");
      // The turn ends with the Edited card; View changes lands on the browser's Changes.
      const card = page.locator("[data-edited-card]").last();
      expect(/^Edited 1 page/.test(await card.innerText()), "no Edited card at the end of the turn");
      expect((await card.locator("[data-edited-entry] [data-word-counts]").getAttribute("data-word-counts")) === words, "the Edited card and the run count different words");
      await card.locator("[data-view-changes]").click();
      await page.waitForSelector('[data-browser="changes"]');
      await page.waitForSelector('[data-browser-view="changes"][aria-pressed="true"]');
      // …with the entries the turn changed opened to their diff.
      await page.waitForSelector("[data-changes] .chg.open[data-diff-entry] .udiff", { timeout: 5000 });
      await page.click('[data-browser-view="browser"]');
      return `“${label}” ${words}, closed → 3 rows → Read Home: Input/Output + “${named}” → the browser on / · Edited 1 page → View changes → Changes`;
    });

    await check(9, "A draft tool updates blocks; the canvas shows them; the row expands to its input and output", async () => {
      await idle();
      const frame = page.frameLocator("[data-browser] .canvas-frame");
      await frame.locator("text=calm sites, shipped").first().waitFor({ timeout: 20000 });
      if ((await page.getAttribute("[data-tool-group-toggle]", "aria-expanded")) !== "true") await page.click("[data-tool-group-toggle]");
      await page.locator('[data-tool="update_block"] [data-tool-toggle]').first().click();
      const detail = await page.locator('[data-tool="update_block"] [data-step-detail]').first().innerText();
      expect(detail.includes("pageId") && detail.includes("calm sites, shipped"), "the row shows its input and output");
      // Model text is Markdown made of React nodes: safe links only, never raw HTML.
      const md = page.locator('[data-msg="assistant"]').last();
      expect((await md.locator('a[href="https://example.com/docs"][rel="noopener noreferrer"]').count()) === 1, "the docs link is missing or unsafe");
      expect((await md.locator('a[href^="javascript"]').count()) === 0, "a javascript: link was rendered");
      expect((await md.locator("img").count()) === 0, "raw HTML was rendered");
      expect((await page.evaluate(() => window.__pwned)) === undefined, "model output ran a script");
      await page.mouse.move(10, 10);
      await aiShot("chat-drafts");
      const saved = await waitFor(async () => (await homeDraft()).draft.blocks?.[0]?.heading === "calm sites, shipped");
      expect(saved, "Core's draft of Home does not have the new heading");
      return "2 blocks drafted, shown on the canvas, saved as Core drafts";
    });

    await check(9, "Undo changes takes back every draft of that turn", async () => {
      await page.click("[data-undo-turn]");
      await page.locator("[data-notice]", { hasText: "Undid the last AI turn" }).waitFor({ timeout: 10000 });
      const frame = page.frameLocator("[data-browser] .canvas-frame");
      await frame.locator("text=hi, i'm theo").first().waitFor({ timeout: 15000 });
      const back = await waitFor(async () => {
        const d = (await homeDraft()).draft;
        return d.blocks?.[0]?.heading === "hi, i'm theo 👋" && d.blocks?.[1]?.heading === "About";
      });
      expect(back, "Core's draft still has the AI's headings");
      expect(await page.isDisabled("[data-undo-turn]"), "Undo is still offered");
      return "both blocks back, in Studio and in Core";
    });

    await check(9, "The Anthropic adapter (to the mock): Publish stops at an Approval Card; Cancel, then Approve", async () => {
      await ask("Rewrite the Home hero again");
      await page.waitForSelector('[data-tool="update_block"][data-tool-status="done"] >> nth=3', { state: "attached", timeout: 20000 });
      await idle();
      // The drafts reach Core (autosave) before this page is left.
      expect(await waitFor(async () => (await homeDraft()).draft.blocks?.[0]?.heading === "calm sites, shipped"), "the drafts were not saved to Core");
      await page.goto(`${APP}/settings/ai`);
      await page.click('[data-edit-provider="anthropic"]');
      const form = '[data-provider-form="anthropic"]';
      await page.fill(`${form} [data-ai-key]`, KEYS.anthropic);
      await page.click(`${form} [data-ai-test-button]`);
      await page.waitForSelector(`${form} [data-ai-test="ok"]`, { timeout: 10000 });
      await page.click(`${form} [data-ai-save]`);
      await page.waitForSelector('[data-provider="anthropic"] .badge-live');
      await page.mouse.move(10, 10);
      await aiShot("settings-ai");
      await page.goto(`${APP}${threadUrl}`);
      await page.waitForSelector("[data-chat]");
      await ask("Publish the changes");
      await page.waitForSelector("[data-approval]", { timeout: 20000 });
      // At work, a run stays closed and says what it waits for, shimmering; the card is under its line.
      const waiting = page.locator('.steps[data-tool-group-state="running"]').last();
      const says = (await waiting.locator(".steps-text").innerText()).trim();
      expect(says === "Waiting for your approval…" && (await waiting.locator(".steps-text.shimmer").count()) === 1, `the waiting run says “${says}”`);
      expect((await waiting.locator("[data-tool-group-toggle]").getAttribute("aria-expanded")) === "false" && (await waiting.locator(":scope > [data-approval]").count()) === 1, "the waiting run is open, or its card is not under its line");
      const rows = await page.locator("[data-approval-row]").count();
      expect(rows >= 1, "the Approval Card lists nothing");
      expect((await page.locator('[data-browser="browser"]').count()) === 1, "the approval took the browser away from the page");
      expect((await page.locator('[data-publish-pill="drafts"]').count()) === 1, "the Publish pill does not show the drafts");
      await sleep(600);
      expect((await homeDraft()).published.blocks?.[0]?.heading !== "calm sites, shipped", "something was published before the click");
      await page.mouse.move(10, 10);
      await aiShot("chat-approval");
      await page.click("[data-decline]");
      await page.waitForSelector('[data-tool="publish_entries"][data-tool-status="cancelled"]', { state: "attached" });
      await page.locator('[data-msg="assistant"]', { hasText: "nothing was published" }).waitFor({ timeout: 15000 });
      await idle();
      expect((await homeDraft()).published.blocks?.[0]?.heading !== "calm sites, shipped", "Cancel published");
      await ask("Publish the changes");
      await page.waitForSelector("[data-approval]", { timeout: 20000 });
      await page.click("[data-approve]");
      await page.waitForSelector('[data-tool="publish_entries"][data-tool-status="done"]', { state: "attached", timeout: 30000 });
      await idle();
      const live = await waitFor(async () => (await homeDraft()).published.blocks?.[0]?.heading === "calm sites, shipped");
      expect(live, "Core's published Home does not have the new heading");
      const viaAnthropic = llm.seen.filter((r) => r.path === "/v1/messages");
      expect(viaAnthropic.length >= 4 && viaAnthropic.every((r) => r.apiKey === KEYS.anthropic && r.anthropic), "the Anthropic requests did not reach the mock with their key");
      return `${rows} approval rows; cancel kept drafts; approve published; ${viaAnthropic.length} Anthropic requests`;
    });

    await check(9, "Tools drive the browser: a page is shown, a file opens Files, the schema stays out of sight", async () => {
      await ask("Open some tabs");
      await page.waitForSelector('[data-tool="get_entry"][data-tool-status="done"] >> nth=2', { state: "attached", timeout: 20000 });
      await idle();
      // The last thing a tool opened was Home: the browser shows it.
      await page.waitForSelector('[data-browser="browser"]');
      expect((await page.getAttribute("[data-address]", "data-address")) === "/", "the browser is not on Home");
      const run = page.locator(".steps").last();
      await run.locator("[data-tool-group-toggle]").click();
      for (const name of ["get_schema", "preview_visibility_artifact", "get_entry"]) await run.locator(`[data-tool="${name}"] [data-tool-toggle]`).click();
      await run.locator('[data-tool="get_entry"] [data-step-detail]').waitFor();
      expect((await run.locator('[data-tool="get_schema"] [data-tool-pill]').count()) === 0, "the schema offers a pill");
      expect((await page.locator("[data-schema-artifact]").count()) === 0, "the schema is shown");
      await run.locator('[data-tool="preview_visibility_artifact"] [data-tool-pill]').click();
      await page.waitForSelector('[data-files="llms.txt"] [data-artifact-state="on"]', { timeout: 15000 });
      await page.waitForSelector('[data-browser-view="files"][aria-selected="true"]');
      await run.locator('[data-tool="get_entry"] [data-tool-pill]').click();
      await page.waitForSelector('[data-browser="browser"]');
      return "Home shown; llms.txt in Files; the schema read without a view";
    });

    await check(9, "Step-up: a High-Impact tool Core guards asks for a fresh code after the Approval Card", async () => {
      await page.goto(`${APP}/settings/account`);
      await page.waitForSelector('[data-tab="account"]');
      await page.click("[data-totp-setup]");
      await page.waitForSelector("[data-totp-secret]");
      totpSecret = await setupKey();
      await page.fill("#totp-code", totp(totpSecret));
      const usedStep = Math.floor(Date.now() / 30000);
      await page.locator("[data-totp-enroll] button[type=submit]").click();
      await page.waitForSelector("[data-recovery-codes]");
      await page.locator(".auth-overlay .btn", { hasText: "I have saved them" }).click();
      await page.goto(`${APP}/settings/agents`);
      await page.waitForSelector('[data-agents="running"]');
      await page.click("[data-agents-pause]");
      await page.click("[data-confirm]");
      await page.waitForSelector('[data-agents="paused"]', { timeout: 10000 });
      const enrolledAt = Date.now();
      while (Date.now() - enrolledAt < 22000 || Math.floor(Date.now() / 30000) <= usedStep) await sleep(500);
      await page.goto(`${APP}${threadUrl}`);
      await page.waitForSelector("[data-chat]");
      await ask("Resume agent writes");
      await page.waitForSelector("[data-approval]", { timeout: 20000 });
      await page.click("[data-approve]");
      await page.waitForSelector("[data-step-up]", { timeout: 15000 });
      // Keyboard only: the code field has focus and a ring, Tab stays inside the dialog, Enter on Confirm sends it.
      expect(await page.evaluate(() => document.activeElement?.id === "step-up-code"), "the step-up code field is not focused");
      expect((await focusState(page)).ring, "no focus ring on the step-up code field");
      await page.keyboard.type(totp(totpSecret));
      const inDialog = () => page.evaluate(() => Boolean(document.activeElement?.closest(".modal")));
      for (let i = 0; i < 8; i++) {
        await page.keyboard.press("Tab");
        expect(await inDialog(), `Tab ${i + 1} left the step-up dialog`);
        expect((await focusState(page)).ring, `no focus ring on Tab ${i + 1}`);
      }
      for (let i = 0; i < 10 && !(await page.evaluate(() => document.activeElement?.matches("[data-step-up] button[type=submit]"))); i++) await page.keyboard.press("Tab");
      await page.keyboard.press("Enter");
      await page.waitForSelector('[data-tool="resume_agent_writes"][data-tool-status="done"]', { state: "attached", timeout: 20000 });
      await idle();
      const s = await admin(SITE_API);
      expect((s.site ?? s).agentWritesPaused === false, "Core still says paused");
      for (let i = consoleErrors.length - 1; i >= 0; i--) if (/status of 403/.test(consoleErrors[i])) consoleErrors.splice(i, 1);
      return "approve → step-up modal (keyboard only: focused, trapped, Enter) → resumed";
    });

    await check(9, "Screenshots: Home, the key modal, a chat with an Approval Card, the browser's views and AI settings; light and dark, 1440 and 800", async () => {
      const state = await context.storageState();
      const thread = threadUrl.split("/").pop();
      let count = 0;
      const problems = [];
      for (const scheme of ["light", "dark"]) {
        for (const width of [1440, 800]) {
          const ctx = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: scheme, deviceScaleFactor: 1, storageState: state });
          await ctx.route("https://api.anthropic.com/**", toMock);
          ctx.on("request", (req) => {
            if (!req.url().startsWith(APP)) return;
            const blob = `${req.url()} ${JSON.stringify(req.headers())} ${req.postData() ?? ""}`;
            for (const [name, k] of Object.entries(KEYS)) if (blob.includes(k)) leaks.push(`${name} key in ${req.method()} ${new URL(req.url()).pathname}`);
          });
          const p = await ctx.newPage();
          watchKeys(p);
          const errors = watchConsole(p);
          const snap = async (name) => {
            await p.mouse.move(5, 895);
            await p.waitForTimeout(450);
            await p.screenshot({ path: join(AI_SHOTS, `${name}-${scheme}-${width}.png`) });
            count++;
          };
          const screen = async (name, fn) => {
            try {
              await fn();
              await snap(name);
            } catch (err) {
              problems.push(`${name}-${scheme}-${width}: ${err instanceof Error ? err.message.split("\n")[0] : err}`);
              await p.screenshot({ path: join(AI_SHOTS, `fail-${name}-${scheme}-${width}.png`) }).catch(() => undefined);
            }
          };
          try {
            await p.goto(`${APP}/`);
            const keys = await p.evaluate(() => localStorage.getItem("overtcms.studio.ai.keys"));
            // Below 900px the sidebar (and its chats) waits off-screen until opened.
            await screen("home", () => p.waitForSelector("[data-intent]").then(() => p.waitForSelector("[data-thread-link]", { state: "attached" })));
            await p.evaluate(() => localStorage.removeItem("overtcms.studio.ai.keys"));
            await screen("home-no-key", async () => {
              await p.goto(`${APP}/`);
              await p.waitForSelector("[data-connect-ai]");
              await p.waitForSelector("[data-intent]");
            });
            await screen("key-modal", async () => {
              await p.click("[data-connect-ai]");
              await p.waitForSelector("[data-key-modal]");
            });
            await p.evaluate((k) => localStorage.setItem("overtcms.studio.ai.keys", k), keys);
            await screen("chat-approval", async () => {
              await p.goto(`${APP}${threadUrl}`);
              await p.waitForSelector("[data-chat]");
              await ask("Make a draft of the About heading", p);
              await p.waitForSelector('[data-chat-status="idle"]', { timeout: 30000 });
              await ask("Publish the changes", p);
              await p.waitForSelector("[data-approval]", { timeout: 20000 });
            });
            await p.click("[data-decline]").catch(() => undefined);
            await p.waitForSelector('[data-chat-status="idle"]', { timeout: 30000 }).catch(() => undefined);
            // Tabs of kinds this run did not open (Changes, an import's dry run, a model), as earlier versions kept them.
            await p.evaluate(
              ({ thread, home }) => {
                const key = "overtcms.studio.ai.threads.default";
                const list = JSON.parse(localStorage.getItem(key) ?? "[]");
                const t = list.find((x) => x.id === thread);
                if (!t) return;
                t.tabs = t.tabs.filter((x) => x.id !== "diff" && x.id !== "import" && x.id !== "schema:model:pages");
                t.tabs.push({ id: "schema:model:pages", kind: "schema", target: "model", slug: "pages", title: "Model: Pages" });
                t.tabs.push({ id: "diff", kind: "diff", title: "Changes", entryIds: [home] });
                t.tabs.push({ id: "import", kind: "import", title: "Import preview", valid: true, lines: 53, summary: { dryRun: true, siteSlug: "default", siteUpdated: true, components: 15, postTypes: 10, media: 0, entries: 41, redirects: 0, warnings: [] } });
                localStorage.setItem(key, JSON.stringify(list));
              },
              { thread, home: homeId },
            );
            // Tabs of earlier versions in the thread: it opens, and the browser offers Changes and Files.
            await p.goto(`${APP}${threadUrl}`);
            await p.waitForSelector("[data-chat]");
            const views = { browser: '[data-browser="browser"] [data-canvas-state="ready"]', changes: "[data-changes]", files: '[data-files] [data-artifact-state="on"]' };
            for (const [view, ready] of Object.entries(views)) {
              await screen(`browser-${view}`, async () => {
                if (width < 900) await p.locator(".split-switch [role=radio]", { hasText: "Canvas" }).click();
                if (view === "files") {
                  await p.fill("[data-address]", "/llms.txt");
                  await p.press("[data-address]", "Enter");
                } else await p.click(`[data-browser-view="${view}"]`);
                await p.waitForSelector(ready, { timeout: 20000 });
              });
              if (width < 900) await p.locator(".split-switch [role=radio]", { hasText: "Chat" }).click().catch(() => undefined);
            }
            await screen("settings-ai", async () => {
              await p.goto(`${APP}/settings/ai`);
              await p.waitForSelector("[data-ai-settings]");
            });
            for (let i = errors.length - 1; i >= 0; i--) if (/status of 403/.test(errors[i])) errors.splice(i, 1);
            if (errors.length) problems.push(`console ${scheme}-${width}: ${errors.slice(0, 3).join(" | ")}`);
          } finally {
            await ctx.close();
          }
        }
      }
      expect(problems.length === 0, `${problems.length} problems: ${problems.slice(0, 3).join(" | ")}`);
      return `${count} screenshots in ${AI_SHOTS}`;
    });

    await check(9, "Wipe all keys empties both storages; Home asks for a key again", async () => {
      await page.goto(`${APP}/settings/ai`);
      await page.waitForSelector("[data-wipe-keys]");
      await page.click("[data-wipe-keys]");
      const left = await page.evaluate(() => [localStorage.getItem("overtcms.studio.ai.keys"), sessionStorage.getItem("overtcms.studio.ai.keys")]);
      const empty = left.every((v) => v === null || v === "{}" || v === "");
      expect(empty, "a key is still stored");
      await page.goto(`${APP}/`);
      await page.waitForSelector("[data-connect-ai]");
      return "wiped";
    });

    await check(9, "The test keys never reached Core, the console or thread storage", async () => {
      expect(leaks.length === 0, leaks.slice(0, 3).join(" | "));
      for (const [name, k] of Object.entries(KEYS)) expect(!consoleText.some((t) => t.includes(k)), `the ${name} key was in the console`);
      const dump = await storageDump(page);
      for (const [name, k] of Object.entries(KEYS)) expect(!dump.includes(k), `the ${name} key is still in storage`);
      // While they were saved, thread storage never held them either.
      const threads = await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("overtcms.studio.ai.threads.")).map((k) => localStorage.getItem(k)).join(""));
      expect(threads.length > 100, "no thread was stored");
      for (const [name, k] of Object.entries(KEYS)) expect(!threads.includes(k), `the ${name} key is in thread storage`);
      return `${llm.seen.length} model requests, none of the keys elsewhere`;
    });

    await check(9, "No console errors", async () => {
      expect(consoleErrors.length === 0, consoleErrors.slice(0, 5).join(" | "));
    });
  } finally {
    await context.close();
    await stop(studio.child);
    await stop(core.child);
    await site.close();
    await llm.close();
  }
}

// 10. The audit: Dock and Ledger at their own addresses, the v2 screens, light and dark -----------

/**
 * Dock and Ledger, each with its own Core, its site build at a realistic address
 * (https://dock.example.com, https://ledger.example.com, routed to the local builds) and Studio,
 * with Anthropic as the model (routed to the mock). The v2 screens (a new chat, a chat with the
 * preview browser, Media, Settings › Search & AI, AI models, Connect external AI and Team) are
 * saved in light and dark at 1440×900 to $E2E_AUDIT_SHOTS and scanned for text below its WCAG
 * contrast minimum and for controls with no name. Then keyboard-only runs (the shell, the
 * composer, the browser's chrome, the Approval Card, Media and the modals) with a visible focus
 * ring and no trap, reduced motion, and (with $E2E_IMAGES) the template's images.
 */
async function auditSuite(browser) {
  suite = "audit";
  console.log("Audit: starting Dock and Ledger (Core, the site, Studio) and a mock model…");
  mkdirSync(AUDIT, { recursive: true });
  if (IMAGES) mkdirSync(join(IMAGES, "screenshots"), { recursive: true });
  const llm = mockLlm(PORTS.aiModel);
  await llm.listen();
  // A test key made here, never printed; it reaches the mock model only.
  const KEY = `sk-ant-e2e-${randomBytes(16).toString("hex")}`;
  const toMock = async (route) => {
    const req = route.request();
    if (req.method() === "OPTIONS") {
      await route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "GET, POST, OPTIONS" } });
      return;
    }
    const u = new URL(req.url());
    try {
      await route.fulfill({ response: await route.fetch({ url: `${llm.url}${u.pathname}${u.search}` }) });
    } catch {
      await route.abort().catch(() => undefined);
    }
  };
  /** `https://<host>/**` answered by `target` (a local server): the sites, and Studio for its own images. */
  const forward = (target) => async (route) => {
    const u = new URL(route.request().url());
    const response = await route.fetch({ url: `${target}${u.pathname}${u.search}` }).catch(() => null);
    if (response) await route.fulfill({ response }).catch(() => undefined);
    else await route.abort().catch(() => undefined);
  };
  const stacks = [];
  const routeAll = async (ctx) => {
    for (const st of stacks) await ctx.route(`${st.host}/**`, forward(st.site.url));
    await ctx.route("https://api.anthropic.com/**", toMock);
  };
  const context = async (st, { width = 1440, height = 900, scheme = "light", reducedMotion, scale = 1, state = st.state } = {}) => {
    const ctx = await browser.newContext({ viewport: { width, height }, colorScheme: scheme, deviceScaleFactor: scale, storageState: state, reducedMotion });
    await routeAll(ctx);
    // Studio's own theme follows the system unless chosen; the screenshots choose it.
    await ctx.addInitScript((s) => localStorage.setItem("studio:ui-theme", s), scheme);
    return ctx;
  };
  const SAMPLES = join(CLIENTS, "dock", "public", "samples");
  const PHOTOS = {
    "harbour-dusk.webp": "Cranes over the harbour at dusk",
    "desk-window.webp": "A desk by the window, code on the screen",
    "coffee-notebook.webp": "Coffee beside a sketchbook of app screens",
    "lighthouse-dunes.webp": "A lighthouse above the dunes at sunset",
    "canal-bike.webp": "A bike by the canal houses",
    "ridge-hike.webp": "A hiker on a ridge at sunrise",
    "tulip-train.webp": "",
    "giving-a-talk.webp": "Giving a talk to a full room",
  };
  const problems = [];
  const contrast = new Map();
  const unnamed = new Map();
  let count = 0;
  try {
    for (const [name, title, corePort, sitePort, studioPort] of [
      ["dock", "Dock", PORTS.dockCore, PORTS.dockSite, PORTS.dockStudio],
      ["ledger", "Ledger", PORTS.ledgerCore, PORTS.ledgerSite, PORTS.ledgerStudio],
    ]) {
      const host = `https://${name}.example.com`;
      const core = await startCore(`audit-${name}`, corePort, { template: name, siteName: title, baseUrl: host, email: "alex@example.com" });
      const site = staticServer(sitePort);
      site.root = await buildSite(name, core.url, `audit-${name}-site`);
      await site.listen();
      const studio = await startStudio(`audit-${name}`, studioPort, core.url);
      stacks.push({ name, title, host, core, site, studio });
    }

    await check(10, "Setup: an owner on each Core, Anthropic (through the mock), media with alt text, two invitations, the visibility files, a chat that drafts", async () => {
      for (const st of stacks) {
        const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: "light", deviceScaleFactor: 1 });
        await routeAll(ctx);
        page = await ctx.newPage();
        APP = st.studio.url;
        try {
          await setupOwner(st.core, "Alex Kim");
          await page.waitForSelector("[data-sidebar]", { timeout: 30000 });
          // The model: Anthropic, tested and saved (the mock answers).
          await page.goto(`${APP}/settings/ai`);
          await page.click('[data-edit-provider="anthropic"]');
          const form = '[data-provider-form="anthropic"]';
          await page.fill(`${form} [data-ai-key]`, KEY);
          await page.click(`${form} [data-ai-test-button]`);
          await page.waitForSelector(`${form} [data-ai-test="ok"]`, { timeout: 10000 });
          await page.click(`${form} [data-ai-save]`);
          await page.waitForSelector('[data-provider="anthropic"] .badge-live');
          // Media: example photos, most of them described.
          await page.goto(`${APP}/media`);
          await page.waitForSelector("[data-upload-input]", { state: "attached" });
          const files = [...Object.keys(PHOTOS).map((f) => join(SAMPLES, "photos", f)), join(SAMPLES, "projects", "fieldnote.webp"), join(SAMPLES, "projects", "quietbox.webp")];
          await page.setInputFiles("[data-upload-input]", files);
          await page.waitForFunction((n) => document.querySelectorAll("[data-asset]").length >= n, files.length, { timeout: 60000 });
          for (const [file, alt] of Object.entries(PHOTOS)) {
            if (!alt) continue;
            await page.locator(`[data-asset="${file}"] [data-asset-open]`).click();
            await page.fill("[data-asset-alt]", alt);
            await page.click("[data-asset-save]");
            await page.waitForFunction(() => document.querySelector("[data-asset-save]")?.disabled === true, null, { timeout: 10000 });
            await page.keyboard.press("Escape");
            await page.waitForSelector("[data-asset-inspector]", { state: "detached" });
          }
          // Team: the organization named, two people invited.
          await page.goto(`${APP}/settings/team`);
          await page.fill("#org-name", `${st.title} Studio`);
          await page.click("[data-org-save]");
          await page.waitForFunction(() => document.querySelector("[data-org-save]")?.disabled === true, null, { timeout: 10000 });
          for (const [email, role] of [
            ["sam.lee@example.com", "editor"],
            ["priya.shah@example.com", "viewer"],
          ]) {
            await page.click("[data-invite]");
            await page.fill("#invite-email", email);
            await choose("#invite-role", role);
            await page.click("[data-invite-send]");
            await page.waitForSelector(`[data-invite-link], [data-invitation="${email}"]`, { timeout: 15000 });
            if (await page.$("[data-invite-link]")) await page.locator(".modal .btn", { hasText: "Done" }).click();
            await page.waitForSelector(`[data-invitation="${email}"]`, { timeout: 10000 });
          }
          // Search & AI: Pages and Posts in the sitemap, the feed and llms.txt.
          await page.goto(`${APP}/settings/visibility`);
          await page.waitForSelector(".vis-table");
          for (const model of ["Pages", "Posts"])
            for (const where of ["the sitemap", "the feed", "llms.txt"]) {
              const box = page.getByLabel(`${model} in ${where}`, { exact: true });
              if ((await box.count()) && !(await box.isChecked())) await box.check();
            }
          if (await page.$("[data-visibility-save]")) {
            await page.locator("[data-visibility-save] .btn", { hasText: /^Save$/ }).click();
            await page.waitForSelector("[data-visibility-save]", { state: "detached", timeout: 10000 });
          }
          // The addresses the client serves, so Core's sitemap, feed and llms.txt link to real pages
          // (the templates' schemas leave urlTemplate empty, and every link would be the home page).
          const routes = st.title === "Ledger" ? { pages: "/{slug}", posts: "/writing/{slug}" } : { pages: "/{slug}", posts: "/blog/{slug}", projects: "/projects/{slug}" };
          for (const [type, urlTemplate] of Object.entries(routes)) await adminSend("PATCH", `${SITE_API}/post-types/${type}`, { urlTemplate });
          // A chat that drafts two changes on Home (three steps in one run, then the Edited card), with the preview open.
          await page.goto(`${APP}/`);
          await page.waitForSelector('[data-page="home"] .intents.shown', { timeout: 20000 });
          await page.fill("[data-prompt]", "Polish the home page");
          await page.click("[data-send]");
          await page.waitForURL(/\/chat\/t[a-z0-9]+$/, { timeout: 15000 });
          await page.waitForSelector('[data-chat][data-chat-status="idle"] [data-msg="assistant"]', { timeout: 30000 });
          await page.waitForSelector('[data-browser="browser"] [data-canvas-state="ready"]', { timeout: 30000 });
          await page.waitForSelector('[data-publish-pill="drafts"]', { timeout: 15000 });
          st.thread = new URL(page.url()).pathname;
          await sleep(800);
          st.state = await ctx.storageState();
        } finally {
          await ctx.close();
        }
      }
      return stacks.map((st) => `${st.name}: ${st.thread}`).join("; ");
    });

    /** The seven screens; each opens from a fresh page. */
    const SCREENS = [
      ["new-chat", (p) => p.goto(`${APP}/`).then(() => p.waitForSelector('[data-page="home"] .intents.shown', { timeout: 20000 }))],
      [
        "chat-preview",
        async (p, st) => {
          await p.goto(`${APP}${st.thread}`);
          await p.waitForSelector('[data-browser="browser"] [data-canvas-state="ready"]', { timeout: 30000 });
          await p.waitForSelector('[data-publish-pill="drafts"]');
          // The run open to its rows, then the Edited card.
          await p.click("[data-tool-group-toggle]");
          await p.waitForSelector("[data-steps-card]:visible");
          await p.waitForSelector("[data-edited-card]");
          await p.mouse.move(2, 2);
        },
      ],
      ["media", (p) => p.goto(`${APP}/media`).then(() => p.waitForSelector('[data-asset="harbour-dusk.webp"] img', { timeout: 20000 }))],
      [
        "settings-search-ai",
        async (p) => {
          await p.goto(`${APP}/settings/visibility`);
          await p.click('[data-artifact="llms.txt"]');
          await p.waitForSelector('[data-artifact-preview="llms.txt"][data-artifact-state="on"]', { timeout: 15000 });
          // From the per-model table down to the preview.
          await p.locator('[data-set-section="models"]').evaluate((el) => {
            el.scrollIntoView({ block: "start" });
            let box = el.parentElement;
            while (box && !(box.scrollHeight > box.clientHeight && /auto|scroll/.test(getComputedStyle(box).overflowY))) box = box.parentElement;
            (box ?? document.scrollingElement)?.scrollBy(0, -24);
          });
        },
      ],
      ["settings-ai-models", (p) => p.goto(`${APP}/settings/ai`).then(() => p.waitForSelector('[data-provider="anthropic"] .badge-live', { timeout: 20000 }))],
      ["settings-connect-ai", (p) => p.goto(`${APP}/settings/connect`).then(() => p.waitForSelector('[data-mcp-card] [data-mcp-endpoint]', { timeout: 20000 }))],
      ["settings-team", (p) => p.goto(`${APP}/settings/team`).then(() => p.waitForSelector('[data-invitation="priya.shah@example.com"]', { timeout: 20000 }))],
    ];
    const settle = async (p, width = 1440, height = 900) => {
      await p.mouse.move(width - 4, height - 4);
      await p.waitForFunction(() => !document.querySelector("[data-toast]"), null, { timeout: 10000 }).catch(() => undefined);
      await p.waitForFunction(() => [...document.images].every((i) => i.complete), null, { timeout: 10000 }).catch(() => undefined);
      await p.waitForTimeout(500);
    };

    await check(10, "The v2 screens of Dock and Ledger, light and dark at 1440×900: saved, contrast and names scanned", async () => {
      for (const st of stacks) {
        for (const scheme of ["light", "dark"]) {
          const ctx = await context(st, { scheme });
          const p = await ctx.newPage();
          page = p;
          APP = st.studio.url;
          const errors = watchConsole(p);
          try {
            for (const [label, open] of SCREENS) {
              const id = `${st.name}-${label}-${scheme}`;
              try {
                await open(p, st);
                await settle(p);
                await p.screenshot({ path: join(AUDIT, `${id}.png`) });
                count++;
                for (const f of await contrastScan(p)) {
                  const key = `${f.where} ${f.fg} on ${f.bg}`;
                  const seen = contrast.get(key) ?? { ...f, screens: [] };
                  seen.screens.push(id);
                  contrast.set(key, seen);
                }
                for (const u of await nameScan(p)) unnamed.set(u, [...(unnamed.get(u) ?? []), id]);
              } catch (err) {
                problems.push(`${id}: ${err instanceof Error ? err.message.split("\n")[0] : err}`);
                await p.screenshot({ path: join(AUDIT, `fail-${id}.png`) }).catch(() => undefined);
              }
            }
            if (errors.length) problems.push(`console ${st.name}-${scheme}: ${errors.slice(0, 3).join(" | ")}`);
          } finally {
            await ctx.close();
          }
        }
      }
      writeFileSync(join(AUDIT, "contrast.json"), JSON.stringify([...contrast.values()], null, 2));
      writeFileSync(join(AUDIT, "names.json"), JSON.stringify(Object.fromEntries(unnamed), null, 2));
      expect(problems.length === 0, `${problems.length} problems: ${problems.slice(0, 4).join(" | ")}`);
      return `${count} screenshots in ${AUDIT}`;
    });

    const dock = stacks[0];
    await check(10, "At 390 wide: a new chat, the chat's browser, Media and Connect external AI fit, with nothing scrolling sideways", async () => {
      const seen = [];
      for (const scheme of ["light", "dark"]) {
        const ctx = await context(dock, { width: 390, height: 844, scheme });
        const p = await ctx.newPage();
        page = p;
        APP = dock.studio.url;
        try {
          for (const [label, open] of SCREENS.filter(([l]) => ["new-chat", "media", "settings-connect-ai"].includes(l)).concat([
            [
              "chat-browser",
              async (q, st) => {
                await q.goto(`${APP}${st.thread}`);
                await q.locator(".split-switch [role=radio]", { hasText: "Canvas" }).click();
                await q.waitForSelector('[data-browser="browser"] [data-canvas-state="ready"]', { timeout: 30000 });
              },
            ],
          ])) {
            await open(p, dock);
            await settle(p, 390, 844);
            await p.screenshot({ path: join(AUDIT, `dock-${label}-${scheme}-390.png`) });
            const wide = await p.evaluate(() => document.documentElement.scrollWidth);
            expect(wide <= 390, `${label} (${scheme}) is ${wide}px wide`);
            for (const f of await contrastScan(p)) {
              const key = `${f.where} ${f.fg} on ${f.bg}`;
              const had = contrast.get(key) ?? { ...f, screens: [] };
              had.screens.push(`dock-${label}-${scheme}-390`);
              contrast.set(key, had);
            }
            seen.push(`${label}-${scheme}`);
            count++;
          }
        } finally {
          await ctx.close();
        }
      }
      return `${seen.length} screens at 390 in ${AUDIT}`;
    });

    await check(10, "Contrast: every visible text node meets WCAG AA (4.5:1, large text 3:1) on every screen, both themes", async () => {
      const list = [...contrast.values()];
      expect(list.length === 0, `${list.length} failing styles, e.g. ${list.slice(0, 4).map((f) => `"${f.text}" ${f.where} ${f.ratio}:1 (${f.fg} on ${f.bg}) in ${f.screens[0]}`).join(" | ")}`);
      return `${count} screens scanned`;
    });

    await check(10, "Names: no icon-only button, link, field, tab or menu item without an accessible name", async () => {
      const list = [...unnamed.keys()];
      expect(list.length === 0, `${list.length} unnamed: ${list.slice(0, 4).join(" | ")}`);
      return `${count} screens scanned`;
    });

    // The images, before the keyboard runs publish Dock's drafts.
    if (IMAGES)
      await check(10, "The template's images: preview.png and the v2 screenshots, light and dark", async () => {
        const ledger = stacks[1];
        const take = async (st, scheme, file, open, { studioHost = false, scale = 1 } = {}) => {
          // At the example address Studio keeps what this browser stored for it (chats, the model).
          const local = st.state.origins.find((o) => o.origin === new URL(st.studio.url).origin);
          const state = studioHost && local ? { ...st.state, origins: [...st.state.origins, { ...local, origin: "https://studio.example.com" }] } : st.state;
          const ctx = await context(st, { scheme, scale, state });
          // Connect external AI shows Studio's own address: an example one, answered by the local Studio.
          if (studioHost) await ctx.route("https://studio.example.com/**", forward(st.studio.url));
          const p = await ctx.newPage();
          page = p;
          APP = studioHost ? "https://studio.example.com" : st.studio.url;
          try {
            await open(p, st);
            await settle(p);
            await p.screenshot({ path: join(IMAGES, file) });
          } catch (err) {
            await p.screenshot({ path: join(AUDIT, `fail-image-${file.replace(/\W+/g, "-")}.png`) }).catch(() => undefined);
            throw new Error(`${file}: ${err instanceof Error ? err.message.split("\n")[0] : err}`);
          } finally {
            await ctx.close();
          }
        };
        const by = Object.fromEntries(SCREENS);
        // The catalog's preview is 1200×750: the 1440×900 layout, drawn at 5/6 scale.
        await take(dock, "light", "preview.png", by["chat-preview"], { scale: 1200 / 1440 });
        const shots = [
          [dock, "light", "new-chat"],
          [dock, "light", "chat-preview"],
          [dock, "light", "media"],
          [dock, "light", "settings-search-ai"],
          [dock, "light", "settings-ai-models"],
          [dock, "light", "settings-connect-ai"],
          [dock, "light", "settings-team"],
          [dock, "dark", "new-chat"],
          [ledger, "dark", "chat-preview"],
          [dock, "dark", "media"],
          [dock, "dark", "settings-search-ai"],
          [dock, "dark", "settings-connect-ai"],
        ];
        for (const [st, scheme, label] of shots) await take(st, scheme, `screenshots/${label}${scheme === "dark" ? "-dark" : ""}.png`, by[label], { studioHost: label === "settings-connect-ai" });
        return `preview.png and ${shots.length} screenshots in ${IMAGES}`;
      });

    // Keyboard-only runs, each with a visible focus ring and no trap.
    const keyboard = async (width, fn) => {
      const ctx = await context(dock, { width });
      page = await ctx.newPage();
      APP = dock.studio.url;
      try {
        return await fn(page);
      } catch (err) {
        await page.screenshot({ path: join(AUDIT, `fail-keyboard-${Date.now()}.png`) }).catch(() => undefined);
        throw err;
      } finally {
        await ctx.close();
      }
    };
    /** Presses Tab (or Shift+Tab) until the focused element matches, checking the ring there. */
    const tabTo = async (p, selector, { back = false, max = 80 } = {}) => {
      for (let i = 0; i < max; i++) {
        if (await p.evaluate((sel) => document.activeElement?.matches(sel) ?? false, selector)) {
          const f = await focusState(p);
          expect(f.ring, `no visible focus ring on ${selector}`);
          return i;
        }
        await p.keyboard.press(back ? "Shift+Tab" : "Tab");
      }
      throw new Error(`Tab never reached ${selector}`);
    };
    const focused = (p, selector) => p.evaluate((sel) => document.activeElement?.matches(sel) ?? false, selector);
    /** Tabs `n` times one way, every stop inside `box` with a ring: a dialog keeps the keyboard. */
    const trapped = async (p, box, n = 24) => {
      for (let i = 0; i < n; i++) {
        await p.keyboard.press(i < n * 0.66 ? "Tab" : "Shift+Tab");
        const inside = await p.evaluate((sel) => Boolean(document.activeElement?.closest(sel)), box);
        expect(inside, `Tab ${i + 1} left ${box}`);
        const f = await focusState(p);
        expect(f.ring, `no focus ring on Tab ${i + 1} (${f.label})`);
      }
    };
    /** Every Tab stop of the page, each with a ring, until focus comes round again (past the end, Tab starts at the top). */
    const walk = async (p, max = 160) => {
      const seen = [];
      for (let i = 0; i < max; i++) {
        await p.keyboard.press("Tab");
        const f = await focusState(p);
        if (f.tag === "body") continue;
        const key = `${f.tag} ${f.label} ${f.data}`;
        if (seen[0] === key) return seen;
        expect(f.ring, `no focus ring on ${key}`);
        seen.push(key);
      }
      throw new Error(`Tab never came round again: a trap after ${seen.at(-1)}`);
    };

    await check(10, "Keyboard: the shell from the top (sidebar, New chat, Media, Settings, the composer) with a ring on every stop", async () =>
      keyboard(1440, async (p) => {
        await p.goto(`${APP}/`);
        await p.waitForSelector('[data-page="home"] .intents.shown');
        const stops = await walk(p);
        for (const want of ["data-new-chat", 'data-nav', "data-prompt", "data-intent"]) expect(stops.some((k) => k.includes(want)), `no Tab stop with ${want}: ${stops.join(" → ")}`);
        await p.goto(`${APP}/`);
        await p.waitForSelector('[data-page="home"] .intents.shown');
        await tabTo(p, '[data-nav="media"]');
        await p.keyboard.press("Enter");
        await p.waitForSelector('[data-page="media"]');
        await tabTo(p, '[data-nav="settings"]');
        await p.keyboard.press("Enter");
        await p.waitForSelector('[data-page="settings"]');
        await tabTo(p, '[data-settings-tab="connect"]');
        await p.keyboard.press("Enter");
        await p.waitForSelector("[data-mcp-card]");
        await tabTo(p, "[data-mcp-copy]");
        return `${stops.length} stops from the top; Media, Settings and Connect external AI by Enter`;
      }),
    );

    await check(10, "Keyboard: composer → Send starts a chat", async () =>
      keyboard(1440, async (p) => {
        await p.goto(`${APP}/`);
        await p.waitForSelector('[data-page="home"] .intents.shown');
        await tabTo(p, "[data-prompt]");
        await p.keyboard.type("Show me the home page");
        const n = await tabTo(p, "[data-send]");
        await p.keyboard.press("Enter");
        await p.waitForURL(/\/chat\/t[a-z0-9]+$/, { timeout: 15000 });
        await p.waitForSelector('[data-chat][data-chat-status="idle"] [data-msg="assistant"]', { timeout: 30000 });
        return `prompt, then ${n} Tab to Send, Enter → ${new URL(p.url()).pathname}`;
      }),
    );

    await check(10, "Keyboard: the browser's chrome (Back, the address bar, the viewport, Changes, Publish) and the Publish dialog's trap", async () =>
      keyboard(1440, async (p) => {
        await p.goto(`${APP}${dock.thread}`);
        await p.waitForSelector('[data-browser="browser"] [data-canvas-state="ready"]', { timeout: 30000 });
        await tabTo(p, "[data-address]");
        expect(await focused(p, "[data-address]"), "the address bar did not take the focus");
        const was = await p.getAttribute("[data-address]", "data-address");
        await p.keyboard.type("/nowhere");
        await p.keyboard.press("Escape");
        expect((await p.inputValue("[data-address]")) === was, "Esc did not put the address back");
        // The viewport: one button, its menu focused on open; Enter picks; focus comes back.
        await tabTo(p, "[data-device-menu]");
        await p.keyboard.press("Enter");
        await p.waitForSelector('[data-device="desktop"]');
        expect(await focused(p, '[data-device="desktop"]'), "the viewport menu did not focus its first item");
        await tabTo(p, '[data-device="mobile"]');
        await p.keyboard.press("Enter");
        await p.waitForSelector('[data-device-frame="mobile"]');
        await tabTo(p, "[data-device-menu]", { back: true });
        await p.keyboard.press("Enter");
        await p.waitForSelector('[data-device="desktop"]');
        await p.keyboard.press("Enter");
        await p.waitForSelector('[data-device-frame="desktop"]');
        // The tabs are the row above the address.
        await tabTo(p, '[data-browser-view="changes"]', { back: true });
        await p.keyboard.press("Enter");
        await p.waitForSelector("[data-changes]");
        await tabTo(p, "[data-publish-pill]");
        await p.keyboard.press("Enter");
        await p.waitForSelector("[data-publish-list]");
        await trapped(p, ".modal");
        await p.keyboard.press("Escape");
        await p.waitForSelector("[data-publish-list]", { state: "detached" });
        expect(await focused(p, "[data-publish-pill]"), "focus did not return to the Publish pill");
        return "page list (filter focused, Esc → address), Mobile and back, Changes, Publish: trapped for 24 Tabs, Esc → the pill";
      }),
    );

    await check(10, "Keyboard: the Approval Card's Cancel and Approve", async () =>
      keyboard(1440, async (p) => {
        await p.goto(`${APP}${dock.thread}`);
        await p.waitForSelector("[data-chat]");
        await tabTo(p, "[data-prompt]");
        await p.keyboard.type("Publish the changes");
        await p.keyboard.press("Enter");
        await p.waitForSelector("[data-approval]", { timeout: 20000 });
        // The card is above the composer: Shift+Tab goes up to it.
        await tabTo(p, "[data-decline]", { back: true });
        await p.keyboard.press("Enter");
        await p.waitForSelector("[data-approval]", { state: "detached", timeout: 10000 });
        await p.waitForSelector('[data-chat][data-chat-status="idle"]', { timeout: 30000 });
        await tabTo(p, "[data-prompt]", { back: true });
        await p.keyboard.type("Publish the changes");
        await p.keyboard.press("Enter");
        await p.waitForSelector("[data-approval]", { timeout: 20000 });
        await tabTo(p, "[data-approve]", { back: true });
        await p.keyboard.press("Enter");
        await p.waitForSelector('[data-tool="publish_entries"][data-tool-status="done"]', { timeout: 20000 });
        return "Cancel, then Approve → published";
      }),
    );

    await check(10, "Keyboard: Media (a card's actions on focus, Inspect, the alt field focused, the trap, Esc back to the card)", async () =>
      keyboard(1440, async (p) => {
        await p.goto(`${APP}/media`);
        await p.waitForSelector('[data-asset="harbour-dusk.webp"]');
        await tabTo(p, '[data-asset="harbour-dusk.webp"] [data-asset-open]');
        await p.keyboard.press("Tab");
        expect(await focused(p, '[data-asset="harbour-dusk.webp"] [data-asset-use]'), "Tab does not reach Use in chat");
        await p.waitForTimeout(300);
        const shown = await p.locator('[data-asset="harbour-dusk.webp"] .media-actions').evaluate((el) => getComputedStyle(el).opacity);
        expect(Number(shown) > 0.9, `the card's actions are hidden from the keyboard (opacity ${shown})`);
        await tabTo(p, '[data-asset="harbour-dusk.webp"] [data-asset-inspect]');
        await p.keyboard.press("Enter");
        await p.waitForSelector("[data-asset-inspector]");
        expect(await focused(p, "[data-asset-alt]"), "Inspect did not focus the alt text");
        await trapped(p, ".modal");
        await p.keyboard.press("Escape");
        await p.waitForSelector("[data-asset-inspector]", { state: "detached" });
        expect(await focused(p, '[data-asset="harbour-dusk.webp"] [data-asset-inspect]'), "focus did not return to Inspect");
        return "Use in chat on focus, Inspect → alt focused, trapped, Esc → Inspect";
      }),
    );

    await check(10, "Keyboard: the key modal keeps focus inside, closes on Esc and gives focus back", async () =>
      keyboard(1440, async (p) => {
        await p.goto(`${APP}/`);
        await p.evaluate(() => localStorage.removeItem("overtcms.studio.ai.keys"));
        await p.goto(`${APP}/`);
        await p.waitForSelector("[data-connect-ai]");
        await tabTo(p, "[data-connect-ai]");
        await p.keyboard.press("Enter");
        await p.waitForSelector("[data-key-modal]");
        expect(await p.evaluate(() => Boolean(document.activeElement?.closest(".modal"))), "focus did not move into the modal");
        await trapped(p, ".modal");
        // On a "?" its help text is open: the first Esc hides that (WCAG 1.4.13), the next closes the dialog.
        if (await p.evaluate(() => Boolean(document.activeElement?.matches(".helptip.on")))) {
          await p.keyboard.press("Escape");
          await p.waitForSelector(".helptip.on", { state: "detached" });
          expect(await p.isVisible("[data-key-modal]"), "Esc on a help text closed the dialog too");
        }
        await p.keyboard.press("Escape");
        await p.waitForSelector("[data-key-modal]", { state: "detached" });
        expect(await focused(p, "[data-connect-ai]"), "focus did not return to Connect AI key");
        return "trapped for 24 Tabs, Esc closed it, focus back on Connect AI key";
      }),
    );

    await check(10, "Keyboard: ⌘K opens focused, Esc gives focus back, “media” Enter goes to Media", async () =>
      keyboard(1440, async (p) => {
        await p.goto(`${APP}/`);
        await p.waitForSelector('[data-page="home"] .intents.shown');
        await tabTo(p, "[data-new-chat]");
        await p.keyboard.press("ControlOrMeta+k");
        await p.waitForSelector("[data-command]");
        expect(await focused(p, ".command-input"), "the palette's search is not focused");
        expect((await focusState(p)).ring, "no focus ring on the palette's search");
        await p.keyboard.press("Escape");
        await p.waitForSelector("[data-command]", { state: "detached" });
        expect(await focused(p, "[data-new-chat]"), "focus did not return after the palette");
        await p.keyboard.press("ControlOrMeta+k");
        await p.keyboard.type("media");
        await p.keyboard.press("ArrowDown");
        await p.keyboard.press("ArrowUp");
        await p.keyboard.press("Enter");
        await p.waitForSelector("[data-command]", { state: "detached" });
        await p.waitForSelector('[data-page="media"]', { timeout: 10000 });
        return "Esc → focus back; “media” ↓↑ Enter → Media";
      }),
    );

    await check(10, "Reduced motion: transitions and animations are off", async () => {
      const durations = (p) =>
        p.evaluate(() =>
          [...document.querySelectorAll(".btn, .nav-row, .input, .composer, .intent, .media-thumb, .media-actions")].slice(0, 30).map((el) => {
            const cs = getComputedStyle(el);
            return Math.max(...`${cs.transitionDuration},${cs.animationDuration}`.split(",").map((d) => parseFloat(d) * (d.trim().endsWith("ms") ? 1 : 1000)));
          }),
        );
      const measure = async (reducedMotion) => {
        const ctx = await context(dock, { reducedMotion });
        const p = await ctx.newPage();
        try {
          await p.goto(`${dock.studio.url}/media`);
          await p.waitForSelector("[data-asset]");
          const media = await durations(p);
          await p.goto(`${dock.studio.url}/`);
          await p.waitForSelector('[data-page="home"] .intents.shown');
          return [...media, ...(await durations(p))];
        } finally {
          await ctx.close();
        }
      };
      const reduced = await measure("reduce");
      const full = await measure("no-preference");
      expect(reduced.length > 5 && reduced.every((d) => d <= 0.01), `durations with reduced motion: ${reduced.slice(0, 6).join(", ")} ms`);
      expect(full.some((d) => d >= 100), "nothing moves without reduced motion either");
      return `${reduced.length} elements: ${Math.max(...full)} ms → ${Math.max(...reduced)} ms`;
    });

  } finally {
    for (const st of stacks) {
      await stop(st.studio.child);
      await stop(st.core.child);
      await st.site.close();
    }
    await llm.close();
  }
}

// 11. Languages: Dock's Core in English, then in English and French ------------------------------

/** Dock's Core with one language, then two: the address row's language switch, French in the preview, a page with no French version, a translate_entry demo turn and the French page published. */
async function languagesSuite(browser) {
  suite = "languages";
  console.log("Languages: starting Core, Dock's site and Studio…");
  const core = await startCore("languages", PORTS.langCore, { template: "dock", siteName: "Dock", baseUrl: `http://localhost:${PORTS.langSite}` });
  const site = staticServer(PORTS.langSite);
  site.root = await buildSite("dock", core.url, "languages-site");
  await site.listen();
  const studio = await startStudio("languages", PORTS.langStudio, core.url);
  APP = studio.url;
  mkdirSync(join(SHOTS, "languages"), { recursive: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: "light", deviceScaleFactor: 1 });
  page = await context.newPage();
  const consoleErrors = watchConsole(page);
  // A singleton read per language would answer 404 for every language without its own settings.
  const perLocale = [];
  page.on("request", (r) => {
    const u = new URL(r.url());
    if (/\/admin-api\/v1\/sites\/[^/]+\/singletons\//.test(u.pathname) && u.searchParams.has("locale")) perLocale.push(`${u.pathname}${u.search}`);
  });
  const canvas = () => page.frameLocator("[data-browser] .canvas-frame");
  const canvasLang = () => canvas().locator("html").getAttribute("lang");
  const waitLang = async (lang) => {
    for (let i = 0; i < 60; i++) {
      if ((await canvasLang().catch(() => null)) === lang) return;
      await sleep(250);
    }
    throw new Error(`the page's lang is ${await canvasLang().catch(() => "?")}, not ${lang}`);
  };
  const pickLanguage = async (code) => {
    await page.click("[data-language-switch]");
    await page.click(`[role="option"][data-value="${code}"]`);
    await page.waitForSelector(`[data-language-switch="${code}"]`, { timeout: 10000 });
  };
  // The pages a new tab offers (in the language shown), then the tab closed again.
  const routeOptions = async () => {
    await page.click("[data-new-canvas]");
    await page.waitForSelector("[data-new-tab]");
    const routes = await page.locator("[data-new-tab-page]").evaluateAll((els) => els.map((e) => e.dataset.newTabPage));
    await page.locator(".canvas-tab").last().hover();
    await page.locator("[data-close-canvas]").last().click();
    await page.waitForSelector("[data-new-tab]", { state: "detached" });
    return routes;
  };
  const frenchHome = async () => {
    const r = await admin(`${SITE_API}/collections/pages/entries?locale=fr`);
    return (r.entries ?? r.items ?? []).find((e) => e.translationGroupId === HOME_ID);
  };

  try {
    await check(11, "One language: no language switch in the browser's address row, none on the page", async () => {
      await setupOwner(core);
      await page.waitForSelector("[data-sidebar] [data-site-switcher=default]", { timeout: 30000 });
      await demoChat(page, "Show me the Home page");
      await page.waitForSelector('[data-browser="browser"] [data-canvas-state="ready"]', { timeout: 30000 });
      await page.waitForSelector('[data-address="/"]');
      await canvas().locator("[data-block]").first().waitFor({ timeout: 20000 });
      await waitLang("en");
      expect((await page.locator("[data-language-switch]").count()) === 0, "a one-language site shows the language switch");
      expect((await canvas().locator(".dock-lang").count()) === 0, "the page shows the site's language button");
      return "no switch, no .dock-lang, lang en";
    });

    await check(11, "Two languages: a translate_entry demo turn drafts Home in French, in Home's group, and the browser shows it at /fr", async () => {
      await adminSend("PATCH", SITE_API, { locales: ["en", "fr"] });
      await demoChat(page, "Translate Home into French");
      await page.waitForSelector('[data-tool="translate_entry"][data-tool-status="done"]', { state: "attached", timeout: 30000 });
      const fr = await frenchHome();
      expect(fr?.locale === "fr" && fr.status === "draft", `Core's French Home: ${JSON.stringify(fr ?? null).slice(0, 160)}`);
      await page.waitForSelector('[data-address="/fr"]', { timeout: 20000 });
      await page.waitForSelector('[data-language-switch="fr"]');
      await canvas().locator(".dock-lang").first().waitFor({ timeout: 20000 });
      await waitLang("fr");
      expect((await page.locator("[data-translation-missing]").count()) === 0, "the French Home shows the missing state");
      await shot("languages/french-home");
      return `French Home "${fr.slug}" (draft, group Home) at /fr, lang fr, the site's language button on the page`;
    });

    await check(11, "The language switch: English Home and back; Projects (no French version) shows the quiet state, and Translate puts the request in the composer", async () => {
      await pickLanguage("en");
      await page.waitForSelector('[data-address="/"]', { timeout: 10000 });
      await waitLang("en");
      const english = await routeOptions();
      expect(english.includes("/projects") && !english.some((r) => r.startsWith("/fr")), `English routes: ${english.join(", ")}`);
      await page.fill("[data-address]", "/projects");
      await page.press("[data-address]", "Enter");
      await page.waitForSelector('[data-address="/projects"]', { timeout: 10000 });
      await pickLanguage("fr");
      await page.waitForSelector('[data-translation-missing="fr"]', { timeout: 10000 });
      const text = (await page.locator("[data-translation-missing]").innerText()).replace(/\s+/g, " ");
      expect(text.includes("No French version of Projects yet"), `the state says ${text}`);
      expect((await page.getAttribute("[data-address]", "data-address")) === "/projects", "the address moved");
      await shot("languages/missing-translation");
      const french = await routeOptions();
      expect(french.includes("/fr") && !french.includes("/projects"), `French routes: ${french.join(", ")}`);
      await page.click('[data-translate-ask="fr"]');
      await page.waitForFunction(() => document.querySelector("[data-prompt]")?.value === "Translate Projects into French", null, { timeout: 5000 });
      expect(await page.waitForFunction(() => document.activeElement?.matches("[data-prompt]"), null, { timeout: 3000 }).then(() => true, () => false), "the composer is not focused");
      await page.fill("[data-prompt]", "");
      await page.click('[data-translation-home="fr"]');
      await page.waitForSelector('[data-address="/fr"]', { timeout: 10000 });
      await page.waitForSelector("[data-translation-missing]", { state: "detached" });
      await waitLang("fr");
      return `English ${english.length} routes, French ${french.length}; "${text.slice(0, 60)}"; Translate → composer; French home`;
    });

    await check(11, "Publishing the French Home: FR on its row in Changes and in the Publish dialog; Publish live publishes it in Core", async () => {
      const fr = await frenchHome();
      await page.click('[data-browser-view="changes"]');
      await page.waitForSelector(`[data-changes] [data-diff-entry="${fr.id}"] [data-locale-tag="fr"]`, { timeout: 10000 });
      expect((await page.locator(`[data-changes] [data-diff-entry="${fr.id}"] [data-locale-tag="fr"]`).innerText()) === "FR", "the Changes row's tag is not FR");
      await page.click('[data-browser-view="browser"]');
      await page.click('[data-publish-pill="drafts"]');
      await page.waitForSelector(".modal [data-confirm-publish]");
      await page.waitForSelector('.modal [data-locale-tag="fr"]');
      expect((await page.locator(".modal [data-locale-tag]").count()) === 1, "more than one row is tagged");
      await page.waitForTimeout(400);
      await shot("languages/publish-dialog");
      await page.click(".modal [data-confirm-publish]");
      await page.waitForSelector("[data-publish-result]", { timeout: 30000 });
      const ok = await page.getAttribute("[data-publish-result]", "data-publish-result");
      expect(ok === "ok", `publishing ended ${ok}`);
      await page.keyboard.press("Escape");
      const after = await frenchHome();
      expect(after?.status === "published", `Core's French Home is ${after?.status}`);
      // Nothing left to publish; the pill waits on the site's build (not rebuilt here) or says Live.
      await page.waitForSelector('[data-publish-pill="publishing"], [data-publish-pill="live"]', { timeout: 10000 });
      return `French Home ${after.id.slice(-6)} published`;
    });

    await check(11, "No console errors, and no singleton read per language (French has no settings or profile of its own)", async () => {
      expect(perLocale.length === 0, `per-language singleton reads: ${perLocale.slice(0, 3).join(", ")}`);
      expect(consoleErrors.length === 0, `console: ${consoleErrors.slice(0, 3).join(" | ")}`);
      return "clean";
    });
  } finally {
    await context.close();
    await stop(studio.child);
    await stop(core.child);
    await site.close();
  }
}

// The run ----------------------------------------------------------------------------------------

async function main() {
  mkdirSync(OUT, { recursive: true });
  for (const f of readdirSync(OUT)) if (/^fail-.*\.png$/.test(f)) rmSync(join(OUT, f));
  mkdirSync(SHOTS, { recursive: true });
  if (SUITES.has("settings")) {
    mkdirSync(join(SHOTS, "settings"), { recursive: true });
    mkdirSync(TOUR, { recursive: true });
  }
  rmSync(join(OUT, "results.json"), { force: true });

  // Studio is built into the output folder, never into dist/ (a running Studio may serve that),
  // and previewed beside any other preview of it (--bypass-lock).
  studioDist = join(OUT, "studio-dist");
  console.log("Building Studio…");
  await run(process.execPath, [join(STUDIO, "node_modules/vite/bin/vite.js"), "build", "--outDir", studioDist, "--emptyOutDir"], { log: "studio-build.log" });

  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  try {
    console.log("Acceptance:");
    if (SUITES.has("shell") || SUITES.has("xss")) await shellSuite(browser);
    if (SUITES.has("empty") || SUITES.has("auth")) await emptySuite(browser);
    if (SUITES.has("settings")) await settingsSuite(browser);
    if (SUITES.has("ai")) await aiSuite(browser);
    if (SUITES.has("audit")) await auditSuite(browser);
    if (SUITES.has("languages")) await languagesSuite(browser);
  } finally {
    await browser.close();
  }
}

let exitCode = 0;
try {
  await main();
} catch (err) {
  console.error(err instanceof Error ? err.stack : err);
  exitCode = 1;
} finally {
  await stopAll();
}
writeFileSync(join(OUT, "results.json"), JSON.stringify(results, null, 2));
writeFileSync(join(OUT, "writes.ndjson"), writes.join("\n") + "\n");
const failed = results.filter((r) => !r.ok);
const groups = [...new Set(results.map((r) => r.n))].sort((a, b) => a - b);
console.log(`\n${groups.map((n) => `${n}: ${results.filter((r) => r.n === n).every((r) => r.ok) ? "pass" : "FAIL"}`).join("  ")}`);
console.log(`${results.length - failed.length}/${results.length} checks passed. Screenshots in ${SHOTS}`);
process.exit(failed.length || exitCode ? 1 : 0);
