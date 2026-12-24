/** What a sync does when part of it fails or it is cancelled: nothing half-finished goes live. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../src/desktop/desktop", async (orig) => ({ ...(await orig<object>()), desktopInfo: () => ({ cloud: { apiUrl: "https://cloud.example", appUrl: "https://app.example" } }) }));
import { setSite } from "../src/lib/api";
import { CloudApiError } from "../src/lib/cloud";
import { isOfflineError } from "../src/lib/sync/cloudLink";
import { parsePortableNDJSON, planContentSync } from "../src/lib/sync/contentPlan";
import { checkSync, getSyncStatus, notReadyToPublish, refreshSyncStatus, runSync, type CloudLinkRecord, type SyncCheck } from "../src/lib/sync/engine";
import { planSync, type FileInfo } from "../src/lib/sync/plan";

const link: CloudLinkRecord = { version: 1, projectId: "p1", projectName: "Mine", siteSlug: "live", siteName: "Live", deliveryUrl: "https://c.example/delivery/v1", linkedAt: "", base: { "src/a.astro": "old", "src/b.astro": "old" } };
const file = (path: string, sha256: string): FileInfo => ({ path, sha256, bytes: 3, binary: false });
const header = '{"type":"header","data":{"format":"overtcms-ndjson","formatVersion":1}}\n';
const entry = '{"type":"entry","data":{"id":"e1","postTypeSlug":"posts","locale":"en","status":"published","slug":"hi","draftData":{"title":"Hi"},"publishedData":{"title":"Hi"}}}\n';

const mkCheck = (over: Partial<SyncCheck> = {}): SyncCheck => {
  const here = { "src/a.astro": file("src/a.astro", "new"), "src/b.astro": file("src/b.astro", "old") };
  const cloud = { "src/a.astro": file("src/a.astro", "old"), "src/b.astro": file("src/b.astro", "theirs") };
  const localContent = parsePortableNDJSON(header + entry);
  const cloudContent = parsePortableNDJSON(header);
  return {
    site: "shop",
    link,
    here,
    cloud,
    snapshot: "s".repeat(16),
    plan: planSync(here, cloud, link.base, { binaryUpload: true }),
    caps: { workspaceRawUpload: true, mediaSync: false, staticPublish: true, siteEnvVars: false },
    localContent,
    cloudContent,
    localContentRaw: header + entry,
    contentPlan: planContentSync(localContent, cloudContent, {}),
    ...over,
  };
};

type Call = { url: string; method: string; headers: Headers; body: unknown };
let calls: Call[];
let answer: (c: Call) => Response | Promise<Response> | undefined;
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "Content-Type": "application/json" } });
const went = (part: string) => calls.filter((c) => c.url.includes(part));
/** Not the preview builds a pull starts. */
const publishBuilds = () => went("/workspace-api/v1/build").filter((c) => String(c.body).includes('"publish"'));

