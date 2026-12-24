/**
 * Packages local starter templates (`blank`, `dock`, `docs`, `ledger`) and the
 * `OvertCMS/templates` registry snapshot (`src-tauri/templates/registry.json`)
 * into `src-tauri/templates/` so creating sites works online (latest from
 * `OvertCMS/templates`) and offline with zero drift.
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "src-tauri", "templates");
mkdirSync(outDir, { recursive: true });

function zipDir(srcDir, outZip) {
  rmSync(outZip, { force: true });
  execFileSync(
    "zip",
    [
      "-q",
      "-r",
      outZip,
      ".",
      "-x",
      "node_modules/*",
      "dist/*",
      ".astro/*",
      ".git/*",
      ".overtcms/*",
      ".agents/*",
      ".preview-dist/*",
      "*.DS_Store",
      "*/.DS_Store",
    ],
    { cwd: srcDir, stdio: "inherit" },
  );
}

// 1. First-party Astro 7 blank starter (`templates/blank/`).
const blankSrc = join(root, "templates", "blank");
if (!existsSync(join(blankSrc, "package.json"))) {
  throw new Error(`Blank starter template not found at ${blankSrc}`);
}
zipDir(blankSrc, join(outDir, "blank.zip"));

// 2. Official static Astro client templates + registry snapshot from OvertCMS/templates.
const templatesBase = process.env.STUDIO_TEMPLATES_DIR ? resolve(process.env.STUDIO_TEMPLATES_DIR) : resolve(root, "..", "overt-cms-templates");
const registrySrc = join(templatesBase, "registry.json");
const registryOut = join(outDir, "registry.json");
if (existsSync(registrySrc)) {
  copyFileSync(registrySrc, registryOut);
} else if (!existsSync(registryOut)) {
  throw new Error(`OvertCMS templates registry.json not found at ${registrySrc}`);
}

const templatesRoot = join(templatesBase, "clients");
const bundledSlugs = ["dock", "docs", "ledger"];
for (const slug of bundledSlugs) {
  const src = join(templatesRoot, slug);
  const out = join(outDir, `${slug}.zip`);
  if (existsSync(join(src, "package.json"))) {
    zipDir(src, out);
  } else if (!existsSync(out)) {
    throw new Error(`Template "${slug}" not found at ${src}`);
  }
}
console.log(`Packaged local Studio starter templates: blank, ${bundledSlugs.join(", ")} + registry.json`);
