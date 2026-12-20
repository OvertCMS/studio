/**
 * Builds and bundles the self-contained OvertCMS Core binary (`src-tauri/binaries/overtcms-<target>`)
 * so OvertCMS Studio Desktop runs a full local Core engine automatically with zero setup or Docker.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const triple =
  process.env.TAURI_ENV_TARGET_TRIPLE ||
  /host: (\S+)/.exec(execFileSync("rustc", ["-vV"], { encoding: "utf8" }))?.[1];
if (!triple) throw new Error("Could not determine Rust target triple.");

const ext = triple.includes("windows") ? ".exe" : "";
// Bundle inside Resources/bin (not Contents/MacOS) so macOS LaunchServices never treats
// the bundled Core binary as a foreground GUI app in the Dock.
const binDir = join(root, "src-tauri", "resources", "bin");
const target = join(binDir, `overtcms${ext}`);
mkdirSync(binDir, { recursive: true });

if (process.env.STUDIO_CORE_BIN && existsSync(process.env.STUDIO_CORE_BIN)) {
  copyFileSync(process.env.STUDIO_CORE_BIN, target);
  chmodSync(target, 0o755);
  console.log(`Bundled Core from STUDIO_CORE_BIN for ${triple}`);
  process.exit(0);
}

const coreRepo = resolve(root, "..", "overt-cms-core");
if (!existsSync(join(coreRepo, "cmd", "overtcms"))) {
  if (existsSync(target)) {
    console.log(`Using existing bundled Core at ${target}`);
    process.exit(0);
  }
  throw new Error(`OvertCMS Core repo not found at ${coreRepo}. Set STUDIO_CORE_BIN to provide a prebuilt binary.`);
}

const goos = triple.includes("apple-darwin") ? "darwin" : triple.includes("windows") ? "windows" : "linux";
const goarch = triple.startsWith("aarch64") ? "arm64" : "amd64";

execFileSync("go", ["build", "-trimpath", "-ldflags=-s -w", "-o", target, "./cmd/overtcms"], {
  cwd: coreRepo,
  stdio: "inherit",
  env: { ...process.env, CGO_ENABLED: "0", GOOS: goos, GOARCH: goarch },
});
chmodSync(target, 0o755);
console.log(`Bundled OvertCMS Core (${goos}/${goarch}) -> ${target}`);
