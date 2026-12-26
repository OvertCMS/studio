/** What a sync does when part of it fails or it is cancelled: nothing half-finished goes live. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("react", async (orig) => ({ ...(await orig<object>()), useSyncExternalStore: (_sub: unknown, get: () => unknown) => get() }));
vi.mock("../src/desktop/desktop", async (orig) => ({ ...(await orig<object>()), isDesktop: () => true, desktopInfo: () => ({ cloud: { apiUrl: "https://cloud.example", appUrl: "https://app.example" } }) }));
import { setSite } from "../src/lib/api";
import { CloudApiError, type CloudStudioSite } from "../src/lib/cloud";
import { store } from "../src/lib/store";
import { isOfflineError } from "../src/lib/sync/cloudLink";
import { parsePortableNDJSON, planContentSync } from "../src/lib/sync/contentPlan";
import { accountMismatchText, checkSync, envDiff, getSyncStatus, importCloudSite, isAccessDeniedError, isAccountMismatch, isSyncRunning, notReadyToPublish, refreshSyncStatus, runSync, unlinkSite, useSyncStatus, type CloudLinkRecord, type SyncCheck } from "../src/lib/sync/engine";
import { planSync, type FileInfo } from "../src/lib/sync/plan";
import { resetWorkspacePreview, setWorkspacePreviewStatus, workspaceApi, workspacePreviewState } from "../src/lib/workspace";

const link: CloudLinkRecord = { version: 1, projectId: "p1", projectName: "Mine", siteSlug: "live", siteName: "Live", deliveryUrl: "https://c.example/delivery/v1", linkedAt: "", base: { "src/a.astro": "old", "src/b.astro": "old" } };
const file = (path: string, sha256: string): FileInfo => ({ path, sha256, bytes: 3, binary: false });
const header = '{"type":"header","data":{"format":"overtcms-ndjson","formatVersion":1}}\n';
const entry = '{"type":"entry","data":{"id":"e1","postTypeSlug":"posts","locale":"en","status":"published","slug":"hi","draftData":{"title":"Hi"},"publishedData":{"title":"Hi"}}}\n';

/** What a sync finds when it looks again: by default nothing moved since the comparison. */
let compared: SyncCheck;
const mkCheck = (over: Partial<SyncCheck> = {}): SyncCheck => (compared = newCheck(over));
const newCheck = (over: Partial<SyncCheck>): SyncCheck => {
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
const onCloud = (c: Call) => c.url.includes("cloud.example");
const isContentExport = (c: Call) => /\/sites\/[^/]+\/export/.test(c.url);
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
    if (c.url.includes("/sync/manifest")) return json({ files: Object.values(compared.here) });
    if (c.url.includes("/sync/remote")) return json({ snapshot: "f".repeat(16), files: Object.values(compared.cloud) });
    if (isContentExport(c)) {
      const snap = onCloud(c) ? compared.cloudContent : compared.localContent;
      return new Response([{ type: "header", data: {} }, ...Object.values(snap.mediaById).map((m) => m.raw), ...Object.values(snap.records).map((r) => r.raw)].map((r) => JSON.stringify(r)).join("\n"));
    }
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
    const localContent = parsePortableNDJSON(`${header}{"type":"media","data":{"id":"m1","sha256":"s1","filename":"a.png","byteSize":3,"mimeType":"image/png"}}\n${entry.replaceAll('{"title":"Hi"}', '{"title":"Hi","image":{"assetId":"m1"}}')}`);
    const base = mkCheck({ localContent, contentPlan: planContentSync(localContent, parsePortableNDJSON(header), {}) });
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
      if (isContentExport(c) && !onCloud(c)) {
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

  it("reports platform-neutral export failure messages for this computer and Cloud", async () => {
    const setupExports = (failLocal: boolean, failCloud: boolean) => {
      answer = (c) => {
        if (c.url.includes("/capabilities")) return json({ workspaceRawUpload: true, mediaSync: true, staticPublish: true, siteEnvVars: false });
        if (c.url.includes("/manifest")) return json({ files: [] });
        if (c.url.includes("/export.zip") || c.url.includes("/workspace/export")) return new Response("zip");
        if (c.url.includes("/remote")) return json({ snapshot: "s", files: [] });
        if (/\/sites\/[^/]+\/export/.test(c.url)) {
          const isCloud = c.url.includes("/core/") || c.url.includes("cloud-proxy") || c.url.includes("cloud.example");
          if ((isCloud && failCloud) || (!isCloud && failLocal)) return json({ error: { message: "export failed" } }, 500);
          return new Response(header);
        }
        return undefined;
      };
    };

    setupExports(true, false);
    const localFail = await checkSync(link);
    expect(localFail.contentExportError).toBe("Could not read content from this computer; only code files were compared so no edits are overwritten.");
    expect(localFail.contentExportError).not.toContain("this Mac");

    setupExports(true, true);
    const bothFail = await checkSync(link);
    expect(bothFail.contentExportError).toBe("Could not read content from this computer and Cloud; only code files were compared so no edits are overwritten.");

    setupExports(false, true);
    const cloudFail = await checkSync(link);
    expect(cloudFail.contentExportError).toBe("Could not read content from Cloud; only code files were compared so no edits are overwritten.");
  });

  it("prefers local content on an unpublished site so retrying a first publish never conflicts on site settings", async () => {
    const localSite = '{"type":"site","data":{"name":"Field Notes","defaultLocale":"en","locales":["en"]}}\n';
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
    const checked = await checkSync({ ...link, origin: "new", lastPublishAt: undefined, contentSyncedAt: undefined, contentBase: undefined });
    expect(checked.contentPlan.conflicts).toEqual([]);
    expect(checked.contentPlan.push.map((i) => i.key)).toContain("site:settings");
    // A live site with work of its own never loses to what is here by itself.
    for (const origin of ["existing", "cloud", undefined] as const) {
      const other = await checkSync({ ...link, origin, lastPublishAt: undefined, contentSyncedAt: undefined, contentBase: undefined });
      expect(other.contentPlan.conflicts.map((i) => i.key), String(origin)).toEqual(["site:settings"]);
      expect(other.contentPlan.push, String(origin)).toEqual([]);
    }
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

describe("what a sync may do", () => {
  const draft = '{"type":"entry","data":{"id":"e1","postTypeSlug":"posts","locale":"en","status":"draft","slug":"hi","draftData":{"title":"Hi"}}}\n';
  const contentOf = (here: string, cloud: string, base: Record<string, string>) => {
    const localContent = parsePortableNDJSON(header + here);
    const cloudContent = parsePortableNDJSON(header + cloud);
    return { localContent, cloudContent, localContentRaw: header + here, contentPlan: planContentSync(localContent, cloudContent, base) };
  };
  const saved = () => JSON.parse(String(went("/cloud-link").filter((c) => c.method === "PUT").at(-1)!.body)) as CloudLinkRecord;

  it("syncing without publishing never publishes a draft", async () => {
    const r = await runSync(mkCheck(contentOf(draft, "", {})), { content: true, publish: false, publishDrafts: true });
    expect(went("/publish")).toHaveLength(0);
    expect(r.draftsPublished).toBeUndefined();
  });

  it("stops and says so when publishing drafts brings up a conflict", async () => {
    const theirs = draft.replace('"Hi"', '"Theirs"');
    const old = parsePortableNDJSON(header + draft);
    const c = contentOf(draft, draft, old.hashes);
    // The live entry changed since the last sync, and so does the one here once its draft is published.
    const cloudContent = parsePortableNDJSON(header + theirs);
    let done = false;
    answer = (x) => {
      if (x.url.includes("/posts/entries/e1/publish")) return (done = true), json({ entry: { id: "e1", status: "published", version: 2 } });
      if (x.url.includes("/posts/entries/e1")) return json({ entry: { id: "e1", status: "draft", version: 1 } });
      if (isContentExport(x) && !onCloud(x)) return new Response(header + (done ? entry : draft));
      return undefined;
    };
    const check = mkCheck({ ...c, cloudContent, link: { ...link, contentBase: old.hashes } });
    const r = await runSync(check, { publish: true, publishDrafts: true });
    expect(r.conflicts).toHaveLength(1);
    expect(r.publishError).toMatch(/changed both here and on your live site/);
    expect(went("/import")).toHaveLength(0);
    expect(went("/publish-static")).toHaveLength(0);
  });

  it("deletes a redirect on the live site only when the person said so", async () => {
    const redirect = '{"type":"redirect","data":{"id":"r1","fromPath":"/old","toPath":"/new","statusCode":301}}\n';
    const both = parsePortableNDJSON(header + redirect);
    const check = () => mkCheck({ ...contentOf("", redirect, both.hashes), link: { ...link, contentBase: both.hashes } });
    const key = check().contentPlan.deletedHere[0]!.key;
    await runSync(check(), { publish: true });
    expect(went("/redirects/")).toHaveLength(0);
    const r = await runSync(check(), { publish: true, deleteLive: [key] });
    expect(went("/redirects/r1").map((c) => c.method)).toEqual(["DELETE"]);
    expect(r.redirectsDeleted).toBe(1);
    expect(saved().contentBase).not.toHaveProperty([key]);
  });

  it("refuses a second run while one is going", async () => {
    const first = runSync(mkCheck(), { publish: true });
    expect(isSyncRunning()).toBe(true);
    await expect(runSync(mkCheck(), { publish: true })).rejects.toThrow(/still running/);
    await first;
    expect(isSyncRunning()).toBe(false);
  });

  it("stopped while the site is being sent: it never claims nothing went live", async () => {
    const ctrl = new AbortController();
    answer = (c) => {
      if (!c.url.includes("/publish-static")) return undefined;
      ctrl.abort();
      return Promise.reject(new DOMException("Aborted", "AbortError"));
    };
    const r = await runSync(mkCheck(), { publish: true, signal: ctrl.signal });
    expect(r).toMatchObject({ cancelled: true, maybeLive: true });
    expect(r.publishError).toBeUndefined();
  });

  describe("environment variables", () => {
    const caps = { workspaceRawUpload: true, mediaSync: false, staticPublish: true, siteEnvVars: true };
    const vars = [{ key: "API_TOKEN", value: "hunter2", digest: "d2" }];

    it("sees an edited value, and never takes a link without digests for an edit", () => {
      expect(envDiff(vars, { syncedEnvKeys: ["API_TOKEN"], envDigests: { API_TOKEN: "d2" } })).toMatchObject({ changed: 0, stale: [] });
      expect(envDiff(vars, { syncedEnvKeys: ["API_TOKEN"], envDigests: { API_TOKEN: "d1" } })).toMatchObject({ changed: 1, stale: ["API_TOKEN"] });
      expect(envDiff(vars, { syncedEnvKeys: ["API_TOKEN"] })).toMatchObject({ changed: 0, stale: ["API_TOKEN"] });
      expect(envDiff([], { syncedEnvKeys: ["API_TOKEN"], envDigests: { API_TOKEN: "d2" } })).toMatchObject({ changed: 1, removed: ["API_TOKEN"] });
    });

    it("remembers the digest once Cloud has the value, never the value", async () => {
      answer = (c) => (c.url.includes("/sync-payload") ? json({ vars }) : c.url.includes("/workspace/env") ? json({ vars: [] }) : undefined);
      await runSync(mkCheck({ caps }), { publish: true });
      expect(saved()).toMatchObject({ syncedEnvKeys: ["API_TOKEN"], envDigests: { API_TOKEN: "d2" } });
      expect(JSON.stringify(saved())).not.toContain("hunter2");
    });

    it("a Member, who may not change them, still publishes and is told", async () => {
      answer = (c) => (c.url.includes("/sync-payload") ? json({ vars }) : c.url.includes("/workspace/env") ? json({ error: { message: "Forbidden" } }, 403) : undefined);
      const r = await runSync(mkCheck({ caps }), { publish: true });
      expect(r.liveUrl).toBe("https://live.example");
      expect(r.envWarning).toMatch(/Owner or Admin/);
      expect(saved().envDigests ?? {}).toEqual({});
      // Anything else that goes wrong with them still keeps the site from going live without them.
      calls = [];
      answer = (c) => (c.url.includes("/sync-payload") ? json({ vars }) : c.url.includes("/workspace/env") ? json({ error: { message: "Busy" } }, 500) : undefined);
      expect((await runSync(mkCheck({ caps }), { publish: true })).publishError).toMatch(/environment variables/);
      expect(went("/publish-static")).toHaveLength(0);
    });
  });
});

describe("importing a published site", () => {
  const PAGE = "0198c1d2-aaaa-7000-8000-000000000001";
  const IMG = "0198c1d2-bbbb-7000-8000-000000000002";
  const from = { key: "p1:live", projectId: "p1", projectName: "Mine", siteSlug: "live", name: "Live", liveSiteUrl: "https://live.example", deliveryUrl: "https://c.example/delivery/v1" } as CloudStudioSite;
  const record = (id: string, img: string) => JSON.stringify({ type: "entry", data: { id, postTypeSlug: "pages", locale: "en", status: "published", slug: "home", draftData: { image: { assetId: img } }, publishedData: { image: { assetId: img } } } });
  const mediaRecord = (id: string) => JSON.stringify({ type: "media", data: { id, sha256: "s1", filename: "a.png", mimeType: "image/png", url: `/delivery/v1/media/${id}` } });
  const cloudText = `${header}${mediaRecord(IMG)}\n${record(PAGE, IMG)}\n`;
  let imported: string;
  const serve = (over: (c: Call) => Response | undefined = () => undefined) => async (c: Call) => {
    const special = over(c);
    if (special) return special;
    const cloud = c.url.includes("/core/") || c.url.includes("cloud.example");
    if (c.url.includes("/clone-site/")) return json({ ok: true });
    if (c.url.includes("/clone-site")) return json({ ok: true, folder: "/tmp/live", slug: "live-2" });
    if (/\/sites\/[^/]+\/export/.test(c.url)) return new Response(cloud ? cloudText : imported.replaceAll(IMG, "m-here"));
    if (c.url.includes("/workspace/export") || c.url.includes("/export.zip")) return new Response("zip");
    if (c.url.includes("/import")) {
      imported = await (c.body as Blob).text();
      return json({ valid: true, summary: { entries: 1, errors: [] } });
    }
    if (c.url.includes("/media/") && c.method === "GET") return new Response("img");
    if (c.url.includes("/media")) return c.method === "POST" ? json({ asset: { id: "m-here", filename: "a.png" } }) : json({ assets: [{ id: "m-here", sha256: "s1", filename: "a.png", url: "/delivery/v1/media/m-here" }] });
    if (c.url.includes("/manifest")) return json({ files: [file("src/a.astro", "same"), file("package.json", "mine")] });
    if (c.url.includes("/remote")) return json({ snapshot: "s", files: [file("src/a.astro", "same"), file("package.json", "theirs")] });
    return undefined;
  };
  /** Media goes up with XMLHttpRequest (it reports progress): the same answers as fetch. */
  class Upload {
    status = 0;
    responseText = "";
    upload = {};
    onload = () => undefined;
    private url = "";
    open(_m: string, url: string) { this.url = url; }
    setRequestHeader() {}
    send(body: FormData) {
      void fetch(this.url, { method: "POST", body }).then(async (r) => {
        this.status = r.status;
        this.responseText = await r.text();
        this.onload();
      });
    }
  }
  beforeEach(() => vi.stubGlobal("XMLHttpRequest", Upload));
  const puts = () => went("/cloud-link").filter((c) => c.method === "PUT");

  it("brings code and content into a site of its own, then links it with what both have in common", async () => {
    answer = serve() as typeof answer;
    const res = await importCloudSite(from, "/tmp");
    expect(res).toEqual({ slug: "live-2", mediaFailed: [] });
    // Its entries do not take the ids of the site here it may have been published from.
    expect(imported).not.toContain(PAGE);
    // Written once, last, for the new site.
    expect(puts()).toHaveLength(1);
    expect(calls.at(-1)).toBe(puts()[0]);
    expect(puts()[0]!.headers.get("X-OvertCMS-Site")).toBe("live-2");
    const l = JSON.parse(String(puts()[0]!.body)) as CloudLinkRecord;
    expect(l).toMatchObject({ origin: "cloud", siteSlug: "live", projectId: "p1", base: { "src/a.astro": "same" } });
    expect(l.base).not.toHaveProperty(["package.json"]);
    expect(l.contentSyncedAt && l.lastPublishAt).toBeTruthy();
    expect(Object.keys(l.contentBase!)).toEqual([`entry:${PAGE}`]);
    expect(Object.values(l.entryIds!)).toEqual([PAGE]);
    // Nothing was sent to Cloud.
    expect(calls.filter((c) => c.url.includes("cloud.example") && !["GET", "HEAD"].includes(c.method) && !c.url.includes("/auth/"))).toEqual([]);
  });

  it.each([
    ["the content is refused", (c: Call) => (c.url.includes("/import") ? json({ valid: false, summary: { errors: ["bad"] } }) : undefined)],
    ["the folder cannot be read afterwards", (c: Call) => (c.url.includes("/manifest") ? json({ error: { message: "gone" } }, 500) : undefined)],
  ])("leaves no link and takes the site back when %s", async (_what, fail) => {
    answer = serve(fail) as typeof answer;
    await expect(importCloudSite(from, "/tmp")).rejects.toThrow();
    expect(puts()).toHaveLength(0);
    expect(went("/clone-site/live-2").map((c) => c.method)).toEqual(["DELETE"]);
    expect(isSyncRunning()).toBe(false);
  });

  it("names a media file that could not be fetched, and still brings the site", async () => {
    answer = serve((c) => (/\/media\/[^?]+/.test(c.url) && c.method === "GET" ? json({ error: { message: "gone" } }, 404) : undefined)) as typeof answer;
    expect((await importCloudSite(from, "/tmp")).mediaFailed).toEqual(["a.png"]);
    expect(puts()).toHaveLength(1);
  });
});

describe("site isolation, preview status, and draft publish recovery", () => {
  afterEach(() => {
    vi.useRealTimers();
    store.slug = null;
    store.site = null;
    store.sites = [];
    resetWorkspacePreview();
  });

  it("discards stale readLinkOnce() responses if the active site changed while awaiting", async () => {
    let resolveLink!: (r: Response) => void;
    answer = (c) => {
      if (c.url.includes("/cloud-link")) {
        return new Promise<Response>((res) => {
          resolveLink = res;
        });
      }
      return undefined;
    };
    setSite("site-a");
    useSyncStatus();
    setSite("site-b");
    resolveLink(json({ link }));
    await new Promise((r) => setTimeout(r, 0));
    expect(getSyncStatus().link).toBeNull();
  });

  it("tracks SyncStatus.siteKey, clears stale link/summary/error immediately on site switch, and refreshes in unlinkSite()", async () => {
    answer = (c) => {
      if (c.url.includes("/cloud-link") && c.method === "GET") return json({ link: currentSiteIs("site-a") ? link : null });
      if (c.url.includes("/cloud-link") && c.method === "DELETE") return json({ link: null });
      if (c.url.includes("/v1/auth/refresh")) return json({ accessToken: "tok", user: { id: "u1", email: "a@b.com" } });
      if (c.url.includes("/v1/auth/me")) return json({ user: { id: "u1", email: "a@b.com" } });
      if (c.url.includes("/capabilities")) return json({ workspaceRawUpload: true, mediaSync: false, staticPublish: true, siteEnvVars: false });
      if (c.url.includes("/manifest")) return json({ files: [] });
      if (c.url.includes("/workspace/export") || c.url.includes("/export.zip")) return new Response("zip");
      if (c.url.includes("/remote")) return json({ snapshot: "s".repeat(16), files: [] });
      if (isContentExport(c)) return new Response(header);
      return undefined;
    };
    let activeSlug = "site-a";
    const currentSiteIs = (s: string) => activeSlug === s;
    setSite("site-a");
    await refreshSyncStatus();
    expect(getSyncStatus().siteKey).toBe("site-a");
    expect(getSyncStatus().link).toEqual({ ...link, accountEmail: "a@b.com", accountUserId: "u1" });
    expect(getSyncStatus().summary).not.toBeNull();

    activeSlug = "site-b";
    setSite("site-b");
    const pending = refreshSyncStatus();
    // Synchronously cleared before async linkStore.get() resolves.
    expect(getSyncStatus().siteKey).toBe("site-b");
    expect(getSyncStatus().link).toBeNull();
    expect(getSyncStatus().summary).toBeNull();
    expect(getSyncStatus().error).toBeNull();
    await pending;
    expect(getSyncStatus().phase).toBe("unlinked");

    // unlinkSite() clears and triggers refreshSyncStatus().
    activeSlug = "site-a";
    setSite("site-a");
    await refreshSyncStatus();
    expect(getSyncStatus().link).toEqual({ ...link, accountEmail: "a@b.com", accountUserId: "u1" });
    activeSlug = "none";
    await unlinkSite();
    expect(getSyncStatus().phase).toBe("unlinked");
    expect(getSyncStatus().link).toBeNull();
  });

  it("updates workspace preview with local:<site> while preserving previewUrl and updates store.sites baseUrl", async () => {
    setSite("shop");
    store.slug = "shop";
    store.site = { id: "s1", name: "Shop", slug: "shop", defaultLocale: "en", locales: ["en"], baseUrl: "" } as typeof store.site;
    store.sites = [{ id: "s1", name: "Shop", slug: "shop", defaultLocale: "en", locales: ["en"], baseUrl: "" }] as typeof store.sites;
    setWorkspacePreviewStatus("local:shop", { previewUrl: "http://127.0.0.1:4321", published: false });
    answer = (c) => {
      if (c.url.includes("/sites/shop") && c.method === "PATCH") {
        return json({ site: { ...store.site, baseUrl: "https://live.example" } });
      }
      return undefined;
    };

    const r = await runSync(mkCheck(), { publish: true });
    expect(r.liveUrl).toBe("https://live.example");
    expect(workspacePreviewState()).toMatchObject({
      siteKey: "local:shop",
      previewUrl: "http://127.0.0.1:4321",
      liveUrl: "https://live.example",
      published: true,
      hasUnpublishedCode: false,
    });
    await vi.waitFor(() => {
      expect(store.site?.baseUrl).toBe("https://live.example");
      expect(store.sites[0]?.baseUrl).toBe("https://live.example");
    });
  });

  it("still refreshes store inPlace and reports draftsPublished when a later draft fails to publish", async () => {
    const draft1 = '{"type":"entry","data":{"id":"e1","postTypeSlug":"posts","locale":"en","status":"draft","slug":"hi","draftData":{"title":"Hi"}}}\n';
    const draft2 = '{"type":"entry","data":{"id":"e2","postTypeSlug":"posts","locale":"en","status":"draft","slug":"two","draftData":{"title":"Two"}}}\n';
    const localContent = parsePortableNDJSON(header + draft1 + draft2);
    const cloudContent = parsePortableNDJSON(header);
    setSite("shop");
    store.slug = "shop";
    const refreshSpy = vi.spyOn(store, "refreshInPlace").mockResolvedValue(undefined);
    answer = (c) => {
      if (c.url.includes("/posts/entries/e1/publish")) return json({ entry: { id: "e1", status: "published", version: 2 } });
      if (c.url.includes("/posts/entries/e1")) return json({ entry: { id: "e1", status: "draft", version: 1 } });
      if (c.url.includes("/posts/entries/e2")) return json({ error: { message: "Locked" } }, 423);
      return undefined;
    };
    const r = await runSync(
      mkCheck({ localContent, cloudContent, localContentRaw: header + draft1 + draft2, contentPlan: planContentSync(localContent, cloudContent, {}) }),
      { publish: true, publishDrafts: ["e1", "e2"] },
    );
    expect(r.draftsPublished).toBe(1);
    expect(r.content?.errors?.[0]).toMatch(/Could not publish local drafts/);
    expect(refreshSpy).toHaveBeenCalledTimes(1);
    refreshSpy.mockRestore();
  });

  it("schedules sync refresh when workspaceApi.revert() completes", async () => {
    vi.useFakeTimers();
    setSite("shop");
    answer = (c) => {
      if (c.url.includes("/workspace-api/v1/revert")) return json({ initialized: true, hasPreview: false, fileCount: 1 });
      if (c.url.includes("/cloud-link")) return json({ link: null });
      return undefined;
    };
    await workspaceApi.revert("abc1234");
    await vi.advanceTimersByTimeAsync(450);
    expect(went("/cloud-link").length).toBeGreaterThanOrEqual(1);
  });

  it("detects account mismatch upfront and on legacy not_org_member 403s", async () => {
    expect(isAccountMismatch({ accountEmail: "owner@example.com", accountUserId: "u1" }, { id: "u2", email: "other@example.com" })).toBe(true);
    expect(isAccountMismatch({ accountEmail: "Owner@Example.com", accountUserId: "u1" }, { id: "u1", email: "owner@example.com" })).toBe(false);
    expect(isAccountMismatch({}, { id: "u1", email: "owner@example.com" })).toBe(false);
    expect(isAccessDeniedError(new CloudApiError("no access", 403, "not_org_member"))).toBe(true);
    expect(isAccessDeniedError(new CloudApiError("role error", 403, "insufficient_role"))).toBe(false);

    expect(accountMismatchText({ siteName: "Bytenary", accountEmail: "owner@example.com" }, "other@example.com")).toContain("published under owner@example.com");
    expect(accountMismatchText({ siteName: "Bytenary" }, "other@example.com")).toContain("other@example.com does not have access to Bytenary");

    // Upfront mismatch on saved link with accountEmail/accountUserId sets phase="wrong-account" without calling checkSync.
    setSite("site-mismatch");
    store.slug = "site-mismatch";
    const ownedLink: CloudLinkRecord = { ...link, siteName: "Bytenary", accountEmail: "owner@example.com", accountUserId: "u-owner" };
    answer = (c) => {
      if (c.url.includes("/cloud-link")) return json({ link: ownedLink });
      if (c.url.includes("/v1/auth/refresh")) return json({ accessToken: "tok", user: { id: "u-other", email: "other@example.com", name: "Other" } });
      if (c.url.includes("/v1/auth/me")) return json({ user: { id: "u-other", email: "other@example.com", name: "Other" } });
      return undefined;
    };
    await refreshSyncStatus();
    expect(getSyncStatus().phase).toBe("wrong-account");
    expect(calls.some((c) => c.url.includes("/workspace/export"))).toBe(false);
  });
});