beforeEach(() => {
  setSite("shop");
  calls = [];
  answer = () => undefined;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const c: Call = { url: String(input), method: init.method ?? "GET", headers: new Headers(init.headers), body: init.body };
    calls.push(c);
    const custom = await answer(c);
    if (custom) return custom;
    if (c.url.includes("/sync/raw")) return new Response("abc");
    if (c.url.includes("/sync/pull")) return json({ written: ["src/b.astro"], removed: [], skipped: [] });
    if (c.url.includes("/workspace-api/v1/build")) return json({ ok: true });
    if (c.url.includes("/sync/pack-dist")) return new Response("zip");
    if (c.url.includes("/publish-static")) return json({ ok: true, liveUrl: "https://live.example/" });
    if (c.url.includes("/import")) return json({ valid: true, summary: { entries: 1, errors: [] } });
    if (c.url.includes("/v1/studio/sites")) return json({ sites: [{ projectId: "p1", siteSlug: "live", liveSiteUrl: "https://live.example", deliveryUrl: link.deliveryUrl }] });
    return json({ link: null });
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("publishing", () => {
  it("goes live when everything went through, and says for which site and address", async () => {
    const r = await runSync(mkCheck(), { publish: true });
    expect(r).toMatchObject({ pushed: ["src/a.astro"], pulled: ["src/b.astro"], liveUrl: "https://live.example" });
    expect(r.publishError).toBeUndefined();
    const build = JSON.parse(String(publishBuilds()[0]!.body));
    expect(build).toMatchObject({ mode: "publish", siteSlug: "live", siteUrl: "https://live.example" });
    // The app refuses each of these once another site is open.
    for (const c of calls.filter((x) => /workspace-api|cloud-link/.test(x.url) && x.method !== "GET").slice(0, 4)) expect(c.headers.get("X-OvertCMS-Site"), c.url).toBe("shop");
    // Files edited since the comparison are recognised by what they were then.
    expect(JSON.parse(String(went("/sync/pull")[0]!.body)).expected).toEqual({ "src/b.astro": "old" });
  });

  it.each([
    ["a file", (c: Call) => (c.url.includes("/file") && c.method === "PUT" ? json({ error: { message: "no" } }, 400) : undefined), /src\/a\.astro did not go through/],
    ["the content", (c: Call) => (c.url.includes("/import") ? json({ valid: false, summary: { errors: ["bad"] } }) : undefined), /content did not go through/],
    ["an edit made here meanwhile", (c: Call) => (c.url.includes("/sync/pull") ? json({ written: [], removed: [], skipped: [{ path: "src/b.astro", reason: "edited" }] }) : undefined), /src\/b\.astro did not go through/],
  ])("leaves the live site alone when %s fails", async (_what, fail, why) => {
    answer = fail;
    const r = await runSync(mkCheck(), { publish: true });
    expect(r.publishError).toMatch(why);
    expect(r.liveUrl).toBeUndefined();
    expect(went("/publish-static")).toHaveLength(0);
    expect(publishBuilds()).toHaveLength(0);
  });

  it("does not send content whose media could not be uploaded", async () => {
    answer = (c) => {
      if (/\/core\/admin-api\/v1\/sites\/live\/media/.test(c.url)) return c.method === "POST" ? json({ error: { message: "full" } }, 507) : json({ assets: [] });
      if (/\/media/.test(c.url)) return c.url.includes("delivery") ? new Response("img") : json({ assets: [{ id: "m1", filename: "a.png", byteSize: 3, mimeType: "image/png" }] });
      return undefined;
    };
    const base = mkCheck();
    const r = await runSync({ ...base, caps: { ...base.caps, mediaSync: true } }, { publish: true });
    expect(r.mediaFailed).toBe(1);
    expect(r.content?.errors?.[0]).toMatch(/1 media file could not be uploaded/);
    expect(went("/import")).toHaveLength(0);
    expect(went("/publish-static")).toHaveLength(0);
  });

  it("never uploads a build that was cancelled while it ran", async () => {
    const ctrl = new AbortController();
    answer = (c) => {
      if (c.url.includes("/workspace-api/v1/build") && String(c.body).includes("publish")) ctrl.abort();
      return undefined;
    };
    const r = await runSync(mkCheck(), { publish: true, signal: ctrl.signal });
    expect(r.cancelled).toBe(true);
    expect(went("/pack-dist")).toHaveLength(0);
    expect(went("/publish-static")).toHaveLength(0);
    // What did move is remembered, under the site it belongs to.
    expect(went("/cloud-link").find((c) => c.method === "PUT")?.headers.get("X-OvertCMS-Site")).toBe("shop");
  });

  it("publishes only selected local draft entries when publishDrafts lists specific ids", async () => {
    const draft1 = '{"type":"entry","data":{"id":"e1","postTypeSlug":"posts","locale":"en","status":"draft","slug":"hi","draftData":{"title":"Hi"}}}\n';
    const draft2 = '{"type":"entry","data":{"id":"e2","postTypeSlug":"posts","locale":"en","status":"draft","slug":"wip","draftData":{"title":"WIP"}}}\n';
    const published1 = '{"type":"entry","data":{"id":"e1","postTypeSlug":"posts","locale":"en","status":"published","slug":"hi","draftData":{"title":"Hi"},"publishedData":{"title":"Hi"}}}\n';
    const localContent = parsePortableNDJSON(header + draft1 + draft2);
    const cloudContent = parsePortableNDJSON(header + draft1 + draft2);
    const check = mkCheck({
      localContent,
      cloudContent,
      localContentRaw: header + draft1 + draft2,
      contentPlan: planContentSync(localContent, cloudContent, localContent.hashes),
      link: { ...link, contentBase: localContent.hashes, contentSyncedAt: "2026-12-24T00:00:00Z", lastPublishAt: "2026-12-24T00:00:00Z" },
    });
    let published = false;
    answer = (c) => {
      if (c.url.includes("/posts/entries/e1/publish")) {
        published = true;
        return json({ entry: { id: "e1", status: "published", version: 2 } });
      }
      if (c.url.includes("/posts/entries/e1")) {
        return json({ entry: { id: "e1", status: "draft", version: 1 } });
      }
      if (/\/sites\/[^/]+\/export/.test(c.url)) {
        return new Response(header + (published ? published1 : draft1) + draft2);
      }
      return undefined;
    };
    const r = await runSync(check, { publish: true, publishDrafts: ["e1"] });
    expect(r.draftsPublished).toBe(1);
    expect(r.contentPushed).toBeGreaterThan(0);
    expect(r.liveUrl).toBe("https://live.example");
    expect(went("/posts/entries/e1/publish")).toHaveLength(1);
    expect(went("/posts/entries/e2/publish")).toHaveLength(0);
    expect(went("/import").length).toBeGreaterThanOrEqual(2);
  });

  it("says nothing is wrong when nothing failed", () => {
    expect(notReadyToPublish({ pushed: [], pulled: [], failed: [] })).toBeUndefined();
  });
});

describe("comparing", () => {
  it("fails when Cloud cannot say what it takes, instead of assuming it takes nothing", async () => {
    answer = (c) => (c.url.includes("/capabilities") ? json({ error: { message: "Cloud is busy" } }, 503) : c.url.includes("/manifest") ? json({ files: [] }) : c.url.includes("/remote") ? json({ snapshot: "s", files: [] }) : undefined);
    await expect(checkSync(link)).rejects.toThrow(/busy/);
  });

  it("prefers local content on an unpublished site so retrying a first publish never conflicts on site settings", async () => {
    const localSite = '{"type":"site","data":{"name":"Bytenary","defaultLocale":"en","locales":["en"]}}\n';
    const cloudSite = '{"type":"site","data":{"name":"Default","defaultLocale":"en","locales":["en"]}}\n';
    answer = (c) => {
      if (c.url.includes("/capabilities")) return json({ workspaceRawUpload: true, mediaSync: true, staticPublish: true, siteEnvVars: false });
      if (c.url.includes("/manifest")) return json({ files: [] });
      if (c.url.includes("/export.zip") || c.url.includes("/workspace/export")) return new Response("zip");
      if (c.url.includes("/remote")) return json({ snapshot: "s", files: [] });
      if (/\/sites\/[^/]+\/export/.test(c.url)) {
        const isCloud = c.url.includes("/core/") || c.url.includes("cloud-proxy") || c.url.includes("cloud.example");
        return new Response(header + (isCloud ? cloudSite : localSite));
      }
      return undefined;
    };
    const checked = await checkSync({ ...link, lastPublishAt: undefined, contentSyncedAt: undefined, contentBase: undefined });
    expect(checked.contentPlan.conflicts).toEqual([]);
    expect(checked.contentPlan.push.map((i) => i.key)).toContain("site:settings");
  });
});

describe("offline detection", () => {
  it("recognises proxy unreachable, gateway errors, and network failures as offline", () => {
    expect(isOfflineError(new CloudApiError("Can't reach OvertCMS Cloud right now.", 502, "upstream_unreachable"))).toBe(true);
    expect(isOfflineError(new CloudApiError("Offline", 0, "offline"))).toBe(true);
    expect(isOfflineError(new TypeError("Failed to fetch"))).toBe(true);
    expect(isOfflineError(new CloudApiError("Not found", 404, "not_found"))).toBe(false);
    expect(isOfflineError(new CloudApiError("Unauthorized", 401, "unauthorized"))).toBe(false);
  });

  it("reports offline instead of signed-out when Cloud returns 502 during session refresh", async () => {
    answer = (c) => {
      if (c.url.includes("/cloud-link")) return json({ link });
      if (c.url.includes("/v1/auth/refresh")) return json({ error: { code: "upstream_unreachable", message: "Can't reach OvertCMS Cloud right now." } }, 502);
      return undefined;
    };
    await refreshSyncStatus();
    expect(getSyncStatus().phase).toBe("offline");
    expect(getSyncStatus().error).toBeNull();
    // Verify a subsequent healthy refresh clears offline smoothly.
    answer = (c) => {
      if (c.url.includes("/cloud-link")) return json({ link: null });
      if (c.url.includes("/v1/auth/refresh")) return json({ accessToken: "tok", user: { id: "u1", email: "a@b.com" } });
      if (c.url.includes("/v1/auth/me")) return json({ user: { id: "u1", email: "a@b.com" } });
      return undefined;
    };
    await refreshSyncStatus({ silent: true });
    expect(getSyncStatus().phase).toBe("unlinked");
    expect(went("/v1/auth/refresh").length).toBeGreaterThanOrEqual(2);
  });
});
