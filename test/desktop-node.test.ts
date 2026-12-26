import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error: zero-dependency .mjs script without type declarations.
import { resolveNpmCommand } from "../scripts/desktop-admin.mjs";
// @ts-expect-error: zero-dependency .mjs script without type declarations.
import { darwinArchsForTriple, isMatchingNpmStamp, parseLipoArchs, verifyDarwinNodeArch } from "../scripts/desktop-node.mjs";
// @ts-expect-error: zero-dependency .mjs script without type declarations.
import { resolveTemplatesDir } from "../scripts/desktop-templates.mjs";

describe("desktop-node helpers", () => {
  it("maps macOS target triples to expected Mach-O architectures", () => {
    expect(darwinArchsForTriple("aarch64-apple-darwin")).toEqual(["arm64"]);
    expect(darwinArchsForTriple("x86_64-apple-darwin")).toEqual(["x86_64"]);
    expect(darwinArchsForTriple("universal-apple-darwin")).toEqual(["arm64", "x86_64"]);
    expect(darwinArchsForTriple("x86_64-unknown-linux-gnu")).toBeNull();
  });

  it("parses lipo -archs output and verifies single-arch and universal binaries", () => {
    expect(parseLipoArchs("arm64\n")).toEqual(["arm64"]);
    expect(parseLipoArchs("x86_64 arm64 \n")).toEqual(["x86_64", "arm64"]);

    expect(() => verifyDarwinNodeArch("/bin/node", "aarch64-apple-darwin", () => "arm64\n")).not.toThrow();
    expect(() => verifyDarwinNodeArch("/bin/node", "x86_64-apple-darwin", () => "x86_64\n")).not.toThrow();
    expect(() => verifyDarwinNodeArch("/bin/node", "aarch64-apple-darwin", () => "x86_64 arm64\n")).not.toThrow();
    expect(() => verifyDarwinNodeArch("/bin/node", "x86_64-apple-darwin", () => "x86_64 arm64\n")).not.toThrow();
    expect(() => verifyDarwinNodeArch("/bin/node", "universal-apple-darwin", () => "x86_64 arm64\n")).not.toThrow();
    expect(() => verifyDarwinNodeArch("/bin/node", "x86_64-pc-windows-msvc", () => "")).not.toThrow();
  });

  it("rejects mismatched macOS architectures with an actionable STUDIO_NODE hint", () => {
    expect(() => verifyDarwinNodeArch("/bin/node", "x86_64-apple-darwin", () => "arm64\n")).toThrow(/STUDIO_NODE/);
    expect(() => verifyDarwinNodeArch("/bin/node", "aarch64-apple-darwin", () => "x86_64\n")).toThrow(/missing: arm64/);
    expect(() => verifyDarwinNodeArch("/bin/node", "universal-apple-darwin", () => "arm64\n")).toThrow(/missing: x86_64/);
  });

  it("checks npm stamp files with readFileSync instead of spawning cat", () => {
    const src = readFileSync("scripts/desktop-node.mjs", "utf8");
    expect(src).not.toMatch(/execFileSync\(\s*["']cat["']/);

    const dir = mkdtempSync(join(tmpdir(), "desktop-node-"));
    try {
      const marker = join(dir, ".studio-npm-source");
      const npmCli = join(dir, "npm-cli.js");
      expect(isMatchingNpmStamp(marker, npmCli, "stamp-1")).toBe(false);

      writeFileSync(npmCli, "// cli\n");
      writeFileSync(marker, "stamp-1\n");
      expect(isMatchingNpmStamp(marker, npmCli, "stamp-1")).toBe(true);
      expect(isMatchingNpmStamp(marker, npmCli, "stamp-2")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("desktop-admin and build/CI config", () => {
  it("invokes npm via npm_execpath or non-shell fallback without Node DEP0190 shell option", () => {
    const src = readFileSync("scripts/desktop-admin.mjs", "utf8");
    expect(src).not.toMatch(/\bshell\s*:\s*process\.platform/);

    const dir = mkdtempSync(join(tmpdir(), "desktop-admin-"));
    try {
      const cli = join(dir, "npm-cli.js");
      writeFileSync(cli, "// npm cli\n");
      expect(resolveNpmCommand("/usr/bin/node", { npm_execpath: cli }, "win32")).toEqual({
        cmd: "/usr/bin/node",
        args: [cli],
      });
      expect(resolveNpmCommand(join(dir, "missing-node.exe"), { ComSpec: "C:\\Windows\\System32\\cmd.exe" }, "win32")).toEqual({
        cmd: "C:\\Windows\\System32\\cmd.exe",
        args: ["/c", "npm.cmd"],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sets tauri bundle targets to all and enforces RUSTFLAGS -D warnings in CI", () => {
    const conf = JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8")) as { bundle?: { targets?: unknown } };
    expect(conf.bundle?.targets).toBe("all");

    const ci = readFileSync(".github/workflows/ci.yml", "utf8");
    expect(ci).toMatch(/RUSTFLAGS:\s*"-D warnings"/);
  });
});

describe("desktop-templates helpers", () => {
  it("resolves STUDIO_TEMPLATES_DIR explicitly or discovers sibling template checkouts", () => {
    const dir = mkdtempSync(join(tmpdir(), "desktop-tpl-"));
    try {
      const studioRoot = join(dir, "studio");
      const siblingTemplates = join(dir, "templates");
      mkdirSync(studioRoot, { recursive: true });
      mkdirSync(siblingTemplates, { recursive: true });
      writeFileSync(join(siblingTemplates, "registry.json"), "{}");

      expect(resolveTemplatesDir(studioRoot, {})).toEqual({ dir: siblingTemplates, explicit: false });
      expect(resolveTemplatesDir(studioRoot, { STUDIO_TEMPLATES_DIR: join(dir, "custom") })).toEqual({
        dir: join(dir, "custom"),
        explicit: true,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
