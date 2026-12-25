/** The file installed apps update from: public download addresses of this release, for both Macs. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
// @ts-expect-error: a zero-dependency .mjs script without type declarations.
import { rewriteManifest, verifyManifest } from "../scripts/updater-manifest.mjs";

const repo = "OvertCMS/studio";
const tag = "v1.2.3";
const assets = [
  { id: 11, name: "OvertCMS.Studio_aarch64.app.tar.gz", state: "uploaded", size: 9 },
  { id: 12, name: "OvertCMS.Studio_x64.app.tar.gz", state: "uploaded", size: 9 },
  { id: 13, name: "latest.json", state: "uploaded", size: 9 },
];
const release = { repo, tag, assets };
const api = (id: number, r = repo) => `https://api.github.com/repos/${r}/releases/assets/${id}`;
const manifest = (arm = api(11), intel = api(12)) => ({ version: "1.2.3", notes: "n", platforms: { "darwin-aarch64": { signature: "a", url: arm }, "darwin-x86_64": { signature: "b", url: intel } } });

describe("latest.json", () => {
  it("turns the build's API addresses into public downloads that pass the check, keeping the rest", () => {
    const next = rewriteManifest(manifest(), release);
    expect(next.platforms["darwin-aarch64"]).toEqual({ signature: "a", url: `https://github.com/${repo}/releases/download/${tag}/OvertCMS.Studio_aarch64.app.tar.gz` });
    expect(next).toMatchObject({ version: "1.2.3", notes: "n" });
    expect(() => verifyManifest(next, release)).not.toThrow();
    // Run again (a job retried), it stays as it is.
    expect(rewriteManifest(next, release)).toEqual(next);
  });

  it("refuses an address that is not a file of this release", () => {
    expect(() => rewriteManifest(manifest(api(99)), release)).toThrow(/darwin-aarch64/);
    expect(() => rewriteManifest(manifest(api(11, "someone/else")), release)).toThrow(/not a file of release/);
  });

  it("fails on API addresses, another version, a missing Mac, a missing or unfinished file, and one file for both", () => {
    const good = rewriteManifest(manifest(), release);
    expect(() => verifyManifest(manifest(), release)).toThrow(/not a published download/);
    expect(() => verifyManifest({ ...good, version: "1.2.2" }, release)).toThrow(/version/);
    expect(() => verifyManifest({ ...good, platforms: { "darwin-aarch64": good.platforms["darwin-aarch64"] } }, release)).toThrow(/darwin-x86_64/);
    expect(() => verifyManifest(good, { ...release, assets: assets.slice(1) })).toThrow(/darwin-aarch64/);
    expect(() => verifyManifest(good, { ...release, assets: assets.map((a) => ({ ...a, state: "starter" })) })).toThrow(/did not finish/);
    expect(() => verifyManifest(rewriteManifest(manifest(api(11), api(11)), release), release)).toThrow(/same file/);
  });

  it("the release only runs for a version tag, and rewrites before it verifies", () => {
    const yml = readFileSync(".github/workflows/release.yml", "utf8");
    expect(yml).toMatch(/\n  verify:\n[^]*?\n    if: startsWith\(github\.ref, 'refs\/tags\/v'\)\n    runs-on/);
    expect(yml.indexOf("updater-manifest.mjs rewrite")).toBeGreaterThan(yml.indexOf("needs: [verify, publish-tauri]"));
    expect(yml.indexOf("updater-manifest.mjs verify")).toBeGreaterThan(yml.indexOf("updater-manifest.mjs rewrite"));
  });
});
