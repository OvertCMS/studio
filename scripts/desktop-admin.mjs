/**
 * Bundles the built OvertCMS Default Admin UI (`overt-cms-templates/admins/default/dist/`)
 * into `src-tauri/admin-dist/` so OvertCMS Studio Desktop serves a zero-setup local Admin UI
 * for the bundled local Core engine without ever asking for an admin URL.
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function resolveNpmCommand(execPath = process.execPath, env = process.env, platform = process.platform) {
  const npmExec = env.npm_execpath?.trim();
  if (npmExec && /\.(c|m)?js$/i.test(npmExec) && existsSync(npmExec)) {
    return { cmd: execPath, args: [npmExec] };
  }
  const bundledCli = [
    join(dirname(execPath), "node_modules", "npm", "bin", "npm-cli.js"),
    resolve(dirname(execPath), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ].find((p) => existsSync(p));
  if (bundledCli) {
    return { cmd: execPath, args: [bundledCli] };
  }
  if (platform === "win32") {
    return { cmd: env.ComSpec || "cmd.exe", args: ["/c", "npm.cmd"] };
  }
  return { cmd: "npm", args: [] };
}

export function main() {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const outDir = join(root, "src-tauri", "admin-dist");
  const templatesBase = process.env.STUDIO_TEMPLATES_DIR ? resolve(process.env.STUDIO_TEMPLATES_DIR) : resolve(root, "..", "overt-cms-templates");
  const adminRepo = join(templatesBase, "admins", "default");
  const adminDist = join(adminRepo, "dist");

  if (existsSync(join(adminRepo, "package.json"))) {
    if (!existsSync(join(adminDist, "index.html"))) {
      const { cmd, args } = resolveNpmCommand();
      execFileSync(cmd, [...args, "run", "build"], { cwd: adminRepo, stdio: "inherit" });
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
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
