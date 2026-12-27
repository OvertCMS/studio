/**
 * Local dev/preview Workspace API + Hardened Static Preview Server middleware for Vite.
 *
 * Mirrors the exact REST contract and static-site security confinement of OvertCMS Studio Desktop:
 * - Writes strictly confined to static site files under `src/` and `public/` (config files immutable)
 * - Strict extension allowlist & file/workspace size quotas
 * - Pre-write static source scanner blocking Node system imports, shell execution, and SSR escapes
 * - Scrubbed minimal environment for `astro build` (never leaks host `process.env` secrets)
 * - Single-flight build lock, 45s timeout, and post-build static-only output verifier
 * - SSRF-safe `web_fetch` blocking private/loopback/link-local/metadata IPs & redirects
 */
import { execFile, execFileSync } from "node:child_process";
import dns from "node:dns/promises";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import net from "node:net";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, normalize, relative, resolve, sep } from "node:path";
import { deflateRawSync } from "node:zlib";
import type { Plugin } from "vite";
import { ALLOWED_DOC_EXT, ALLOWED_PUBLIC_EXT, ALLOWED_SRC_EXT } from "../src/lib/workspaceRules";

const IGNORED_DIRS = new Set([".git", "node_modules", ".astro", "dist", ".preview-dist", ".next"]);
const MAX_FILE_BYTES = 256 * 1024;
const MAX_WORKSPACE_FILES = 300;
const MAX_WORKSPACE_BYTES = 10 * 1024 * 1024;
const MAX_OUTPUT_FILES = 500;
const MAX_OUTPUT_BYTES = 25 * 1024 * 1024;
const BUILD_TIMEOUT_MS = 45_000;
const MAX_SEARCH_HITS = 80;
const MAX_READ_LINES = 600;
const MAX_WEB_FETCH_CHARS = 16_000;
const MAX_WEB_FETCH_BYTES = 1024 * 1024;
const MAX_WEB_FETCH_REDIRECTS = 3;

const ALLOWED_OUTPUT_EXT = new Set([".html", ".css", ".js", ".mjs", ".json", ".xml", ".txt", ".md", ".svg", ".png", ".jpg", ".jpeg", ".webp", ".avif", ".gif", ".ico", ".woff2", ".woff", ".ttf", ".otf", ".mp4", ".webm", ".mp3", ".ogg", ".wav", ".pdf", ".webmanifest", ".map"]);
const SCANNED_CODE_EXT = new Set([".astro", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".svelte", ".vue", ".mdx", ".html"]);

// The same rules as the desktop app's (`forbidden_rules` in src-tauri/src/server/workspace.rs).
const GAP = String.raw`(?:\s|/\*[\s\S]*?\*/|//[^\n]*\n)*`;
const NODE_MODULES = "child_process|fs|net|dgram|tls|dns|http|https|http2|os|vm|worker_threads|cluster|inspector|module|v8|process|perf_hooks|async_hooks|readline|repl|tty|zlib|crypto|diagnostics_channel";
// Each way a module is named: `… from "x"`, `import "x"`, `import("x")`, `require("x")`.
const NAMED = String.raw`(?:\bfrom${GAP}|\bimport${GAP}(?:\(${GAP})?|\brequire${GAP}\(${GAP})`;
// `import(` as code, not the word before a parenthesis in a page's text.
const CALL = String.raw`(?:\bimport(?:/\*[\s\S]*?\*/)*\(|(?:[=(,;:{&|?!]|=>|\b(?:await|return|void|yield)\b)${GAP}import${GAP}\()${GAP}`;
const TICK = "`";

