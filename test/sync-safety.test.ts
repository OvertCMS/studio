/** What a sync never does to work it was not shown: two small Cores, one here and one on Cloud, that behave as Core does. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../src/desktop/desktop", async (orig) => ({ ...(await orig<object>()), isDesktop: () => true, desktopInfo: () => ({ cloud: { apiUrl: "https://cloud.example", appUrl: "https://app.example" } }) }));
import { setSite } from "../src/lib/api";
import { store, type Entry } from "../src/lib/store";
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

/** Core refuses an archive that gives a record it has the hash of another one. */
const collides = (s: Side, ndjson: string) =>
  ndjson.trim().split("\n").map((l) => JSON.parse(l) as Rec).some(({ type, data }) => type === "media" && of(s, "media").some((m) => m.id === data.id) && of(s, "media").some((m) => m.id !== data.id && m.sha256 === data.sha256));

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
    const ndjson = await (init.body as Blob).text();
    if (collides(s, ndjson)) return json({ error: { code: "validation_error", message: "sha256 collides with existing media" } }, 422);
    if (!u.searchParams.has("dryRun")) take(s, ndjson);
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
    if (act[2]) Object.assign(page(s), { status: "published", publishedData: page(s).draftData, publishedAt: "2026-01-01T00:00:00Z", lastPublishedSlug: page(s).slug });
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

