#!/usr/bin/env node
/**
 * The release's latest.json, which installed apps read to update themselves (release.yml).
 *
 *   node scripts/updater-manifest.mjs rewrite   gives each platform its public download address
 *   node scripts/updater-manifest.mjs verify    fails unless the uploaded file is right for both Macs
 *
 * tauri-action writes `https://api.github.com/repos/<repo>/releases/assets/<id>` addresses; apps need
 * `https://github.com/<repo>/releases/download/<tag>/<file>`. Reads REPO, TAG, RELEASE_ID and
 * GH_TOKEN (used by `gh`). Zero dependencies; the unit test is test/updater-manifest.test.ts.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const PLATFORMS = ["darwin-aarch64", "darwin-x86_64", "windows-x86_64"];

export const downloadUrl = (repo, tag, name) => `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`;

/** The release's file a manifest address stands for: by asset id, or a public address of this very release. */
function assetOf(url, { repo, tag, assets }) {
  const id = new RegExp(`^https://api\\.github\\.com/repos/${repo.replace(/[.]/g, "\\.")}/releases/assets/(\\d+)$`, "i").exec(url)?.[1];
  return assets.find((a) => (id ? String(a.id) === id : downloadUrl(repo, tag, a.name) === url));
}

/** The manifest with public addresses. Throws on one that is not a file of this release. */
export function rewriteManifest(manifest, release) {
  const platforms = {};
  for (const [name, entry] of Object.entries(manifest.platforms ?? {})) {
    const asset = assetOf(entry.url, release);
    if (!asset) throw new Error(`latest.json: the address for "${name}" is not a file of release ${release.tag}: ${entry.url}`);
    platforms[name] = { ...entry, url: downloadUrl(release.repo, release.tag, asset.name) };
  }
  return { ...manifest, platforms };
}

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const decode = (s) => (typeof s === "string" && s.trim() && BASE64.test(s.trim()) ? Buffer.from(s.trim(), "base64") : null);

/** The id of the key in a minisign file (a public key or a signature), which Tauri keeps in base64; null if it is not one. */
export function signingKeyId(file, bytes) {
  const line = decode(file)?.toString("utf8").split(/\r?\n/)[1];
  const data = decode(line);
  // Two bytes of algorithm, then eight of key id.
  return data?.length === bytes ? data.subarray(2, 10).toString("hex") : null;
}
const PUBLIC_KEY_BYTES = 42;
const SIGNATURE_BYTES = 74;

/** Throws unless every platform can be downloaded from this release, signed with the key apps check, and both Macs are there. */
export function verifyManifest(manifest, { repo, tag, assets, pubkey }) {
  const appKey = signingKeyId(pubkey, PUBLIC_KEY_BYTES);
  if (!appKey) throw new Error("tauri.conf.json has no valid updater public key.");
  const version = tag.replace(/^v/, "");
  if (manifest.version !== version) throw new Error(`latest.json version "${manifest.version}" != "${version}"`);
  for (const name of new Set([...PLATFORMS, ...Object.keys(manifest.platforms ?? {})])) {
    const entry = manifest.platforms?.[name];
    if (!entry?.signature || !entry.url) throw new Error(`latest.json missing required platform "${name}"`);
    const key = signingKeyId(entry.signature, SIGNATURE_BYTES);
    if (!key) throw new Error(`latest.json: the signature for "${name}" is not a valid one.`);
    if (key !== appKey) throw new Error(`latest.json: "${name}" was signed with another key than the one installed apps check, so they would refuse the update.`);
    const asset = assets.find((a) => downloadUrl(repo, tag, a.name) === entry.url);
    if (!asset) throw new Error(`latest.json URL for "${name}" is not a published download of ${tag}: ${entry.url}`);
    if ((asset.state && asset.state !== "uploaded") || !asset.size) throw new Error(`${asset.name} did not finish uploading.`);
  }
  // Each platform must point to its own distinct build artifact.
  const urls = PLATFORMS.map((p) => manifest.platforms[p].url);
  if (new Set(urls).size !== urls.length) {
    throw new Error(`latest.json gives multiple platforms the same file: ${urls.join(", ")}`);
  }
}

const gh = (...args) => execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

function main(step) {
  const { REPO: repo, TAG: tag, RELEASE_ID: id } = process.env;
  if (!repo || !tag || !id || !["rewrite", "verify"].includes(step)) throw new Error("Usage: REPO=… TAG=… RELEASE_ID=… updater-manifest.mjs rewrite|verify");
  const assets = JSON.parse(gh("api", "--paginate", "--slurp", `repos/${repo}/releases/${id}/assets?per_page=100`)).flat();
  const { pubkey } = JSON.parse(readFileSync(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8")).plugins.updater;
  const release = { repo, tag, assets, pubkey };
  const latest = assets.find((a) => a.name === "latest.json");
  if (!latest) throw new Error(`latest.json was not uploaded to draft release ${tag}`);
  const manifest = JSON.parse(gh("api", "-H", "Accept: application/octet-stream", `repos/${repo}/releases/assets/${latest.id}`));
  if (step === "verify") {
    verifyManifest(manifest, release);
    console.log(`Verified latest.json v${manifest.version}: ${Object.keys(manifest.platforms).join(", ")}.`);
    return;
  }
  const next = rewriteManifest(manifest, release);
  // Checked before the uploaded one is replaced.
  verifyManifest(next, release);
  const file = join(mkdtempSync(join(tmpdir(), "latest-")), "latest.json");
  writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`);
  gh("release", "upload", tag, file, "--clobber", "--repo", repo);
  console.log(`latest.json now points at the public downloads of ${tag}.`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv[2]);
