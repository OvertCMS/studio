/** What a sync never does to work it was not shown: two small Cores, one here and one on Cloud, that behave as Core does. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../src/desktop/desktop", async (orig) => ({ ...(await orig<object>()), isDesktop: () => true, desktopInfo: () => ({ cloud: { apiUrl: "https://cloud.example", appUrl: "https://app.example" } }) }));
import { setSite } from "../src/lib/api";
import { buildPortablePatch, draftEntries, parsePortableNDJSON, planContentSync } from "../src/lib/sync/contentPlan";
import { checkSync, getSyncStatus, refreshSyncStatus, runSync, type CloudLinkRecord, type SyncOptions } from "../src/lib/sync/engine";
import { planSync } from "../src/lib/sync/plan";

type Rec = { type: string; data: Record<string, any> };
interface Side { name: "here" | "cloud"; records: Rec[]; files: Map<string, string>; code: Record<string, string>; limit: number; n: number }
const PAGE = "0198c1d2-aaaa-7000-8000-000000000001";
const IMG = "0198c1d2-bbbb-7000-8000-000000000002";
const IMG_CLOUD = "0198c1d2-cccc-7000-8000-000000000003";

let here: Side;
let cloud: Side;
let link: CloudLinkRecord;
let calls: string[];
let builds: Record<string, unknown>[];
let backups: string[];
/** Runs before a request is answered: an edit made at that moment, or an answer of its own. */
let before: (url: string, method: string) => Response | void;

const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "Content-Type": "application/json" } });
const text = (s: Side) => [{ type: "header", data: {} }, ...s.records].map((r) => JSON.stringify(r)).join("\n");
const of = (s: Side, type: string) => s.records.filter((r) => r.type === type).map((r) => r.data);
const page = (s: Side) => of(s, "entry").find((e) => e.slug === "home")!;
const entry = (title: string, more: Record<string, unknown> = {}): Rec => ({ type: "entry", data: { id: PAGE, postTypeSlug: "pages", locale: "en", slug: "home", status: "published", version: 1, draftData: { title }, publishedData: { title }, ...more } });
const picture = (id: string, bytes: string): Rec => ({ type: "media", data: { id, sha256: `sha-${bytes}`, filename: `${bytes}.png`, byteSize: bytes.length, mimeType: "image/png", url: `/delivery/v1/media/${id}` } });
const withImage = (id: string) => ({ draftData: { title: "Hi", image: { assetId: id } }, publishedData: { title: "Hi", image: { assetId: id } } });
const edit = (s: Side, title: string) => Object.assign(page(s), { draftData: { title }, publishedData: { title } });

/** Core answers an upload of bytes it has a record for with that record, whether the file is there or not. */
async function upload(s: Side, form: FormData) {
  const f = form.get("file") as File;
  const bytes = await f.text();
  if (bytes.length > s.limit) return json({ error: { code: "media_too_large", message: `media payload size ${bytes.length} exceeds direct upload limit of ${s.limit} bytes` } }, 422);
  const known = of(s, "media").find((m) => m.sha256 === `sha-${bytes}`);
  if (known) return json({ asset: known });
  const rec = picture(`0198c1d2-dddd-7000-8000-${s.name === "here" ? "1" : "2"}0000000000${++s.n}`, bytes);
  s.records.push(rec);
  s.files.set(rec.data.id, bytes);
  return json({ asset: rec.data });
}

/** Core updates a media record it knows by id, and otherwise takes the one with the same hash; entries follow. */
function take(s: Side, ndjson: string) {
  const ids: Record<string, string> = {};
  const lines = ndjson.trim().split("\n").map((l) => JSON.parse(l) as Rec);
  for (const { data } of lines.filter((r) => r.type === "media")) {
    const mine = of(s, "media").find((m) => m.id === data.id);
    const same = of(s, "media").find((m) => m.sha256 === data.sha256);
    if (mine) mine.sha256 = data.sha256;
    else if (same) ids[data.id] = same.id;
    else s.records.push({ type: "media", data });
  }
  const moved = (d: Record<string, any>) => JSON.parse(JSON.stringify(d).replace(/[0-9a-f-]{36}/g, (id) => ids[id] ?? id)) as Record<string, any>;
  for (const r of lines) {
    if (r.type === "site") Object.assign(of(s, "site")[0]!, { agentWritesPaused: false }, r.data);
    if (r.type !== "entry") continue;
    const mine = s.records.find((x) => x.type === "entry" && x.data.id === r.data.id);
    if (mine) mine.data = moved(r.data);
    else s.records.push({ ...r, data: moved(r.data) });
  }
}

