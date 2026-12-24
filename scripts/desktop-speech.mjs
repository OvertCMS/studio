/**
 * Builds the macOS speech helper (`src-tauri/native/studio-speech.swift`) into
 * `src-tauri/resources/bin/studio-speech`, so dictation works on a Mac without developer tools.
 * macOS asks for a usage description of every program that listens, so the helper carries its own.
 *
 * Run by `tauri build` (`beforeBuildCommand`) and `tauri dev`. Other systems have no helper.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const triple =
  process.env.TAURI_ENV_TARGET_TRIPLE ||
  /host: (\S+)/.exec(execFileSync("rustc", ["-vV"], { encoding: "utf8" }))?.[1];
if (!triple) throw new Error("Could not tell the Rust target (is rustc installed?).");
if (!triple.includes("apple-darwin")) {
  console.log("No speech helper outside macOS.");
  process.exit(0);
}

const native = join(root, "src-tauri", "native");
const source = join(native, "studio-speech.swift");
const plist = join(native, "studio-speech.plist");
const binDir = join(root, "src-tauri", "resources", "bin");
const target = join(binDir, "studio-speech");
const identity = (process.env.APPLE_SIGNING_IDENTITY || "").trim();
const arch = triple.startsWith("aarch64") ? "arm64" : "x86_64";
mkdirSync(binDir, { recursive: true });

/** `/usr/bin/swiftc` is a stub that opens an install window when no tools are there: look first. */
function hasDeveloperTools() {
  try {
    return existsSync(execFileSync("/usr/bin/xcode-select", ["-p"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim());
  } catch {
    return false;
  }
}

function upToDate() {
  if (identity || !existsSync(target)) return false;
  const built = statSync(target).mtimeMs;
  if ([source, plist, fileURLToPath(import.meta.url)].some((f) => statSync(f).mtimeMs > built)) return false;
  return execFileSync("/usr/bin/lipo", ["-archs", target], { encoding: "utf8" }).trim() === arch;
}

if (!hasDeveloperTools()) {
  if (identity) throw new Error("The speech helper needs Apple's developer tools (xcode-select --install).");
  console.warn("Skipped the speech helper: Apple's developer tools are not installed. Dictation is off in this build.");
  process.exit(0);
}

if (!upToDate()) {
  const { bundle } = (await import("../src-tauri/tauri.conf.json", { with: { type: "json" } })).default;
  execFileSync(
    "/usr/bin/xcrun",
    [
      "swiftc", "-O", "-swift-version", "5",
      "-target", `${arch}-apple-macos${bundle.macOS.minimumSystemVersion}`,
      "-Xlinker", "-sectcreate", "-Xlinker", "__TEXT", "-Xlinker", "__info_plist", "-Xlinker", plist,
      "-o", target, source,
    ],
    { stdio: "inherit" },
  );
}
// Without an identity the signature is a local one, which still seals the usage description.
execFileSync(
  "/usr/bin/codesign",
  ["--force", ...(identity ? ["--options", "runtime", "--timestamp"] : []), "--identifier", "com.overtcms.studio.speech", "--sign", identity || "-", target],
  { stdio: "inherit" },
);
execFileSync("/usr/bin/codesign", ["--verify", "--strict", target], { stdio: "inherit" });
console.log(`Bundled the speech helper for ${arch}`);
