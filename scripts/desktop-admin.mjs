/**
 * Bundles the built OvertCMS Default Admin UI (`overt-cms-templates/admins/default/dist/`)
 * into `src-tauri/admin-dist/` so OvertCMS Studio Desktop serves a zero-setup local Admin UI
 * for the bundled local Core engine without ever asking for an admin URL.
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "src-tauri", "admin-dist");
const templatesBase = process.env.STUDIO_TEMPLATES_DIR ? resolve(process.env.STUDIO_TEMPLATES_DIR) : resolve(root, "..", "overt-cms-templates");
const adminRepo = join(templatesBase, "admins", "default");
const adminDist = join(adminRepo, "dist");

if (existsSync(join(adminRepo, "package.json"))) {
  if (!existsSync(join(adminDist, "index.html"))) {
    const npm = process.platform === "win32" ? "npm.cmd" : "npm";
    execFileSync(npm, ["run", "build"], { cwd: adminRepo, stdio: "inherit", shell: process.platform === "win32" });
  }
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  cpSync(adminDist, outDir, { recursive: true });
  console.log(`Bundled local OvertCMS Admin UI -> ${outDir}`);
} else if (existsSync(join(outDir, "index.html"))) {
  console.log(`Using existing bundled Admin UI at ${outDir}`);
} else {
  mkdirSync(outDir, { recursive: true });
  console.warn(`OvertCMS Admin UI source not found at ${adminRepo}; local Admin tab disabled in this build.`);
}
