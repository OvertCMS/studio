/**
 * Builds and bundles the self-contained OvertCMS Core binary (`src-tauri/resources/bin/overtcms`)
 * so OvertCMS Studio Desktop runs a full local Core engine automatically with zero setup or Docker.
 *
 * Also enforces:
 * - Minimum Core feature check (authenticated draft preview support `X-OvertCMS-Preview`).
 * - Developer ID code signing on macOS when `APPLE_SIGNING_IDENTITY` is set (required for Apple
 *   notarization because Tauri does not automatically sign `bundle.resources` executables).
 */
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REQUIRED_CORE_TAG = "v0.4.2";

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

function signIfMacRelease(binPath) {
  const identity = (process.env.APPLE_SIGNING_IDENTITY || "").trim();
  if (!triple.includes("apple-darwin") || !identity) return;
  execFileSync("codesign", ["--force", "--options", "runtime", "--timestamp", "--sign", identity, binPath], {
    stdio: "inherit",
  });
  execFileSync("codesign", ["--verify", "--strict", binPath], { stdio: "inherit" });
  console.log(`Signed bundled Core with Developer ID (${identity})`);
}

if (process.env.STUDIO_CORE_BIN && existsSync(process.env.STUDIO_CORE_BIN)) {
  copyFileSync(process.env.STUDIO_CORE_BIN, target);
  chmodSync(target, 0o755);
  signIfMacRelease(target);
  console.log(`Bundled Core from STUDIO_CORE_BIN for ${triple}`);
  process.exit(0);
}

const coreRepo = process.env.STUDIO_CORE_DIR ? resolve(process.env.STUDIO_CORE_DIR) : resolve(root, "..", "overt-cms-core");
if (!existsSync(join(coreRepo, "cmd", "overtcms"))) {
  if (existsSync(target)) {
    signIfMacRelease(target);
    console.log(`Using existing bundled Core at ${target}`);
    process.exit(0);
  }
  throw new Error(`OvertCMS Core repo (${REQUIRED_CORE_TAG}+) not found at ${coreRepo}. Set STUDIO_CORE_BIN to provide a prebuilt binary.`);
}

// Verify the Core source tree includes authenticated draft preview (`X-OvertCMS-Preview`).
const deliveryRouterPath = join(coreRepo, "internal", "plane", "delivery", "router.go");
if (existsSync(deliveryRouterPath)) {
  const routerSrc = readFileSync(deliveryRouterPath, "utf8");
  if (!routerSrc.includes("X-OvertCMS-Preview")) {
    throw new Error(`Core repo at ${coreRepo} does not support authenticated draft preview (requires ${REQUIRED_CORE_TAG}+).`);
  }
}

const goos = triple.includes("apple-darwin") ? "darwin" : triple.includes("windows") ? "windows" : "linux";
const goarch = triple.startsWith("aarch64") ? "arm64" : "amd64";

execFileSync("go", ["build", "-trimpath", "-ldflags=-s -w", "-o", target, "./cmd/overtcms"], {
  cwd: coreRepo,
  stdio: "inherit",
  env: { ...process.env, CGO_ENABLED: "0", GOOS: goos, GOARCH: goarch },
});
chmodSync(target, 0o755);
signIfMacRelease(target);
console.log(`Bundled OvertCMS Core (${goos}/${goarch}) -> ${target}`);
