/**
 * Packages local starter templates (`blank`, `dock`, `docs`, `ledger`) and the
 * `OvertCMS/templates` registry snapshot (`src-tauri/templates/registry.json`)
 * into `src-tauri/templates/` so creating sites works online (latest from
 * `OvertCMS/templates`) and offline with zero drift.
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";

export const BUNDLED_SLUGS = ["dock", "docs", "ledger"];

const SKIP_DIRS = new Set(["node_modules", "dist", ".astro", ".git", ".overtcms", ".agents", ".preview-dist"]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function collectFiles(rootDir, relPrefix = "", out = []) {
  const entries = readdirSync(join(rootDir, relPrefix), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of entries) {
    if (ent.name === ".DS_Store" || ent.name.endsWith(".DS_Store") || ent.isSymbolicLink()) continue;
    const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
    if (ent.isDirectory()) {
      if (SKIP_DIRS.has(ent.name)) continue;
      collectFiles(rootDir, rel, out);
    } else if (ent.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

export function resolveTemplatesDir(root, env = process.env) {
  const configured = env.STUDIO_TEMPLATES_DIR?.trim();
  if (configured) {
    return { dir: resolve(configured), explicit: true };
  }
  const candidates = [resolve(root, "..", "overt-cms-templates"), resolve(root, "..", "templates")];
  const found = candidates.find((dir) => existsSync(join(dir, "registry.json")));
  return { dir: found ?? candidates[0], explicit: false };
}

/** Pure-Node deterministic ZIP writer (works identically on macOS, Windows, and Linux without `zip` CLI). */
function zipDir(srcDir, outZip) {
  rmSync(outZip, { force: true });
  const files = collectFiles(srcDir);
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const rel of files) {
    const nameBuf = Buffer.from(rel, "utf8");
    const raw = readFileSync(join(srcDir, rel));
    const compressed = deflateRawSync(raw);
    const crc = crc32(raw);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    localParts.push(local, compressed);
    centralParts.push(central);
    offset += local.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  writeFileSync(outZip, Buffer.concat([...localParts, centralBuf, eocd]));
}

export function main() {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const outDir = join(root, "src-tauri", "templates");
  mkdirSync(outDir, { recursive: true });

  // 1. First-party Astro 7 blank starter (`templates/blank/`).
  const blankSrc = join(root, "templates", "blank");
  if (!existsSync(join(blankSrc, "package.json"))) {
    throw new Error(`Blank starter template not found at ${blankSrc}`);
  }
  zipDir(blankSrc, join(outDir, "blank.zip"));

  // 2. Official static Astro client templates + registry snapshot from OvertCMS/templates.
  const { dir: templatesBase, explicit } = resolveTemplatesDir(root);
  const registrySrc = join(templatesBase, "registry.json");
  const registryOut = join(outDir, "registry.json");
  const hint = "Clone https://github.com/OvertCMS/templates and set STUDIO_TEMPLATES_DIR=/path/to/templates.";

  if (existsSync(registrySrc)) {
    copyFileSync(registrySrc, registryOut);
  } else if (explicit || !existsSync(registryOut)) {
    throw new Error(`OvertCMS templates registry.json not found at ${registrySrc}. ${hint}`);
  }

  const templatesRoot = join(templatesBase, "clients");
  for (const slug of BUNDLED_SLUGS) {
    const src = join(templatesRoot, slug);
    const out = join(outDir, `${slug}.zip`);
    if (existsSync(join(src, "package.json"))) {
      zipDir(src, out);
    } else if (explicit || !existsSync(out)) {
      throw new Error(`Template "${slug}" not found at ${src}. ${hint}`);
    }
  }
  console.log(`Packaged local Studio starter templates: blank, ${BUNDLED_SLUGS.join(", ")} + registry.json`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