describe("an entry that was taken down", () => {
  const was = { publishedAt: "2026-01-01T00:00:00Z", lastPublishedSlug: "home" };
  /** Core drops the published data and keeps when the entry was published. */
  const takeDown = (s: Side) => {
    Object.assign(page(s), { status: "draft", ...was });
    delete page(s).publishedData;
  };
  const statuses = () => [page(here).status, page(cloud).status];
  const kinds = async () => {
    const check = await checkSync(link);
    return draftEntries(check.localContent, check.cloudContent).map((d) => d.kind);
  };
  const count = async () => {
    await refreshSyncStatus();
    return getSyncStatus().summary;
  };

  it("stays offline however often the site is published, and is no change to publish", async () => {
    takeDown(here);
    for (let i = 0; i < 3; i++) {
      expect((await sync()).liveUrl).toBe("https://live.example");
      expect(statuses()).toEqual(["draft", "draft"]);
      expect(await kinds()).toEqual(["down"]);
      expect(await count()).toMatchObject({ toCloud: 0, state: "in-sync" });
    }
  });

  it("stays live with a sync only, whatever comes with it, and goes offline with the next publish", async () => {
    takeDown(here);
    of(cloud, "site")[0]!.name = "Renamed";
    const base = link.contentBase![`entry:${PAGE}`];
    expect(await sync({ publish: false, publishDrafts: [] })).toMatchObject({ contentPulled: 1 });
    expect(statuses()).toEqual(["draft", "published"]);
    expect(link.contentBase![`entry:${PAGE}`]).toBe(base);
    expect(await kinds()).toEqual(["offline"]);
    expect(await count()).toMatchObject({ toCloud: 1, toHere: 0, conflicts: 0 });
    await sync();
    await sync();
    expect(statuses()).toEqual(["draft", "draft"]);
  });

  it.each(["trashed", "archived", "scheduled"])("%s here, it stays live with a sync only and is still offered", async (status) => {
    Object.assign(page(here), { status, ...was });
    of(cloud, "site")[0]!.name = "Renamed";
    const base = link.contentBase![`entry:${PAGE}`];
    for (let i = 0; i < 2; i++) {
      await sync({ publish: false, publishDrafts: [] });
      expect(page(cloud).status).toBe("published");
      expect(link.contentBase![`entry:${PAGE}`]).toBe(base);
      expect((await checkSync(link)).contentPlan.push.map((p) => p.key)).toEqual([`entry:${PAGE}`]);
    }
    await sync();
    expect(page(cloud).status).toBe(status);
  });

  it("a new page at the address of one in Trash waits with it, and holds nothing else back", async () => {
    Object.assign(page(here), { status: "trashed", ...was });
    here.records.push(entry("New home", { id: "0198c1d2-aaaa-7000-8000-000000000021" }), entry("Other", { id: "0198c1d2-aaaa-7000-8000-000000000022", slug: "other" }));
    const pages = () => of(cloud, "entry").map((e) => [e.slug, e.status, e.draftData.title]).sort();
    await sync({ publish: false, publishDrafts: [] });
    expect(pages()).toEqual([["home", "published", "Hi"], ["other", "published", "Other"]]);
    await sync();
    expect(pages()).toEqual([["home", "published", "New home"], ["home", "trashed", "Hi"], ["other", "published", "Other"]]);
  });

  it("kept live, it is offered again after a sync only, and is live after the publish", async () => {
    takeDown(here);
    await sync({ publish: false, publishDrafts: [PAGE] });
    expect(statuses()).toEqual(["draft", "published"]);
    expect(await kinds()).toEqual(["offline"]);
    await sync({ publishDrafts: [PAGE] });
    expect(statuses()).toEqual(["published", "published"]);
    expect(await kinds()).toEqual([]);
  });

  it.each(["failed", "cancelled"])("stays offline when a %s publish is tried again", async (how) => {
    takeDown(here);
    const stop = new AbortController();
    before = (url) => {
      if (how === "cancelled" && url.endsWith("/workspace-api/v1/build")) stop.abort();
      return url.includes("/publish-static") ? json({ ok: false, error: "No room." }) : undefined;
    };
    expect((await sync({ signal: stop.signal })).liveUrl).toBeUndefined();
    before = () => undefined;
    for (let i = 0; i < 2; i++) {
      expect((await sync()).liveUrl).toBe("https://live.example");
      expect(statuses()).toEqual(["draft", "draft"]);
    }
  });

  it("on the live site, it comes here as taken down and stays that way", async () => {
    takeDown(cloud);
    for (let i = 0; i < 3; i++) {
      await sync();
      expect(statuses()).toEqual(["draft", "draft"]);
      expect(await kinds()).toEqual(["down"]);
    }
  });

  it("edited, its draft goes along; it is live again only when it is named", async () => {
    takeDown(here);
    await sync();
    page(here).draftData = { title: "Better" };
    await sync();
    expect(page(cloud)).toMatchObject({ status: "draft", draftData: { title: "Better" } });
    await sync({ publishDrafts: [PAGE] });
    expect(page(cloud)).toMatchObject({ status: "published", publishedData: { title: "Better" } });
  });

  it("does not go live with the first publish to a new site", async () => {
    takeDown(here);
    cloud.records = cloud.records.filter((r) => r.type !== "entry");
    link = { ...link, origin: "new", lastPublishAt: undefined, contentBase: undefined, contentSyncedAt: undefined, base: {} };
    for (let i = 0; i < 2; i++) {
      await sync();
      expect(statuses()).toEqual(["draft", "draft"]);
      expect(page(cloud)).toMatchObject(was);
    }
    // Known by another id there.
    expect(page(cloud).id).not.toBe(PAGE);
    expect(await kinds()).toEqual(["down"]);
  });

  it.each([
    ["this computer", () => here, () => cloud],
    ["the live site", () => cloud, () => here],
  ])("when only %s knows, that is enough, and it is not lost with an edit from the other side", async (_where, knows, other) => {
    for (const s of [here, cloud]) takeDown(s);
    delete page(other()).publishedAt;
    delete page(other()).lastPublishedSlug;
    link.contentBase = parsePortableNDJSON(text(here)).hashes;
    expect(await kinds()).toEqual(["down"]);
    page(other()).draftData = { title: "Edited" };
    await sync();
    expect(statuses()).toEqual(["draft", "draft"]);
    expect(page(knows())).toMatchObject({ ...was, draftData: { title: "Edited" } });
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

describe("a media repair that breaks off", () => {
  const OTHER = "0198c1d2-aaaa-7000-8000-000000000009";
  const other = (s: Side) => s.records.find((r) => r.data.id === OTHER)!.data;
  const fail = () => json({ error: { message: "Down." } }, 500);
  const is = (at: Side, url: string) => url.startsWith("https://cloud.example") === (at === cloud);
  /** Fails the request it broke off at, once Core did it (`done`) or before. */
  const steps: [string, RegExp, number, boolean][] = [
    ["marking the record", /^POST .*\/import(\?|$)(?!.*dryRun)/, 1, false],
    ["the mark, its answer lost", /^POST .*\/import(\?|$)(?!.*dryRun)/, 1, true],
    ["the upload", /^POST .*\/media(\?|$)/, 1, false],
    ["the upload, its answer lost", /^POST .*\/media(\?|$)/, 1, true],
    ["moving what uses it", /^POST .*\/import(\?|$)(?!.*dryRun)/, 2, false],
    ["the move, its answer lost", /^POST .*\/import(\?|$)(?!.*dryRun)/, 2, true],
    ["removing the old record", /^DELETE .*\/media\//, 1, false],
  ];
  const cases = steps.flatMap(([name, ...how]) => [["another id", name, IMG_CLOUD, ...how] as const, ["the same id", name, IMG, ...how] as const]);

  /** As an image, and by its address in text. */
  const withFile = (id: string) => {
    const data = { title: "Hi", image: { assetId: id }, text: `![Cat](/delivery/v1/media/${id})` };
    return { draftData: { ...data }, publishedData: { ...data } };
  };
  /** Two entries use one file; `lost` has its record only. */
  const lose = (lost: Side, cloudId: string) => {
    for (const [s, id] of [[here, IMG], [cloud, cloudId]] as const) {
      s.records.push(picture(id, "cat"), entry("Other", { id: OTHER, slug: "other", ...withFile(id) }));
      Object.assign(page(s), withFile(id));
      if (s !== lost) s.files.set(id, "cat");
    }
    link.contentBase = parsePortableNDJSON(text(here)).hashes;
  };
  const breakOff = (at: Side, step: RegExp, nth: number, done: boolean) => {
    let n = 0;
    const answer = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      if (!is(at, url) || !step.test(`${init.method ?? "GET"} ${url}`) || ++n !== nth) return answer(input, init);
      if (done) await answer(input, init);
      return fail();
    });
    return () => n >= nth;
  };
  const healed = (s: Side) => {
    for (const e of [page(s), other(s)]) for (const d of [e.draftData, e.publishedData]) {
      expect(s.files.get(d.image.assetId)).toBe("cat");
      expect(d.text).toBe(`![Cat](/delivery/v1/media/${d.image.assetId})`);
    }
    expect(of(s, "media")).toMatchObject([{ sha256: "sha-cat" }]);
  };

  it.each(cases)("on the live site, %s: %s", async (_id, _step, cloudId, step, nth, done) => {
    lose(cloud, cloudId);
    page(here).draftData.title = page(here).publishedData.title = "New";
    const reached = breakOff(cloud, step, nth, done);
    await sync();
    expect(reached()).toBe(true);
    for (let i = 0; i < 2; i++) expect((await sync()).liveUrl).toBe("https://live.example");
    healed(cloud);
    expect(page(cloud).publishedData.title).toBe("New");
    expect(await agreed()).toBe(true);
    expect((await checkSync(link)).mediaLost).toEqual([]);
  });

  it.each(cases)("on this computer, %s: %s", async (_id, _step, cloudId, step, nth, done) => {
    lose(here, cloudId);
    delete link.mediaChecked;
    const reached = breakOff(here, step, nth, done);
    await sync();
    expect(reached()).toBe(true);
    for (let i = 0; i < 2; i++) expect((await sync()).liveUrl).toBe("https://live.example");
    healed(here);
    expect(page(cloud).status).toBe("published");
    expect(await agreed()).toBe(true);
    expect((await checkSync(link)).mediaMissing).toEqual([]);
  });

  it.each([["another id", IMG_CLOUD], ["the same id", IMG]])("never keeps content from going live, also when the old record cannot be removed (%s)", async (_id, cloudId) => {
    lose(cloud, cloudId);
    before = (url, method) => (method === "DELETE" && is(cloud, url) ? fail() : undefined);
    for (const title of ["One", "Two", "Three"]) {
      edit(here, title);
      Object.assign(page(here).draftData, { image: { assetId: IMG } });
      Object.assign(page(here).publishedData, { image: { assetId: IMG } });
      expect((await sync()).liveUrl).toBe("https://live.example");
      expect(page(cloud).publishedData.title).toBe(title);
      for (const e of [page(cloud), other(cloud)]) expect(cloud.files.get(e.publishedData.image.assetId)).toBe("cat");
    }
  });

  it.each([
    ["the live site", () => cloud, "mediaLost"],
    ["this computer", () => here, "mediaMissing"],
  ] as const)("on %s, a second file that did not come stays known, and comes with a later sync", async (_where, at, list) => {
    const DOG = "0198c1d2-aaaa-7000-8000-00000000000d";
    const [side, from] = [at(), at() === cloud ? here : cloud];
    for (const s of [here, cloud]) {
      s.records.push(picture(IMG, "cat"), picture(DOG, "dog"));
      for (const d of [page(s).draftData, page(s).publishedData]) Object.assign(d, { image: { assetId: IMG }, second: { assetId: DOG } });
    }
    for (const m of of(side, "media")) m.sha256 = `missing:${m.sha256}`;
    from.files.set(IMG, "cat");
    link.contentBase = parsePortableNDJSON(text(here)).hashes;
    for (let i = 0; i < 2; i++) {
      await sync();
      expect((await checkSync(link))[list]).toEqual(["dog.png"]);
      expect(side.files.get(page(side).draftData.image.assetId)).toBe("cat");
    }
    await refreshSyncStatus();
    expect(getSyncStatus().summary!.state).not.toBe("in-sync");
    from.files.set(DOG, "dog");
    await sync();
    expect((await checkSync(link))[list]).toEqual([]);
    expect(side.files.get(page(side).draftData.second.assetId)).toBe("dog");
  });

  it("is not in sync while an entry is on a record without its file", async () => {
    lose(cloud, IMG_CLOUD);
    of(cloud, "media")[0]!.sha256 = "missing:sha-cat";
    await refreshSyncStatus();
    expect(getSyncStatus().summary).toMatchObject({ toCloud: 1, state: "ahead" });
    expect((await checkSync(link)).mediaLost).toEqual(["cat.png"]);
    await sync();
    healed(cloud);
    await refreshSyncStatus();
    expect(getSyncStatus().summary).toMatchObject({ toCloud: 0, state: "in-sync" });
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

describe("flushing editor drafts and deferred deletions before sync", () => {
  const mkEntry = (overrides: Partial<Entry> = {}): Entry => ({
    id: PAGE,
    postType: "pages",
    singleton: false,
    slug: "home",
    status: "published",
    version: 1,
    data: { title: "Edited" },
    synced: { title: "Hi" },
    syncedSlug: "home",
    published: { title: "Hi" },
    createdAt: "",
    updatedAt: "",
    rev: 1,
    removed: false,
    ...overrides,
  });

  afterEach(() => {
    store.entries.clear();
    store.errors.clear();
    store.slug = null;
  });

  it("flushes store before checkSync() and blocks when unsaved validation errors remain", async () => {
    store.slug = "shop";
    store.entries.set(PAGE, mkEntry());
    store.errors.set(PAGE, { message: "Title is required." });
    const flushSpy = vi.spyOn(store, "flush").mockResolvedValue(false);
    await expect(checkSync(link)).rejects.toThrow(/Title is required/);
    expect(flushSpy).toHaveBeenCalledTimes(1);
    expect(sent("/sync/manifest")).toEqual([]);
    expect(sent("/export")).toEqual([]);
    flushSpy.mockRestore();
  });

  it("blocks checkSync() and runSync() when deferred e.removed deletions exist", async () => {
    store.slug = "shop";
    const check = await checkSync(link);
    store.entries.set(PAGE, mkEntry({ data: { title: "Hi" }, synced: { title: "Hi" }, removed: true }));
    await expect(checkSync(link)).rejects.toThrow(/waiting to be trashed/i);
    calls = [];
    await expect(runSync(check, { content: true, publish: true })).rejects.toThrow(/waiting to be trashed/i);
    expect(sent("/import")).toEqual([]);
    expect(builds).toEqual([]);
  });
});
