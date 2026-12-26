/**
 * Bundles Node AND npm inside `src-tauri/resources/` so Studio can install packages and build sites
 * on any computer — even a clean Mac without Node.js or npm installed.
 *
 * - `src-tauri/resources/bin/node` (or `node.exe`)
 * - `src-tauri/resources/npm/` (Node's own `lib/node_modules/npm`, trimmed of docs/manpages)
 * - `src-tauri/resources/bin/npm` wrapper invoking the sibling bundled `node` + `npm-cli.js`
 *
 * Run by `tauri build` (`beforeBuildCommand`) and `tauri dev`.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function darwinArchsForTriple(triple) {
  if (triple === "aarch64-apple-darwin") return ["arm64"];
  if (triple === "x86_64-apple-darwin") return ["x86_64"];
  if (triple === "universal-apple-darwin") return ["arm64", "x86_64"];
  return null;
}

export function parseLipoArchs(output) {
  return String(output || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

export function verifyDarwinNodeArch(
  binPath,
  triple,
  runLipo = (p) => execFileSync("lipo", ["-archs", p], { encoding: "utf8" }),
) {
  const required = darwinArchsForTriple(triple);
  if (!required) return;
  const archs = parseLipoArchs(runLipo(binPath));
  const missing = required.filter((arch) => !archs.includes(arch));
  if (missing.length > 0) {
    throw new Error(
      `Bundled Node at ${binPath} has Mach-O architectures [${archs.join(", ") || "none"}], which does not match target ${triple} (missing: ${missing.join(", ")}). Set STUDIO_NODE to a matching Node.js binary.`,
    );
  }
}

export function isMatchingNpmStamp(markerPath, npmCliPath, expectedStamp) {
  if (!existsSync(markerPath)) return false;
  try {
    return statSync(npmCliPath).isFile() && readFileSync(markerPath, "utf8").trim() === expectedStamp;
  } catch {
    return false;
  }
}

export function main() {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const triple =
    process.env.TAURI_ENV_TARGET_TRIPLE ||
    /host: (\S+)/.exec(execFileSync("rustc", ["-vV"], { encoding: "utf8" }))?.[1];
  if (!triple) throw new Error("Could not tell the Rust target (is rustc installed?).");

  const isWindows = triple.includes("windows");
  const source = process.env.STUDIO_NODE || process.execPath;
  // Bundle inside Resources/bin (not Contents/MacOS) so macOS LaunchServices never treats
  // spawned Node processes as foreground GUI apps with bouncing Dock icons.
  const binDir = join(root, "src-tauri", "resources", "bin");
  const target = join(binDir, `node${isWindows ? ".exe" : ""}`);
  mkdirSync(binDir, { recursive: true });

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

  if (process.platform === "darwin" && process.env.TAURI_ENV_TARGET_TRIPLE && triple.includes("apple-darwin")) {
    verifyDarwinNodeArch(target, triple);
  }

  // Re-sign bundled Node on macOS release builds with Developer ID + hardened runtime (without
  // get-task-allow, which the upstream Node.js binary ships with and Apple notarization rejects).
  const signingIdentity = (process.env.APPLE_SIGNING_IDENTITY || "").trim();
  if (triple.includes("apple-darwin") && signingIdentity) {
    const entPath = join(root, "src-tauri", "resources", ".node-entitlements.plist");
    writeFileSync(
      entPath,
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.cs.allow-jit</key>
  <true/>
  <key>com.apple.security.cs.allow-unsigned-executable-memory</key>
  <true/>
  <key>com.apple.security.cs.disable-library-validation</key>
  <true/>
</dict>
</plist>
`,
    );
    try {
      execFileSync(
        "codesign",
        ["--force", "--options", "runtime", "--timestamp", "--entitlements", entPath, "--sign", signingIdentity, target],
        { stdio: "inherit" },
      );
      execFileSync("codesign", ["--verify", "--strict", target], { stdio: "inherit" });
      console.log(`Re-signed bundled Node for notarization (${signingIdentity})`);
    } finally {
      rmSync(entPath, { force: true });
    }
  }

  // Locate npm alongside the bundled Node installation.
  const nodeDir = dirname(source);
  const npmCandidates = [
    process.env.STUDIO_NPM_DIR,
    resolve(nodeDir, "..", "lib", "node_modules", "npm"),
    resolve(nodeDir, "node_modules", "npm"),
  ].filter(Boolean);

  const npmSource = npmCandidates.find((d) => existsSync(join(d, "bin", "npm-cli.js")));
  if (!npmSource) {
    throw new Error(`Could not locate npm beside Node (${source}). Set STUDIO_NPM_DIR to npm's package folder.`);
  }

  const npmTarget = join(root, "src-tauri", "resources", "npm");
  const npmVersionMarker = join(npmTarget, ".studio-npm-source");
  const npmSrcPkg = join(npmSource, "package.json");
  const npmSrcStamp = `${npmSource}:${statSync(npmSrcPkg).size}:${Math.trunc(statSync(npmSrcPkg).mtimeMs)}`;
  const npmSame = isMatchingNpmStamp(npmVersionMarker, join(npmTarget, "bin", "npm-cli.js"), npmSrcStamp);

  if (!npmSame) {
    rmSync(npmTarget, { recursive: true, force: true });
    mkdirSync(npmTarget, { recursive: true });
    const SKIP_DIRS = new Set(["docs", "man", "test", "tests", ".github"]);
    cpSync(npmSource, npmTarget, {
      recursive: true,
      dereference: true,
      filter: (src) => {
        const rel = src.slice(npmSource.length).replace(/^[/\\]+/, "");
        if (!rel) return true;
        const first = rel.split(/[/\\]/)[0];
        if (SKIP_DIRS.has(first)) return false;
        return true;
      },
    });
    writeFileSync(npmVersionMarker, npmSrcStamp);
  }

  // Also place a thin `npm` shim beside bundled `node` so both site installs and CLI installers
  // (`npm install -g ...`) use Studio's bundled Node + npm automatically.
  if (isWindows) {
    const cmdShim = join(binDir, "npm.cmd");
    writeFileSync(cmdShim, `@echo off\r\n"%~dp0node.exe" "%~dp0..\\npm\\bin\\npm-cli.js" %*\r\n`);
  } else {
    const shShim = join(binDir, "npm");
    writeFileSync(shShim, `#!/bin/sh\nDIR="$(cd "$(dirname "$0")" && pwd)"\nexec "$DIR/node" "$DIR/../npm/bin/npm-cli.js" "$@"\n`);
    chmodSync(shShim, 0o755);
  }

  console.log(`Bundled Node ${process.version} + npm for ${triple}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