const FORBIDDEN_SOURCE_RULES: Array<{ name: string; re: RegExp }> = [
  { name: "node system module", re: new RegExp(String.raw`${NAMED}["'${TICK}]\s*(?:(?:node:\s*)?(?:${NODE_MODULES})(?:/[\w/]+)?|node:(?:wasi|sea|test|sqlite)[\w/]*)\s*["'${TICK}]`, "i") },
  { name: "hidden import", re: new RegExp(String.raw`${NAMED}(?:"[^"\n]*\\[^"\n]*"|'[^'\n]*\\[^'\n]*')`) },
  { name: "computed import", re: new RegExp(String.raw`\bimport${GAP}\(${GAP}(?:"[^"\n]*"${GAP}[^\s,)/]|'[^'\n]*'${GAP}[^\s,)/]|${TICK}[^${TICK}]*[$\\][^${TICK}]*${TICK}|${TICK}[^${TICK}]*${TICK}${GAP}[^\s,)/])`) },
  { name: "computed import", re: new RegExp(String.raw`${CALL}[^\s"'${TICK}/)]|\bimport\s*\([^()\n]*\)\s*\.\s*then\b`) },
  { name: "dynamic require", re: /\brequire\s*\(/ },
  { name: "shell execution", re: /\b(?:execSync|execFileSync|spawnSync|execFile|child_process)\b/ },
  { name: "process internals", re: /\bprocess\s*(?:\?\s*)?\.\s*(?:binding|dlopen|mainModule|kill|exit|chdir|abort|umask|setuid|setgid|_linkedBinding)\b/ },
  { name: "process internals", re: /\bgetBuiltinModule\b|\bprocess\s*(?:\?\s*\.\s*)?\[/ },
  // Under another name, or taken apart: what is done with it then no longer says `process`.
  { name: "process internals", re: /\b(?:const|let|var)\s+[\w$]+\s*(?::[^=;\n]+)?=\s*\(*\s*process\s*(?:[;,)!\n]|as\b|$)|[\w$\])]\s*=\s*\(*\s*process\s*(?:;|!|as\b)/ },
  { name: "process internals", re: /\{[^{}]*(?:\[|\.\.\.|\b(?:binding|dlopen|mainModule|kill|exit|chdir|abort|umask|setuid|setgid|_linkedBinding)\b)[^{}]*\}\s*=\s*\(*\s*process\b/ },
  { name: "hidden name", re: /[\w$)\]]\[\s*(?:"[^"\n]*"|'[^'\n]*')\s*\+\s*["'`]/ },
  { name: "global process escape", re: /\b(?:globalThis|global|window)\s*(?:\?\s*\.\s*)?\[\s*["'`]process["'`]\s*\]|\bglobalThis\s*(?:\?\s*)?\.\s*process\b/ },
  { name: "non-node runtime", re: /\b(?:Deno|Bun)\s*\./ },
  { name: "dynamic code eval", re: /\b(?:eval\s*\(|new\s+Function\s*\(|Function\s*\(\s*["'`]|constructor\s*\(\s*["'`])/ },
  { name: "astro ssr prerender disable", re: /\bexport\s+const\s+prerender\s*=\s*false\b/i },
];

// Folders of the computer itself, which no site has at its root: `/logo.svg` and `/src/a.ts` are the site's.
const SYSTEM_PATH = /^(?:file:|[A-Za-z]:[\\/]|\/+(?:@fs|Users|Volumes|Applications|Library|System|private|etc|var|usr|opt|tmp|root|proc)\/)/;
const LOADED = new RegExp(String.raw`(?:\bfrom${GAP}|\bimport${GAP}(?:\(${GAP})?)["'${TICK}]([^"'${TICK}\n]+)["'${TICK}]`, "g");
const GLOB = /\bimport\s*\.\s*meta\s*\.\s*glob\w*\s*(?:<[^()]*>)?\s*\(([^)]*)\)/g;
const GLOB_PATH = /["'`]!?([./][^"'`\n]*)["'`]/g;

/** A file that code in `clean` loads from outside the site's folder, by its path. */
function loadsFromOutside(clean: string, content: string): boolean {
  const outside = (raw: string) => {
    const path = raw.split("?")[0]!;
    if (SYSTEM_PATH.test(path)) return true;
    const relative = path.startsWith(".");
    // How deep in the site it is; a package's own path may not climb at all.
    let depth = relative ? clean.split("/").length - 1 : 0;
    for (const part of path.split("/")) {
      if (part === "" || part === ".") continue;
      if (part !== "..") depth++;
      else if (depth === 0 || !(relative || path.startsWith("/"))) return true;
      else depth--;
    }
    return false;
  };
  return [...content.matchAll(LOADED)].some((m) => outside(m[1]!)) || [...content.matchAll(GLOB)].some((m) => [...m[1]!.matchAll(GLOB_PATH)].some((l) => outside(l[1]!)));
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".pdf": "application/pdf",
  ".webmanifest": "application/manifest+json",
};

function json(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}

function apiErr(res: ServerResponse, status: number, code: string, message: string) {
  json(res, status, { error: { code, message } });
}

async function readBody(req: IncomingMessage, maxBytes = 512 * 1024): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw new Error("Request body too large");
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function safePath(root: string, rel: string): { full: string; clean: string } | { error: string; status: number } {
  const trimmed = (rel ?? "").trim();
  if (!trimmed || trimmed.startsWith("/") || trimmed.startsWith("\\") || trimmed.includes("\0")) {
    return { error: "File path must be a relative path inside the workspace.", status: 400 };
  }
  const clean = normalize(trimmed).replace(/\\/g, "/").replace(/^\.\//, "");
  if (!clean || clean === "." || clean === ".." || clean.startsWith("../")) {
    return { error: "File path cannot escape workspace.", status: 403 };
  }
  for (const seg of clean.split("/")) {
    if (IGNORED_DIRS.has(seg) || seg.startsWith(".")) {
      return { error: `Path "${clean}" is managed or hidden and cannot be accessed.`, status: 403 };
    }
  }
  const full = resolve(root, clean);
  const check = relative(root, full);
  if (!check || check === ".." || check.startsWith(`..${sep}`)) {
    return { error: "File path cannot escape workspace.", status: 403 };
  }
  if (existsSync(full) && lstatSync(full).isSymbolicLink()) {
    return { error: "Symlinks cannot be read or modified.", status: 403 };
  }
  return { full, clean };
}

function validateWritablePath(clean: string): string | null {
  const ext = extname(clean).toLowerCase();
  if (clean.startsWith("docs/")) {
    return ALLOWED_DOC_EXT.has(ext) ? null : `Extension "${ext}" is not permitted in docs/; only Markdown (.md) notes belong there.`;
  }
  if (clean.startsWith("src/")) {
    return ALLOWED_SRC_EXT.has(ext) ? null : `Extension "${ext}" is not permitted in src/ for static sites.`;
  }
  if (clean.startsWith("public/")) {
    return ALLOWED_PUBLIC_EXT.has(ext) ? null : `Extension "${ext}" is not permitted in public/ for static sites.`;
  }
  return `File "${clean}" is locked; Studio can only modify static site files inside src/ and public/ (or local Markdown notes in docs/).`;
}

export function validateSourceCode(clean: string, content: string): string | null {
  const ext = extname(clean).toLowerCase();
  if (!SCANNED_CODE_EXT.has(ext)) return null;
  for (const rule of FORBIDDEN_SOURCE_RULES) {
    if (rule.re.test(content)) {
      return `Blocked ${rule.name} in ${clean}: Studio workspaces are confined to static websites only.`;
    }
  }
  if (loadsFromOutside(clean, content)) return `Blocked import from outside the site in ${clean}: Studio workspaces are confined to static websites only.`;
  return null;
}

function checkQuota(root: string, targetPath: string, incomingBytes: number): string | null {
  const files = walkFiles(root);
  let total = 0;
  let exists = false;
  for (const f of files) {
    if (f.path === targetPath) {
      exists = true;
      continue;
    }
    total += f.bytes;
  }
  if (files.length + (exists ? 0 : 1) > MAX_WORKSPACE_FILES) return `Workspace exceeds maximum of ${MAX_WORKSPACE_FILES} files.`;
  if (total + incomingBytes > MAX_WORKSPACE_BYTES) return "Workspace exceeds 10 MiB total source limit.";
  return null;
}

function verifyStaticOutput(distDir: string): string | null {
  let count = 0;
  let bytes = 0;
  const stack = [distDir];
  while (stack.length) {
    const cur = stack.pop()!;
    for (const ent of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, ent.name);
      if (ent.isSymbolicLink()) return "Build output contains a disallowed symlink.";
      const rel = relative(distDir, full).replace(/\\/g, "/");
      if (ent.isDirectory()) {
        if (rel === "server" || rel.startsWith("server/")) return "Server-side build output is not allowed; only static sites are permitted.";
        stack.push(full);
      } else if (ent.isFile()) {
        count++;
        if (count > MAX_OUTPUT_FILES) return `Build output exceeds ${MAX_OUTPUT_FILES} static files.`;
        bytes += statSync(full).size;
        if (bytes > MAX_OUTPUT_BYTES) return "Build output exceeds 25 MiB static site limit.";
        const ext = extname(rel).toLowerCase();
        if (rel === "_headers" || rel === "_redirects" || rel === ".assetsignore" || rel === "_overtcms-redirects.conf") continue;
        if (!ALLOWED_OUTPUT_EXT.has(ext)) return `Build output contains non-static file "${rel}".`;
      }
    }
  }
  return null;
}

const SCRUBBED_PATH = `${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`;

function git(root: string, args: string[]): string {
  try {
    return execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: SCRUBBED_PATH,
        HOME: "/tmp",
        GIT_AUTHOR_NAME: "OvertCMS Studio",
        GIT_AUTHOR_EMAIL: "studio@overtcms.com",
        GIT_COMMITTER_NAME: "OvertCMS Studio",
        GIT_COMMITTER_EMAIL: "studio@overtcms.com",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    }).trim();
  } catch {
    return "";
  }
}

function ensureGit(root: string) {
  if (existsSync(join(root, ".git"))) return;
  git(root, ["init", "-q"]);
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "studio: initial workspace", "--allow-empty"]);
}

function commitChange(root: string, message: string): { prevCommit: string; commit: string } {
  ensureGit(root);
  const prevCommit = git(root, ["rev-parse", "HEAD"]);
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", message]);
  const commit = git(root, ["rev-parse", "HEAD"]);
  return { prevCommit, commit };
}

function walkFiles(root: string, dir = root): { path: string; bytes: number }[] {
  const out: { path: string; bytes: number }[] = [];
  if (!existsSync(dir)) return out;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop()!;
    for (const ent of readdirSync(cur, { withFileTypes: true })) {
      if (ent.isSymbolicLink() || ent.name.startsWith(".")) continue;
      const full = join(cur, ent.name);
      if (ent.isDirectory()) {
        if (!IGNORED_DIRS.has(ent.name)) stack.push(full);
      } else if (ent.isFile()) {
        const rel = relative(root, full).replace(/\\/g, "/");
        out.push({ path: rel, bytes: statSync(full).size });
      }
    }
  }
  out.sort((a, b) => a.path.localeCompare(b.path));
  return out;
}

const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function buildWorkspaceZip(root: string, folderName: string): Buffer {
  const entries = walkFiles(root);
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const raw = readFileSync(join(root, e.path));
    const compressed = deflateRawSync(raw);
    const nameBuf = Buffer.from(`${folderName}/${e.path}`, "utf8");
    const crc = crc32(raw);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8); // Deflate
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);
    locals.push(local, compressed);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centrals.push(central);

    offset += local.length + compressed.length;
  }
  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, ...centrals, eocd]);
}

function isPrivateIpv4(clean: string): boolean {
  const [a = 0, b = 0, c = 0, d = 0] = clean.split(".").map(Number);
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true; // Multicast / reserved
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  void d;
  return false;
}

function parseIpv6Hextets(ip: string): number[] | null {
  let work = ip.toLowerCase();
  const lastColon = work.lastIndexOf(":");
  if (lastColon !== -1 && work.slice(lastColon + 1).includes(".")) {
    const tail = work.slice(lastColon + 1);
    if (!net.isIPv4(tail)) return null;
    const [a = 0, b = 0, c = 0, d = 0] = tail.split(".").map(Number);
    const hi = ((a << 8) | b).toString(16);
    const lo = ((c << 8) | d).toString(16);
    work = `${work.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = work.split("::");
  if (halves.length > 2) return null;
  const parseGroup = (part: string): number[] | null => {
    if (!part) return [];
    const items = part.split(":");
    const out: number[] = [];
    for (const item of items) {
      if (!/^[0-9a-f]{1,4}$/.test(item)) return null;
      out.push(parseInt(item, 16));
    }
    return out;
  };
  const left = parseGroup(halves[0] ?? "");
  if (!left) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parseGroup(halves[1] ?? "");
  if (!right) return null;
  const zeros = 8 - (left.length + right.length);
  if (zeros < 1) return null;
  return [...left, ...Array<number>(zeros).fill(0), ...right];
}

export function isPrivateIp(ip: string): boolean {
  const clean = ip.trim().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  if (net.isIPv4(clean)) {
    return isPrivateIpv4(clean);
  }
  if (net.isIPv6(clean)) {
    const h = parseIpv6Hextets(clean);
    if (!h) return true;
    const allZeroPrefix = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0;
    if (allZeroPrefix && h[5] === 0 && h[6] === 0 && (h[7] === 0 || h[7] === 1)) {
      return true; // :: or ::1
    }
    if (allZeroPrefix && (h[5] === 0xffff || h[5] === 0)) {
      const v4 = `${(h[6]! >> 8) & 0xff}.${h[6]! & 0xff}.${(h[7]! >> 8) & 0xff}.${h[7]! & 0xff}`;
      return isPrivateIpv4(v4);
    }
    const firstWord = h[0]!;
    if ((firstWord & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
    if ((firstWord & 0xffc0) === 0xfe80) return true; // Link-local fe80::/10
    if ((firstWord & 0xffc0) === 0xfec0) return true; // Deprecated site-local fec0::/10
    if ((firstWord & 0xff00) === 0xff00) return true; // Multicast ff00::/8
    if (h[0] === 0x2001 && h[1] === 0x0db8) return true; // Documentation 2001:db8::/32
    return false;
  }
  return true;
}

function isBlockedHostname(host: string): boolean {
  const clean = host.trim().replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  if (!clean) return true;
  if (clean === "localhost" || clean.endsWith(".localhost") || clean.endsWith(".local") || clean.endsWith(".internal")) return true;
  if (net.isIP(clean)) return isPrivateIp(clean);
  return false;
}

function decodeHtmlEntities(s: string): string {
  return s
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'");
}

function cleanInlineText(raw: string): string {
  return decodeHtmlEntities(raw.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

function extractAttr(tag: string, attr: string): string | null {
  const rx = new RegExp(`\\b${attr}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\`]+))`, "i");
  const m = rx.exec(tag);
  if (!m) return null;
  const val = decodeHtmlEntities(m[1] ?? m[2] ?? m[3] ?? "").trim();
  return val || null;
}

function pushUnique(list: string[], seen: Set<string>, value: string, limit: number) {
  if (list.length >= limit) return;
  const clean = value.trim();
  if (!clean) return;
  const key = clean.toLowerCase();
  if (!seen.has(key)) {
    seen.add(key);
    list.push(clean);
  }
}

function parseGoogleFontsUrl(href: string): string[] {
  try {
    const u = new URL(href);
    const out: string[] = [];
    for (const [k, v] of u.searchParams) {
      if (k === "family") {
        for (const part of v.split("|")) {
          const name = part.split(":")[0]?.trim();
          if (name) out.push(name);
        }
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function extractWebFetchPayload(raw: string, finalUrl: string, status: number, contentType: string) {
  const ct = contentType.toLowerCase();
  let title = "";
  let description = "";
  let text = raw;
  let design: Record<string, unknown> | undefined;

  if (ct.includes("html") || /<(?:!doctype\s+html|html|head|body)\b/i.test(raw.slice(0, 1024))) {
    const tm = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(raw);
    if (tm) title = cleanInlineText(tm[1]!);

    const og: Record<string, string> = {};
    let themeColor: string | undefined;
    for (const m of raw.matchAll(/<meta\b[^>]*>/gi)) {
      const tag = m[0];
      const content = extractAttr(tag, "content");
      if (!content) continue;
      const name = extractAttr(tag, "name")?.toLowerCase();
      const prop = extractAttr(tag, "property")?.toLowerCase();
      if (name === "description" && !description) description = content;
      if (name === "theme-color" && !themeColor) themeColor = content;
      const ogKey = prop || name;
      if (ogKey && ogKey.startsWith("og:") && Object.keys(og).length < 20 && !(ogKey in og)) {
        og[ogKey] = content;
      }
    }

    const fonts: string[] = [];
    const fontSeen = new Set<string>();
    for (const m of raw.matchAll(/<link\b[^>]*>/gi)) {
      const tag = m[0];
      const rel = (extractAttr(tag, "rel") ?? "").toLowerCase();
      const href = extractAttr(tag, "href");
      if (!href) continue;
      let resolved = href;
      try {
        resolved = new URL(href, finalUrl).toString();
      } catch {
        // Keep raw href if unresolvable
      }
      const low = resolved.toLowerCase();
      const isFontLink =
        low.includes("fonts.googleapis.com") ||
        low.includes("fonts.bunny.net") ||
        low.includes("use.typekit.net") ||
        low.includes("fontshare.com") ||
        low.includes("fonts.cdnfonts.com") ||
        (rel.includes("stylesheet") && low.includes("font")) ||
        low.endsWith(".woff2") ||
        low.endsWith(".woff");
      if (isFontLink) {
        if (low.includes("fonts.googleapis.com")) {
          for (const fam of parseGoogleFontsUrl(resolved)) pushUnique(fonts, fontSeen, fam, 24);
        }
        pushUnique(fonts, fontSeen, resolved, 24);
      }
    }

    const cssChunks: string[] = [];
    for (const m of raw.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) {
      if (cssChunks.length >= 40) break;
      cssChunks.push(m[1]!);
    }
    for (const m of raw.matchAll(/\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
      if (cssChunks.length >= 120) break;
      const val = m[1] ?? m[2] ?? "";
      if (val) cssChunks.push(val);
    }
    const combinedCss = cssChunks.join("\n");
    const genericFonts = new Set(["sans-serif", "serif", "monospace", "cursive", "fantasy", "system-ui", "ui-sans-serif", "ui-serif", "ui-monospace", "inherit", "initial", "unset"]);
    for (const m of combinedCss.matchAll(/font-family\s*:\s*([^;}{"\n][^;}{]*)/gi)) {
      for (const part of m[1]!.split(",")) {
        const cleaned = part.trim().replace(/^["']|["']$/g, "").trim();
        if (!cleaned || cleaned.startsWith("var(") || genericFonts.has(cleaned.toLowerCase())) continue;
        pushUnique(fonts, fontSeen, cleaned, 24);
      }
    }

    const colors: string[] = [];
    const colorSeen = new Set<string>();
    const colorLitRx = /(?:#[0-9a-f]{3,8}\b|(?:oklch|oklab|rgb|rgba|hsl|hsla|color-mix)\([^()]{1,80}\))/gi;
    for (const m of combinedCss.matchAll(/(--[a-zA-Z0-9_-]+)\s*:\s*([^;}\n]{1,100})/g)) {
      const varName = m[1]!.trim();
      const val = m[2]!.trim();
      if (colorLitRx.test(val)) pushUnique(colors, colorSeen, `${varName}: ${val}`, 40);
      colorLitRx.lastIndex = 0;
    }
    for (const m of combinedCss.matchAll(colorLitRx)) {
      pushUnique(colors, colorSeen, m[0], 40);
    }

    const headings: string[] = [];
    const headingSeen = new Set<string>();
    for (const m of raw.matchAll(/<h([1-3])\b[^>]*>([\s\S]*?)<\/h[1-3]>/gi)) {
      const txt = cleanInlineText(m[2]!);
      if (txt) pushUnique(headings, headingSeen, `H${m[1]}: ${txt.slice(0, 140)}`, 30);
    }

    const navLinks: string[] = [];
    const navSeen = new Set<string>();
    for (const m of raw.matchAll(/<(nav|header)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
      for (const a of m[2]!.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
        const label = cleanInlineText(a[2]!);
        const href = extractAttr(a[1]!, "href") ?? "";
        if (!label || !href || href.startsWith("javascript:")) continue;
        pushUnique(navLinks, navSeen, `${label.slice(0, 60)} (${href})`, 24);
      }
    }

    const jsonLd: unknown[] = [];
    for (const m of raw.matchAll(/<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
      if (jsonLd.length >= 10) break;
      const body = m[1]!.trim();
      if (!body) continue;
      try {
        jsonLd.push(JSON.parse(body));
      } catch {
        // Ignore malformed JSON-LD block
      }
    }

    const images: Array<{ url: string; alt?: string }> = [];
    const imgSeen = new Set<string>();
    for (const m of raw.matchAll(/<img\b[^>]*>/gi)) {
      if (images.length >= 20) break;
      const tag = m[0];
      const src = extractAttr(tag, "src") ?? extractAttr(tag, "data-src");
      if (!src || (src.startsWith("data:") && src.length > 256)) continue;
      let resolved = src;
      try {
        resolved = new URL(src, finalUrl).toString();
      } catch {
        // Keep raw src
      }
      const key = resolved.toLowerCase();
      if (imgSeen.has(key)) continue;
      imgSeen.add(key);
      const alt = extractAttr(tag, "alt");
      images.push(alt ? { url: resolved, alt } : { url: resolved });
    }

    const d: Record<string, unknown> = {};
    if (themeColor) d.themeColor = themeColor;
    if (fonts.length) d.fonts = fonts;
    if (colors.length) d.colors = colors;
    if (headings.length) d.headings = headings;
    if (navLinks.length) d.navLinks = navLinks;
    if (Object.keys(og).length) d.og = og;
    if (jsonLd.length) d.jsonLd = jsonLd;
    if (images.length) d.images = images;
    if (Object.keys(d).length > 0) design = d;

    text = decodeHtmlEntities(
      raw
        .replace(/<(script|style|noscript|svg|template)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
        .replace(/<\/?(p|div|section|article|main|header|footer|h[1-6]|li|tr|br|hr|blockquote|pre)[^>]*>/gi, "\n")
        .replace(/<[^>]+>/g, " "),
    )
      .replace(/[ \t]{2,}/g, " ")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  const truncated = text.length > MAX_WEB_FETCH_CHARS;
  return {
    url: finalUrl,
    status,
    contentType,
    title,
    description,
    text: truncated ? text.slice(0, MAX_WEB_FETCH_CHARS) : text,
    truncated,
    ...(design ? { design } : {}),
  };
}

async function resolvePublicAddrs(u: URL): Promise<{ addrs: Array<{ address: string; family: 4 | 6 }> } | { status: number; error: string }> {
  if (u.protocol !== "https:" && u.protocol !== "http:") {
    return { status: 400, error: "Only http(s) URLs are allowed." };
  }
  const cleanHost = u.hostname.replace(/^\[|\]$/g, "");
  if (isBlockedHostname(cleanHost)) {
    return { status: 403, error: "Blocked non-public target address." };
  }
  if (net.isIP(cleanHost)) {
    if (isPrivateIp(cleanHost)) return { status: 403, error: "Blocked non-public target address." };
    return { addrs: [{ address: cleanHost, family: net.isIPv6(cleanHost) ? 6 : 4 }] };
  }
  const resolved = await dns.lookup(cleanHost, { all: true }).catch(() => []);
  if (!resolved.length || resolved.some((a) => isPrivateIp(a.address))) {
    return { status: 403, error: "Blocked non-public target address." };
  }
  return {
    addrs: resolved.map((a) => ({ address: a.address, family: (a.family === 6 ? 6 : 4) as 4 | 6 })),
  };
}

function requestPinnedHop(
  u: URL,
  pinnedAddrs: Array<{ address: string; family: 4 | 6 }>,
): Promise<{ status: number; headers: IncomingMessage["headers"]; body: string }> {
  return new Promise((resolveReq, rejectReq) => {
    const reqFn = u.protocol === "https:" ? httpsRequest : httpRequest;
    const pinnedLookup = (_hostname: string, options: unknown, cb: (...args: unknown[]) => void) => {
      const opts = typeof options === "object" && options !== null ? (options as { all?: boolean }) : {};
      if (opts.all) {
        cb(null, pinnedAddrs);
      } else {
        const first = pinnedAddrs[0]!;
        cb(null, first.address, first.family);
      }
    };
    const req = reqFn(
      u,
      {
        method: "GET",
        headers: {
          "User-Agent": "OvertCMS-Studio/1.0 (+https://overtcms.com)",
          Accept: "text/html, application/xhtml+xml, text/plain, application/json, text/markdown;q=0.9",
        },
        lookup: pinnedLookup as never,
        timeout: 15_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on("data", (chunk: Buffer) => {
          if (bytes >= MAX_WEB_FETCH_BYTES) return;
          const remaining = MAX_WEB_FETCH_BYTES - bytes;
          const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
          chunks.push(slice);
          bytes += slice.length;
        });
        res.on("end", () => {
          resolveReq({
            status: res.statusCode ?? 200,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
        res.on("error", rejectReq);
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error("Request timed out."));
    });
    req.on("error", rejectReq);
    req.end();
  });
}

export type WebFetchHopResponse = { status: number; headers: Record<string, string | string[] | undefined>; body: string };

export async function safeWebFetch(
  rawUrl: string,
  opts?: {
    resolveHop?: (u: URL) => Promise<{ addrs: Array<{ address: string; family: 4 | 6 }> } | { status: number; error: string }>;
    sendHop?: (u: URL, addrs: Array<{ address: string; family: 4 | 6 }>) => Promise<WebFetchHopResponse>;
  },
) {
  let current: URL;
  try {
    current = new URL(rawUrl.trim());
  } catch {
    return { status: 400, error: "Invalid URL." };
  }

  let hops = 0;
  while (true) {
    const check = await (opts?.resolveHop ?? resolvePublicAddrs)(current);
    if ("error" in check) return check;

    const hopRes = await (opts?.sendHop ?? requestPinnedHop)(current, check.addrs);
    const status = hopRes.status;
    if (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) {
      if (hops >= MAX_WEB_FETCH_REDIRECTS) {
        return { status: 403, error: `Too many redirects (maximum ${MAX_WEB_FETCH_REDIRECTS} allowed).` };
      }
      const locHeader = hopRes.headers.location;
      const loc = Array.isArray(locHeader) ? locHeader[0] : locHeader;
      if (!loc) return { status: 502, error: "Redirect response missing Location header." };
      try {
        current = new URL(loc.trim(), current);
      } catch {
        return { status: 400, error: "Invalid redirect URL." };
      }
      if (current.protocol !== "https:" && current.protocol !== "http:") {
        return { status: 403, error: "Redirect target must use http(s)." };
      }
      hops += 1;
      continue;
    }
    if (status >= 300 && status < 400) {
      return { status: 403, error: `Unsupported redirect status (${status}).` };
    }

    const ctHeader = hopRes.headers["content-type"];
    const contentType = Array.isArray(ctHeader) ? ctHeader.join(", ") : (ctHeader ?? "");
    return {
      status: 200,
      data: extractWebFetchPayload(hopRes.body, current.toString(), status, contentType),
    };
  }
}

export function workspacePlugin(env: Record<string, string>): Plugin {
  const workspaceDir = (env.STUDIO_WORKSPACE_DIR || "").trim();
  const coreUrl = (env.OVERTCMS_API_URL || "http://127.0.0.1:8080").replace(/\/+$/, "");
  const previewPort = Number(env.STUDIO_PREVIEW_PORT || 0);
  const externalPreviewUrl = (env.STUDIO_PREVIEW_URL || "").trim().replace(/\/+$/, "");
  let currentDist = workspaceDir ? join(workspaceDir, ".preview-dist") : "";
  const previewUrl = externalPreviewUrl || (previewPort ? `http://localhost:${previewPort}` : "");
  let buildCounter = 0;
  let previewServerStarted = false;
  let activeBuild: Promise<{ ok: boolean; mode: string; previewUrl: string; durationMs: number; output: string; error?: string }> | null = null;

  const ensurePreviewServer = () => {
    if (!workspaceDir || !previewPort || previewServerStarted) return;
    previewServerStarted = true;
    const srv = createServer((req, res) => {
      const dist = currentDist;
      if (!dist || !existsSync(join(dist, "index.html"))) {
        res.writeHead(503, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        return res.end("Building preview…");
      }
      const rawPath = decodeURIComponent((req.url || "/").split("?")[0] || "/");
      const clean = normalize(rawPath).replace(/^(\.\.[/\\])+/, "");
      const tries = clean.endsWith("/") ? [join(clean, "index.html")] : [clean, `${clean}.html`, join(clean, "index.html")];
      let file: string | null = null;
      for (const t of tries) {
        const cand = resolve(dist, t.replace(/^\/+/, ""));
        if (cand.startsWith(dist) && existsSync(cand) && !lstatSync(cand).isSymbolicLink() && statSync(cand).isFile()) {
          file = cand;
          break;
        }
      }
      let status = 200;
      if (!file) {
        const nf = join(dist, "404.html");
        if (existsSync(nf) && !lstatSync(nf).isSymbolicLink()) {
          file = nf;
          status = 404;
        } else {
          res.writeHead(404);
          return res.end("Not found");
        }
      }
      const ext = extname(file).toLowerCase();
      if (!ALLOWED_OUTPUT_EXT.has(ext)) {
        res.writeHead(403);
        return res.end("Disallowed asset type");
      }
      const ct = MIME[ext] || "application/octet-stream";
      res.writeHead(status, {
        "Content-Type": ct,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "sandbox allow-scripts allow-forms allow-popups; default-src 'self' 'unsafe-inline' data: blob: http: https:; connect-src 'none'; form-action 'none'; base-uri 'none'",
        // The sandbox gives the page an opaque origin ("null"): its module scripts and fonts are
        // cross-origin requests to this server, allowed for that origin only.
        "Access-Control-Allow-Origin": "null",
      });
      res.end(readFileSync(file));
    });
    srv.on("error", () => {
      // Port already serving externally.
    });
    srv.listen(previewPort, "127.0.0.1");
  };

  const runAstroBuild = async (mode: string) => {
    if (activeBuild) return activeBuild;
    activeBuild = (async () => {
      const start = Date.now();
      const outDir = join(workspaceDir, ".preview-dist-next");
      rmSync(outDir, { recursive: true, force: true });
      const astroBin = join(workspaceDir, "node_modules", ".bin", "astro");
      return new Promise<{ ok: boolean; mode: string; previewUrl: string; durationMs: number; output: string; error?: string }>((resolveBuild) => {
        // Strictly scrubbed environment: NEVER pass host process.env secrets to Astro builds.
        const cleanEnv: NodeJS.ProcessEnv = {
          PATH: SCRUBBED_PATH,
          HOME: "/tmp",
          NODE_ENV: "production",
          ASTRO_TELEMETRY_DISABLED: "1",
          OVERTCMS_URL: coreUrl,
        };
        execFile(
          astroBin,
          ["build", "--outDir", outDir],
          { cwd: workspaceDir, env: cleanEnv, timeout: BUILD_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
          (err, stdout, stderr) => {
            const combined = `${stdout}\n${stderr}`.trim().slice(-8000);
            const durationMs = Date.now() - start;
            if (err || !existsSync(join(outDir, "index.html"))) {
              rmSync(outDir, { recursive: true, force: true });
              return resolveBuild({ ok: false, mode, previewUrl, durationMs, output: combined, error: err?.message || "Build failed" });
            }
            const outputErr = verifyStaticOutput(outDir);
            if (outputErr) {
              rmSync(outDir, { recursive: true, force: true });
              return resolveBuild({ ok: false, mode, previewUrl, durationMs, output: outputErr, error: outputErr });
            }
            const finalDir = join(workspaceDir, ".preview-dist");
            const prevDir = join(workspaceDir, `.preview-dist-old-${++buildCounter}`);
            if (existsSync(finalDir)) {
              try {
                rmSync(prevDir, { recursive: true, force: true });
                execFileSync("mv", [finalDir, prevDir]);
              } catch {
                rmSync(finalDir, { recursive: true, force: true });
              }
            }
            execFileSync("mv", [outDir, finalDir]);
            currentDist = finalDir;
            setTimeout(() => rmSync(prevDir, { recursive: true, force: true }), 5_000);
            return resolveBuild({ ok: true, mode, previewUrl, durationMs, output: combined });
          },
        );
      });
    })().finally(() => {
      activeBuild = null;
    });
    return activeBuild;
  };

  const handler = async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    const rawUrl = req.url || "";
    if (!rawUrl.startsWith("/workspace-api/v1/")) return next();
    const parsed = new URL(rawUrl, "http://127.0.0.1");
    const path = parsed.pathname.slice("/workspace-api/v1".length);

    if (req.method === "POST" && path === "/web-fetch") {
      try {
        const body = JSON.parse(await readBody(req)) as { url?: string };
        if (!body.url) return apiErr(res, 400, "invalid_url", "url is required");
        const fetched = await safeWebFetch(body.url);
        if ("error" in fetched) return apiErr(res, fetched.status, "web_fetch_error", fetched.error ?? "Could not fetch URL.");
        return json(res, 200, fetched.data);
      } catch (e) {
        return apiErr(res, 502, "fetch_failed", e instanceof Error ? e.message : "Could not fetch URL");
      }
    }

    if (!workspaceDir) {
      return apiErr(res, 404, "workspace_unavailable", "No local workspace directory configured (set STUDIO_WORKSPACE_DIR).");
    }

    const root = resolve(workspaceDir);
    ensureGit(root);

    try {
      if (req.method === "GET" && path === "/status") {
        const initialized = existsSync(join(root, "package.json"));
        const hasPreview = existsSync(join(root, ".preview-dist", "index.html")) || Boolean(externalPreviewUrl);
        return json(res, 200, {
          initialized,
          hasPreview,
          previewUrl,
          headCommit: git(root, ["rev-parse", "HEAD"]),
          fileCount: initialized ? walkFiles(root).length : 0,
        });
      }

      if (req.method === "GET" && path === "/files") {
        const dirParam = parsed.searchParams.get("dir")?.trim() || "";
        let start = root;
        if (dirParam) {
          const sp = safePath(root, dirParam);
          if ("error" in sp) return apiErr(res, sp.status, "invalid_path", sp.error);
          start = sp.full;
        }
        return json(res, 200, { files: walkFiles(root, start) });
      }

      if (req.method === "GET" && path === "/file") {
        const sp = safePath(root, parsed.searchParams.get("path") || "");
        if ("error" in sp) return apiErr(res, sp.status, "invalid_path", sp.error);
        if (!existsSync(sp.full)) return apiErr(res, 404, "file_not_found", `File "${sp.clean}" does not exist.`);
        const raw = readFileSync(sp.full, "utf8");
        const lines = raw.split("\n");
        const total = lines.length;
        const rawParam = parsed.searchParams.get("raw");
        if (rawParam === "1" || rawParam?.toLowerCase() === "true") {
          if (Buffer.byteLength(raw, "utf8") > 1024 * 1024) {
            return apiErr(res, 413, "file_too_large", `File "${sp.clean}" is too large to preview (over 1 MB).`);
          }
          return json(res, 200, { path: sp.clean, content: raw, startLine: 1, endLine: total, totalLines: total });
        }
        const startLine = Math.max(1, Number(parsed.searchParams.get("startLine")) || 1);
        const requestedEnd = Number(parsed.searchParams.get("endLine")) || total;
        const endLine = Math.min(total, Math.max(startLine, Math.min(requestedEnd, startLine + MAX_READ_LINES - 1)));
        const numbered = lines
          .slice(startLine - 1, endLine)
          .map((l, i) => `${startLine + i}: ${l}`)
          .join("\n");
        return json(res, 200, { path: sp.clean, content: numbered, startLine, endLine, totalLines: total });
      }

      if (req.method === "PUT" && path === "/file") {
        const body = JSON.parse(await readBody(req)) as { path?: string; content?: string };
        const sp = safePath(root, body.path || "");
        if ("error" in sp) return apiErr(res, sp.status, "invalid_path", sp.error);
        const writeErr = validateWritablePath(sp.clean);
        if (writeErr) return apiErr(res, 403, "immutable_or_forbidden", writeErr);
        const content = String(body.content ?? "");
        const byteLen = Buffer.byteLength(content);
        if (byteLen > MAX_FILE_BYTES) return apiErr(res, 413, "file_too_large", "File exceeds 256 KiB limit.");
        const codeErr = validateSourceCode(sp.clean, content);
        if (codeErr) return apiErr(res, 403, "unsafe_code_blocked", codeErr);
        const quotaErr = checkQuota(root, sp.clean, byteLen);
        if (quotaErr) return apiErr(res, 413, "quota_exceeded", quotaErr);
        mkdirSync(dirname(sp.full), { recursive: true });
        writeFileSync(sp.full, content, "utf8");
        const { prevCommit, commit } = commitChange(root, `studio: write ${sp.clean}`);
        return json(res, 200, { path: sp.clean, bytes: byteLen, commit, prevCommit });
      }

      if (req.method === "PATCH" && path === "/file") {
        const body = JSON.parse(await readBody(req)) as { path?: string; target?: string; replacement?: string; replaceAll?: boolean };
        const sp = safePath(root, body.path || "");
        if ("error" in sp) return apiErr(res, sp.status, "invalid_path", sp.error);
        const writeErr = validateWritablePath(sp.clean);
        if (writeErr) return apiErr(res, 403, "immutable_or_forbidden", writeErr);
        if (!existsSync(sp.full)) return apiErr(res, 404, "file_not_found", `File "${sp.clean}" does not exist.`);
        const target = String(body.target ?? "");
        if (!target) return apiErr(res, 400, "invalid_target", "target is required");
        const src = readFileSync(sp.full, "utf8");
        const parts = src.split(target);
        const count = parts.length - 1;
        if (count === 0) return apiErr(res, 400, "target_not_found", `Target text not found in ${sp.clean}.`);
        if (count > 1 && !body.replaceAll) {
          return apiErr(res, 400, "target_ambiguous", `Target matched ${count} places in ${sp.clean}; include more surrounding context or pass replaceAll: true.`);
        }
        const replacement = String(body.replacement ?? "");
        const updated = body.replaceAll ? parts.join(replacement) : src.replace(target, replacement);
        const byteLen = Buffer.byteLength(updated);
        if (byteLen > MAX_FILE_BYTES) return apiErr(res, 413, "file_too_large", "Resulting file exceeds 256 KiB limit.");
        const codeErr = validateSourceCode(sp.clean, updated);
        if (codeErr) return apiErr(res, 403, "unsafe_code_blocked", codeErr);
        const quotaErr = checkQuota(root, sp.clean, byteLen);
        if (quotaErr) return apiErr(res, 413, "quota_exceeded", quotaErr);
        writeFileSync(sp.full, updated, "utf8");
        const { prevCommit, commit } = commitChange(root, `studio: edit ${sp.clean}`);
        return json(res, 200, { path: sp.clean, bytes: byteLen, replacements: body.replaceAll ? count : 1, commit, prevCommit });
      }

      if (req.method === "DELETE" && path === "/file") {
        const sp = safePath(root, parsed.searchParams.get("path") || "");
        if ("error" in sp) return apiErr(res, sp.status, "invalid_path", sp.error);
        const writeErr = validateWritablePath(sp.clean);
        if (writeErr) return apiErr(res, 403, "immutable_or_forbidden", writeErr);
        if (!existsSync(sp.full)) return apiErr(res, 404, "file_not_found", `File "${sp.clean}" does not exist.`);
        unlinkSync(sp.full);
        const { prevCommit, commit } = commitChange(root, `studio: delete ${sp.clean}`);
        return json(res, 200, { path: sp.clean, commit, prevCommit });
      }

      if (req.method === "POST" && path === "/search") {
        const body = JSON.parse(await readBody(req)) as { query?: string; dir?: string };
        const q = (body.query ?? "").trim();
        if (!q) return apiErr(res, 400, "invalid_query", "query is required");
        let start = root;
        if (body.dir?.trim()) {
          const sp = safePath(root, body.dir);
          if ("error" in sp) return apiErr(res, sp.status, "invalid_path", sp.error);
          start = sp.full;
        }
        let re: RegExp | null = null;
        try {
          re = new RegExp(q, "i");
        } catch {
          re = null;
        }
        const qLow = q.toLowerCase();
        const hits: { path: string; line: number; snippet: string }[] = [];
        for (const f of walkFiles(root, start)) {
          if (f.bytes > MAX_FILE_BYTES) continue;
          const buf = readFileSync(join(root, f.path));
          if (buf.includes(0)) continue;
          const lines = buf.toString("utf8").split("\n");
          for (let i = 0; i < lines.length; i++) {
            const line = lines[i]!;
            if (re ? re.test(line) : line.toLowerCase().includes(qLow)) {
              const snippet = line.trim();
              hits.push({ path: f.path, line: i + 1, snippet: snippet.length > 180 ? `${snippet.slice(0, 180)}…` : snippet });
              if (hits.length >= MAX_SEARCH_HITS) return json(res, 200, { hits });
            }
          }
        }
        return json(res, 200, { hits });
      }

      if (req.method === "POST" && path === "/revert") {
        const body = JSON.parse(await readBody(req)) as { commit?: string };
        const sha = (body.commit ?? "").trim();
        if (!/^[0-9a-fA-F]{7,40}$/.test(sha)) return apiErr(res, 400, "invalid_commit", "valid commit SHA required");
        // src/ and public/ exactly as they were: files made since then go too (a plain checkout keeps them).
        for (const dir of ["src", "public"]) {
          git(root, ["restore", "--source", sha, "--staged", "--worktree", "--", dir]);
          if (existsSync(join(root, dir))) git(root, ["clean", "-fdq", "--", dir]);
        }
        commitChange(root, `studio: revert to ${sha.slice(0, 7)}`);
        return json(res, 200, { initialized: true, hasPreview: existsSync(join(root, ".preview-dist", "index.html")), previewUrl, headCommit: git(root, ["rev-parse", "HEAD"]) });
      }

      if (req.method === "GET" && path === "/export") {
        const slug = basename(root).replace(/[^a-zA-Z0-9_-]/g, "") || "site";
        const archive = buildWorkspaceZip(root, slug);
        res.writeHead(200, {
          "Content-Type": "application/zip",
          "Content-Disposition": `attachment; filename="${slug}-site.zip"`,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Content-Length": String(archive.length),
        });
        return res.end(archive);
      }

      if (req.method === "POST" && path === "/build") {
        const raw = await readBody(req).catch(() => "{}");
        const body = raw.trim() ? (JSON.parse(raw) as { mode?: string }) : {};
        const result = await runAstroBuild(body.mode === "publish" ? "publish" : "preview");
        return json(res, 200, result);
      }

      return apiErr(res, 404, "not_found", "Unknown workspace route");
    } catch (e) {
      return apiErr(res, 500, "workspace_error", e instanceof Error ? e.message : "Workspace operation failed");
    }
  };

  return {
    name: "studio:workspace",
    configureServer(server) {
      ensurePreviewServer();
      server.middlewares.use((req, res, next) => void handler(req, res, next));
    },
    configurePreviewServer(server) {
      ensurePreviewServer();
      server.middlewares.use((req, res, next) => void handler(req, res, next));
    },
  };
}
