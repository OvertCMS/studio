/**
 * Packages local starter templates (`blank`, `ledger`, `dock`) into `src-tauri/templates/*.zip`
 * so creating unlimited local sites works offline with zero server dependency.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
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

// 2. First-party templates from OvertCMS/templates (`ledger`, `dock`).
const templatesBase = process.env.STUDIO_TEMPLATES_DIR ? resolve(process.env.STUDIO_TEMPLATES_DIR) : resolve(root, "..", "overt-cms-templates");
const templatesRoot = join(templatesBase, "clients");
for (const slug of ["ledger", "dock"]) {
  const src = join(templatesRoot, slug);
  const out = join(outDir, `${slug}.zip`);
  if (existsSync(join(src, "package.json"))) {
    zipDir(src, out);
  } else if (!existsSync(out)) {
    throw new Error(`Template "${slug}" not found at ${src}`);
  }
}
console.log("Packaged local Studio starter templates: blank, ledger, dock");