async function serve(url: string, init: RequestInit): Promise<Response> {
  const method = init.method ?? "GET";
  calls.push(`${method} ${url}`);
  const special = before(url, method);
  if (special) return special;
  const s = url.startsWith("https://cloud.example") ? cloud : here;
  const u = new URL(url, "http://here");
  const manifest = (x: Side) => Object.entries(x.code).map(([path, sha256]) => ({ path, sha256, bytes: 3, binary: false }));
  if (u.pathname.includes("/v1/auth/")) return json({ accessToken: "t", user: { id: "u1", email: "a@b.com" } });
  if (u.pathname.endsWith("/capabilities")) return json({ workspaceRawUpload: true, mediaSync: true, staticPublish: true });
  if (u.pathname.endsWith("/cloud-link")) return method === "PUT" ? ((link = JSON.parse(String(init.body)) as CloudLinkRecord), json({ link })) : json({ link });
  if (u.pathname.endsWith("/sync/manifest")) return json({ files: manifest(here) });
  if (u.pathname.endsWith("/sync/remote")) return json({ snapshot: "s", files: manifest(cloud) });
  if (u.pathname.endsWith("/sync/raw")) return new Response(here.code[u.searchParams.get("path")!]);
  if (u.pathname.endsWith("/sync/backup-content")) return backups.push(String(init.body)), json({ ok: true });
  if (u.pathname.endsWith("/workspace-api/v1/build")) return builds.push(JSON.parse(String(init.body))), json({ ok: true });
  if (u.pathname.endsWith("/publish-static")) return json({ ok: true, liveUrl: "https://live.example" });
  if (u.pathname.endsWith("/workspace/file")) {
    const f = JSON.parse(String(init.body)) as { path: string; content: string };
    return (cloud.code[f.path] = f.content), json({ path: f.path });
  }
  if (/\/sites\/[^/]+\/export$/.test(u.pathname)) return new Response(text(s));
  if (/\/sites\/[^/]+\/import$/.test(u.pathname)) {
    if (!u.searchParams.has("dryRun")) take(s, await (init.body as Blob).text());
    return json({ valid: true, summary: { entries: 1, errors: [] } });
  }
  const file = /\/delivery\/v1\/media\/([^/]+)$/.exec(u.pathname);
  // Cloud's proxy passes the query on, not the header that names the site.
  if (file) return s.files.has(file[1]!) && (s === here || u.searchParams.get("site") === "live") ? new Response(s.files.get(file[1]!)) : json({ error: { message: "gone" } }, 404);
  if (/\/media$/.test(u.pathname)) return method === "POST" ? upload(s, init.body as FormData) : json({ assets: of(s, "media") });
  const one = /\/media\/([^/]+)$/.exec(u.pathname);
  if (one && method === "DELETE") return (s.records = s.records.filter((r) => r.data.id !== one[1])), json({});
  const act = /\/entries\/([^/]+)(\/publish)?$/.exec(u.pathname);
  if (act) {
    if (act[2]) Object.assign(page(s), { status: "published", publishedData: page(s).draftData });
    return json({ entry: page(s) });
  }
  return json({});
}

const sync = async (o: SyncOptions = {}) => runSync(await checkSync(link), { content: true, publish: true, publishDrafts: true, ...o });
const agreed = async () => {
  const { push, pull, conflicts } = (await checkSync(link)).contentPlan;
  return !push.length && !pull.length && !conflicts.length;
};
const sent = (part: string) => calls.filter((c) => c.includes(part));

