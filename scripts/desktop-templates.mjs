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

export const BUNDLED_SLUGS = ["dock", "docs", "ledger"];

export function resolveTemplatesDir(root, env = process.env) {
  const configured = env.STUDIO_TEMPLATES_DIR?.trim();
  if (configured) {
    return { dir: resolve(configured), explicit: true };
  }
  const candidates = [resolve(root, "..", "overt-cms-templates"), resolve(root, "..", "templates")];
  const found = candidates.find((dir) => existsSync(join(dir, "registry.json")));
  return { dir: found ?? candidates[0], explicit: false };
}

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
