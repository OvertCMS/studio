/**
 * The desktop app carries its own Node (src-tauri/binaries/node-<target>), so Studio builds a
 * site's code on any computer without one installed. Tauri names a bundled binary by the Rust
 * target it runs on; this copies the Node running this script there, under that name.
 *
 * Run by `tauri build` (beforeBuildCommand) and `tauri dev`; set STUDIO_NODE to bundle another
 * Node (a different version, or one for a cross-built target with TAURI_ENV_TARGET_TRIPLE).
 */
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const triple =
  process.env.TAURI_ENV_TARGET_TRIPLE ||
  /host: (\S+)/.exec(execFileSync("rustc", ["-vV"], { encoding: "utf8" }))?.[1];
if (!triple) throw new Error("Could not tell the Rust target (is rustc installed?).");

const source = process.env.STUDIO_NODE || process.execPath;
// Bundle inside Resources/bin (not Contents/MacOS) so macOS LaunchServices never treats
// spawned Node processes as foreground GUI apps with bouncing Dock icons.
const dir = join(root, "src-tauri", "resources", "bin");
const target = join(dir, `node${triple.includes("windows") ? ".exe" : ""}`);
mkdirSync(dir, { recursive: true });
let same = false;
try {
  const [a, b] = [statSync(source), statSync(target)];
  same = a.size === b.size && a.mtimeMs <= b.mtimeMs;
} catch {
  // No copy yet.
}
if (!same) {
  copyFileSync(source, target);
  chmodSync(target, 0o755);
}
console.log(`Bundled Node ${process.version} for ${triple}`);