beforeEach(() => {
  setSite("shop");
  const side = (name: Side["name"]): Side => ({ name, records: [{ type: "site", data: { name: "Shop", agentWritesPaused: false } }, entry("Hi")], files: new Map(), code: { "src/a.astro": "old" }, limit: 1000, n: 0 });
  here = side("here");
  cloud = side("cloud");
  calls = [];
  builds = [];
  backups = [];
  before = () => undefined;
  const same = parsePortableNDJSON(text(here)).hashes;
  link = { version: 1, projectId: "p1", projectName: "Mine", siteSlug: "live", siteName: "Live", liveUrl: "https://live.example", deliveryUrl: "https://c.example/delivery/v1", linkedAt: "", lastPublishAt: "x", contentSyncedAt: "x", mediaChecked: true, base: { "src/a.astro": "old" }, contentBase: same };
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init: RequestInit = {}) => serve(String(input), init));
  // Media goes up with XMLHttpRequest here (it reports progress): the same answers as fetch.
  vi.stubGlobal("XMLHttpRequest", class {
    status = 0;
    responseText = "";
    upload = {};
    onload = () => undefined;
    url = "";
    open(_m: string, url: string) { this.url = url; }
    setRequestHeader() {}
    send(body: FormData) {
      void fetch(this.url, { method: "POST", body }).then(async (r) => {
        this.status = r.status;
        this.responseText = await r.text();
        this.onload();
      });
    }
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("edits made after the comparison", () => {
  it.each([
    ["the live site", () => cloud],
    ["this computer", () => here],
  ])("content edited on %s is the person's to choose, not written over", async (_where, side) => {
    edit(here, "Mine");
    const check = await checkSync(link);
    edit(side(), "Later");
    const base = link.contentBase;
    const r = await runSync(check, { content: true, publish: true });
    expect(r.conflicts).toEqual(["Later"]);
    expect(r.publishError).toMatch(/compare again/);
    expect(page(side()).draftData.title).toBe("Later");
    expect(link.contentBase).toEqual(base);
    expect(sent("/import")).toEqual([]);
    expect(builds).toEqual([]);
  });

  it.each([
    ["Cloud", () => cloud],
    ["this computer", () => here],
  ])("a file edited on %s is not written over", async (_where, side) => {
    here.code["src/a.astro"] = "mine";
    const check = await checkSync(link);
    side().code["src/a.astro"] = "later";
    const r = await runSync(check, { publish: true });
    expect(r.conflicts).toEqual(["src/a.astro"]);
    expect(r.pushed).toEqual([]);
    expect(side().code["src/a.astro"]).toBe("later");
    expect(link.base).toEqual({ "src/a.astro": "old" });
  });

  it("a live edit that comes while the sync runs stops it before the import", async () => {
    edit(here, "Mine");
    const check = await checkSync(link);
    before = (url) => void (url.includes("cloud.example") && url.includes("dryRun") && edit(cloud, "Later"));
    const r = await runSync(check, { content: true, publish: true });
    expect(r.conflicts).toHaveLength(1);
    expect(page(cloud).draftData.title).toBe("Later");
    expect(builds).toEqual([]);
    before = () => undefined;
    expect((await checkSync(link)).contentPlan.conflicts).toHaveLength(1);
  });

  it("an edit made here while live content comes stops the pull; otherwise the backup is what is here now", async () => {
    edit(cloud, "Theirs");
    let check = await checkSync(link);
    before = (url) => void (url.startsWith("/admin-api") && url.includes("dryRun") && edit(here, "Later"));
    expect((await runSync(check, { content: true })).conflicts).toHaveLength(1);
    expect(page(here).draftData.title).toBe("Later");
    expect(backups).toEqual([]);

    edit(here, "Hi");
    check = await checkSync(link);
    // Not part of what comes, but in the backup.
    before = (url) => void (url.startsWith("/admin-api") && url.includes("dryRun") && here.records.push(entry("New", { id: IMG, slug: "new" })));
    expect((await runSync(check, { content: true })).contentPulled).toBe(1);
    expect(backups).toHaveLength(1);
    expect(backups[0]).toContain('"slug":"new"');
    expect(page(here).draftData.title).toBe("Theirs");
  });
});

describe("an entry unpublished here", () => {
  beforeEach(() => void Object.assign(page(here), { status: "draft" }));

  it("goes offline when the site is published, also when all drafts are to be published", async () => {
    const check = await checkSync(link);
    expect(draftEntries(check.localContent, check.cloudContent)).toMatchObject([{ id: PAGE, kind: "offline" }]);
    const r = await runSync(check, { content: true, publish: true, publishDrafts: true });
    expect(r.liveUrl).toBe("https://live.example");
    expect(r.draftsPublished).toBeUndefined();
    expect([page(here).status, page(cloud).status]).toEqual(["draft", "draft"]);
  });

  it("the same on a first publish, and it stays live only when it is named", async () => {
    link = { ...link, origin: "new", lastPublishAt: undefined, contentBase: undefined, base: {} };
    await sync();
    expect(page(cloud).status).toBe("draft");
    Object.assign(page(cloud), { status: "published" });
    link = { ...link, lastPublishAt: undefined, contentBase: undefined };
    await sync({ publishDrafts: [PAGE] });
    expect([page(here).status, page(cloud).status]).toEqual(["published", "published"]);
  });

  it("is one change for the Publish button", async () => {
    await refreshSyncStatus();
    expect(getSyncStatus().summary).toMatchObject({ toCloud: 1, toHere: 0, conflicts: 0 });
  });

  it("a new draft and an edited published entry are drafts to publish as before", () => {
    const snap = (...r: Rec[]) => parsePortableNDJSON(r.map((x) => JSON.stringify(x)).join("\n"));
    const live = snap(entry("Hi"));
    expect(draftEntries(snap(entry("New", { status: "draft" })), snap())).toMatchObject([{ kind: "draft" }]);
    expect(draftEntries(snap(entry("New", { status: "draft" })), snap(entry("Hi", { status: "draft" })))).toMatchObject([{ kind: "draft" }]);
    expect(draftEntries(snap(entry("Hi", { draftData: { title: "Edited" } })), live)).toMatchObject([{ kind: "changed" }]);
  });
});

describe("media", () => {
  it("a download names the site where Cloud passes it on", async () => {
    cloud.records.push(picture(IMG_CLOUD, "cat"));
    cloud.files.set(IMG_CLOUD, "cat");
    Object.assign(page(cloud), withImage(IMG_CLOUD));
    const r = await sync({ publish: false });
    expect(r).toMatchObject({ contentPulled: 1, mediaPulled: 1 });
    expect(here.files.get(page(here).draftData.image.assetId)).toBe("cat");
  });

  it("a file that failed is tried again with the next sync, and what uses it moves to it", async () => {
    cloud.records.push(picture(IMG_CLOUD, "cat"));
    cloud.files.set(IMG_CLOUD, "cat");
    Object.assign(page(cloud), withImage(IMG_CLOUD));
    before = (url) => (url.includes("/core/delivery/") ? json({}, 500) : undefined);
    expect(await sync({ publish: false })).toMatchObject({ contentPulled: 1, mediaPullFailed: 1 });
    expect(await agreed()).toBe(true);
    before = () => undefined;
    const check = await checkSync(link);
    expect(check.mediaMissing).toEqual(["cat.png"]);
    const r = await runSync(check, { content: true });
    expect(r.mediaPulled).toBe(1);
    expect(r.mediaPullFailed).toBeUndefined();
    expect(here.files.get(page(here).draftData.image.assetId)).toBe("cat");
    expect(of(here, "media")).toHaveLength(1);
    expect(await agreed()).toBe(true);
    // Nothing is looked at again once all files are there.
    calls = [];
    await sync({ publish: false });
    expect(sent("/delivery/")).toEqual([]);
  });

  /** The same picture on both sides, with its record but without its file on `lost`. */
  const lose = (lost: Side) => {
    for (const [s, id] of [[here, IMG], [cloud, IMG_CLOUD]] as const) {
      s.records.push(picture(id, "cat"));
      Object.assign(page(s), withImage(id));
      if (s !== lost) s.files.set(id, "cat");
    }
    link.contentBase = parsePortableNDJSON(text(here)).hashes;
  };

  it("a file missing here without a mark is found once for an older link", async () => {
    lose(here);
    delete link.mediaChecked;
    expect((await sync({ publish: false })).mediaPulled).toBe(1);
    expect(here.files.get(page(here).draftData.image.assetId)).toBe("cat");
    expect(link.mediaChecked).toBe(true);
  });

  it("a file Cloud lost is sent again with content that uses it", async () => {
    lose(cloud);
    page(here).draftData.title = page(here).publishedData.title = "New";
    const r = await sync();
    expect(r).toMatchObject({ mediaUploaded: 1, liveUrl: "https://live.example" });
    expect(cloud.files.get(page(cloud).draftData.image.assetId)).toBe("cat");
    expect(await agreed()).toBe(true);
  });

  it("only files the content uses go, and one that is too large is named with the limit", async () => {
    const MB = 1024 * 1024;
    cloud.limit = MB;
    here.records.push(picture(IMG, "unused"));
    here.files.set(IMG, "x".repeat(2 * MB));
    edit(here, "Mine");
    expect((await sync()).liveUrl).toBe("https://live.example");
    expect(of(cloud, "media")).toEqual([]);
    Object.assign(page(here), withImage(IMG));
    const r = await sync();
    expect(r.liveUrl).toBeUndefined();
    expect(r.content?.errors?.[0]).toMatch(/unused\.png: 2 MB is larger than 1 MB, the most this Cloud site takes/);
    expect(page(cloud).draftData.title).toBe("Mine");
  });

  it("the logo and share image of the settings go with them", async () => {
    here.records.push(picture(IMG, "logo"));
    here.files.set(IMG, "logo");
    of(here, "site")[0]!.visibility = { aeo: { entity: { logoAssetId: IMG } } };
    expect((await sync()).mediaUploaded).toBe(1);
    expect([...cloud.files.values()]).toEqual(["logo"]);
  });
});

describe("the agent kill switch", () => {
  it.each([
    ["the live site", () => here, () => cloud],
    ["this computer", () => cloud, () => here],
  ])("settings that come to %s leave it as it is there now", async (_where, from, to) => {
    of(from(), "site")[0]!.name = "Renamed";
    const check = await checkSync(link);
    // Paused after the comparison.
    of(to(), "site")[0]!.agentWritesPaused = true;
    await runSync(check, { content: true, publish: true });
    expect(of(to(), "site")[0]).toMatchObject({ name: "Renamed", agentWritesPaused: true });
    expect(Boolean(of(from(), "site")[0]!.agentWritesPaused)).toBe(false);
  });

  it("a paused site does not pause the other", () => {
    const paused = parsePortableNDJSON('{"type":"site","data":{"name":"A","agentWritesPaused":true}}');
    expect(buildPortablePatch(paused, ["site:settings"]).ndjson).toContain('"agentWritesPaused":false');
  });
});

describe("the live address", () => {
  it.each(["deliveryUrl", "liveUrl"] as const)("without %s nothing is sent, built or published", async (key) => {
    delete link[key];
    edit(here, "Mine");
    before = (url) => (url.includes("/v1/studio/sites") ? json({}, 503) : undefined);
    const r = await sync();
    expect(r.publishError).toMatch(/live site's address/);
    expect(builds).toEqual([]);
    expect(page(cloud).draftData.title).toBe("Hi");
    before = (url) => (url.includes("/v1/studio/sites") ? json({ sites: [{ projectId: "p1", siteSlug: "live", liveSiteUrl: "https://live.example", deliveryUrl: "https://c.example/delivery/v1" }] }) : undefined);
    expect((await sync()).liveUrl).toBe("https://live.example");
    expect(builds[0]).toMatchObject({ siteUrl: "https://live.example", deliveryUrl: "https://c.example/delivery/v1", siteSlug: "live" });
  });
});

describe("a first publish that broke off", () => {
  it("still prefers what is here for what never agreed", () => {
    const f = (path: string, sha256: string) => ({ path, sha256, bytes: 1, binary: false });
    const mine = { "src/a.css": f("src/a.css", "1"), "src/pages/index.astro": f("src/pages/index.astro", "mine") };
    const theirs = { "src/a.css": f("src/a.css", "1"), "src/pages/index.astro": f("src/pages/index.astro", "starter") };
    const plan = planSync(mine, theirs, { "src/a.css": "1" }, { prefer: "here" });
    expect(plan).toMatchObject({ push: [{ path: "src/pages/index.astro", change: "changed" }], pull: [], conflicts: [] });
    expect(planSync(mine, theirs, { "src/a.css": "1" }).conflicts).toHaveLength(1);

    const [a, b] = [parsePortableNDJSON(JSON.stringify(entry("Mine"))), parsePortableNDJSON(JSON.stringify(entry("Theirs")))];
    expect(planContentSync(a, b, { "site:settings": "x" }, { prefer: "here" })).toMatchObject({ push: [{ key: `entry:${PAGE}` }], conflicts: [] });
    expect(planContentSync(a, b, { "site:settings": "x" }).conflicts).toHaveLength(1);
  });
});
