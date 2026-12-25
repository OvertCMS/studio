import { describe, expect, it } from "vitest";
import { buildPortablePatch, canDeleteLive, importedKeys, invertIds, matchEntryIds, nextContentBase, parsePortableNDJSON, planContentSync, resolveContent, summarizeContent, translateIds } from "../src/lib/sync/contentPlan";

function ndjson(...lines: Record<string, unknown>[]): string {
  return [{ type: "header", data: { format: "overtcms-portable", formatVersion: 1 } }, ...lines].map((x) => JSON.stringify(x)).join("\n") + "\n";
}

describe("3-way content sync planner", () => {
  const postType = {
    type: "post_type",
    data: {
      id: "pt-1",
      siteId: "site-local",
      slug: "posts",
      name: "Posts",
      singularName: "Post",
      pluralName: "Posts",
      kind: "collection",
      schemaVersion: 1,
      fields: [{ id: "f-local-1", key: "title", type: "string", label: "Title" }],
    },
  };

  const entryA = (title: string, extra: Record<string, unknown> = {}) => ({
    type: "entry",
    data: {
      id: "ent-a",
      siteId: "site-local",
      postTypeSlug: "posts",
      slug: "hello",
      locale: "en",
      status: "published",
      version: 1,
      etag: "etag-local",
      draftData: { title },
      publishedData: { title },
      ...extra,
    },
  });

  const entryB = (title: string) => ({
    type: "entry",
    data: {
      id: "ent-b",
      siteId: "site-cloud",
      postTypeSlug: "posts",
      slug: "from-cloud",
      locale: "en",
      status: "published",
      draftData: { title },
      publishedData: { title },
    },
  });

  it("ignores volatile instance metadata and normalizes media references by SHA-256", () => {
    const localMedia = {
      type: "media",
      data: { id: "med-local-1", sha256: "abc123", filename: "hero.png", byteSize: 500, mimeType: "image/png", url: "http://127.0.0.1:47825/delivery/v1/media/med-local-1" },
    };
    const cloudMedia = {
      type: "media",
      data: { id: "med-cloud-9", sha256: "abc123", filename: "hero.png", byteSize: 500, mimeType: "image/png", url: "https://cdn.overtcms.app/site/med-cloud-9.png" },
    };
    const here = parsePortableNDJSON(
      ndjson(
        { type: "site", data: { name: "Acme", defaultLocale: "en", locales: ["en"], baseUrl: "http://localhost:47830" } },
        localMedia,
        postType,
        entryA("Hello", { draftData: { title: "Hello", hero: { assetId: "med-local-1", url: localMedia.data.url } }, publishedData: { title: "Hello", hero: { assetId: "med-local-1", url: localMedia.data.url } } }),
      ),
    );
    const cloud = parsePortableNDJSON(
      ndjson(
        { type: "site", data: { name: "Acme", defaultLocale: "en", locales: ["en"], baseUrl: "https://acme.overtcms.app" } },
        cloudMedia,
        { ...postType, data: { ...postType.data, siteId: "site-cloud", schemaVersion: 7, fields: [{ id: "f-cloud-99", key: "title", type: "string", label: "Title" }] } },
        entryA("Hello", { siteId: "site-cloud", version: 9, etag: "etag-cloud", draftData: { title: "Hello", hero: { assetId: "med-cloud-9", url: cloudMedia.data.url } }, publishedData: { title: "Hello", hero: { assetId: "med-cloud-9", url: cloudMedia.data.url } } }),
      ),
    );

    const plan = planContentSync(here, cloud, null);
    expect(plan.push).toHaveLength(0);
    expect(plan.pull).toHaveLength(0);
    expect(plan.conflicts).toHaveLength(0);
    expect(plan.unchanged).toBe(3);
  });

  it("auto-merges non-overlapping local and Cloud edits without overwriting either side", () => {
    const initial = parsePortableNDJSON(ndjson(postType, entryA("Original A"), entryB("Original B")));
    const base = nextContentBase(null, initial, initial, [], []);

    const here = parsePortableNDJSON(ndjson(postType, entryA("Edited Locally"), entryB("Original B")));
    const cloud = parsePortableNDJSON(ndjson(postType, entryA("Original A"), entryB("Edited in Cloud Admin")));

    const plan = planContentSync(here, cloud, base);
    expect(plan.conflicts).toHaveLength(0);
    expect(plan.push.map((i) => i.key)).toEqual(["entry:ent-a"]);
    expect(plan.pull.map((i) => i.key)).toEqual(["entry:ent-b"]);
    expect(summarizeContent(plan)).toEqual({ toCloud: 1, toHere: 1, conflicts: 0, state: "diverged" });
  });

  it("flags conflicts when both local and Cloud edit the same entry, and resolves by user choice", () => {
    const initial = parsePortableNDJSON(ndjson(postType, entryA("V1")));
    const base = nextContentBase(null, initial, initial, [], []);

    const here = parsePortableNDJSON(ndjson(postType, entryA("Local V2")));
    const cloud = parsePortableNDJSON(ndjson(postType, entryA("Cloud V2")));

    const plan = planContentSync(here, cloud, base);
    expect(plan.conflicts.map((c) => c.key)).toEqual(["entry:ent-a"]);

    const keepCloud = resolveContent(plan, { "entry:ent-a": "cloud" }, here, cloud);
    expect(keepCloud.conflicts).toHaveLength(0);
    expect(keepCloud.pull.map((i) => i.key)).toEqual(["entry:ent-a"]);
    expect(keepCloud.push).toHaveLength(0);

    const keepLocal = resolveContent(plan, { "entry:ent-a": "here" }, here, cloud);
    expect(keepLocal.conflicts).toHaveLength(0);
    expect(keepLocal.push.map((i) => i.key)).toEqual(["entry:ent-a"]);
    expect(keepLocal.pull).toHaveLength(0);
  });

  it("builds surgical NDJSON patches that strip baseUrl and bundle only referenced media", () => {
    const usedMedia = { type: "media", data: { id: "med-1", sha256: "sha1", filename: "a.png", byteSize: 100, mimeType: "image/png", url: "/m/1" } };
    const unusedMedia = { type: "media", data: { id: "med-2", sha256: "sha2", filename: "b.png", byteSize: 200, mimeType: "image/png", url: "/m/2" } };
    const snap = parsePortableNDJSON(
      ndjson(
        { type: "site", data: { name: "Demo", baseUrl: "http://localhost:47830", defaultLocale: "en", locales: ["en"] } },
        usedMedia,
        unusedMedia,
        postType,
        entryA("With Image", { draftData: { title: "With Image", cover: { assetId: "med-1" } } }),
      ),
    );

    const patch = buildPortablePatch(snap, ["site:settings", "entry:ent-a"]);
    expect(patch.mediaNeeded.map((m) => m.id)).toEqual(["med-1"]);
    const parsedLines = patch.ndjson
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { type: string; data: Record<string, unknown> });
    const siteLine = parsedLines.find((l) => l.type === "site");
    expect(siteLine?.data.baseUrl).toBeUndefined();
    expect(parsedLines.some((l) => l.type === "media" && l.data.id === "med-1")).toBe(true);
    expect(parsedLines.some((l) => l.type === "media" && l.data.id === "med-2")).toBe(false);
    expect(parsedLines.some((l) => l.type === "entry" && l.data.id === "ent-a")).toBe(true);
  });

  it("keeps Cloud-only new entries when pushing first sync with prefer=here", () => {
    const here = parsePortableNDJSON(ndjson(postType, entryA("Local Home")));
    const cloud = parsePortableNDJSON(ndjson(postType, entryB("Cloud Post")));
    const plan = planContentSync(here, cloud, null, { prefer: "here" });
    expect(plan.push.map((i) => i.key)).toEqual(["entry:ent-a"]);
    expect(plan.pull).toHaveLength(0);
    expect(plan.conflicts).toHaveLength(0);
  });
});

describe("forms in the content sync", () => {
  const form = (data: Record<string, unknown> = {}) => ({ type: "form", data: { id: "f-here", siteId: "here", slug: "contact", name: "Contact", status: "active", version: 2, fields: [{ key: "email", type: "email", required: true }], settings: { honeypotField: "_gotcha" }, ...data } });
  const submission = (id: string, email: string) => ({ type: "form_submission", data: { id, formId: "f-here", formSlug: "contact", data: { email }, status: "new" } });
  const snap = (...lines: Record<string, unknown>[]) => parsePortableNDJSON(ndjson(...lines));

  it("the same definition on two Cores is the same, whatever each keeps about it", () => {
    const here = snap(form());
    const cloud = snap(form({ id: "f-cloud", siteId: "cloud", version: 9, createdBy: "u", createdAt: "x", hasCaptchaSecret: true, submissionCounts: { total: 900 }, lastSubmissionAt: "y", settings: { honeypotField: "_gotcha", successMessage: "Thank you for your submission.", rateLimitPerMinute: 10, allowedOrigins: [], strictFields: false } }));
    expect(planContentSync(here, cloud, null)).toMatchObject({ push: [], pull: [], conflicts: [], unchanged: 1 });
  });

  it("creates, updates, pulls and flags a form changed on both sides", () => {
    const base = snap(form()).hashes;
    const old = snap(form());
    const mine = snap(form({ name: "Mine" }));
    const theirs = snap(form({ status: "paused" }));
    expect(planContentSync(old, snap(), null).push).toMatchObject([{ key: "form:contact", kind: "form", change: "added" }]);
    expect(planContentSync(mine, old, base).push).toMatchObject([{ key: "form:contact", change: "changed" }]);
    expect(planContentSync(old, theirs, base).pull).toMatchObject([{ key: "form:contact", change: "changed" }]);
    expect(planContentSync(mine, theirs, base).conflicts).toMatchObject([{ key: "form:contact", label: "Mine" }]);
  });

  it("a form deleted on one side is never deleted on the other", () => {
    const old = snap(form());
    const gone = planContentSync(snap(), old, old.hashes);
    expect(gone).toMatchObject({ push: [], pull: [], conflicts: [], deletedHere: [{ key: "form:contact" }] });
    // Its submissions are on the live site: it is reported, never offered for deletion.
    expect(canDeleteLive(gone.deletedHere[0]!)).toBe(false);
    expect(planContentSync(old, snap(), old.hashes)).toMatchObject({ push: [], pull: [], conflicts: [] });
  });

  it("never plans or sends a submission, in either direction", () => {
    const here = snap(form({ name: "New", submissions: [{ data: { email: "in@form.test" } }] }), submission("s1", "local@test.test"));
    const cloud = snap(form(), submission("s1", "real@visitor.test"), submission("s2", "other@visitor.test"));
    expect(Object.keys(here.records)).toEqual(["form:contact"]);
    for (const base of [null, cloud.hashes, { ...cloud.hashes, "form_submission:s1": "x" }]) {
      const plan = planContentSync(here, cloud, base);
      expect([...plan.push, ...plan.pull, ...plan.conflicts].every((i) => i.key === "form:contact")).toBe(true);
    }
    const { ndjson: out, counts } = buildPortablePatch(here, ["form:contact", "form_submission:s1", "s1"]);
    expect(counts.forms).toBe(1);
    expect(out).not.toContain("form_submission");
    expect(out).not.toMatch(/@/);
  });

  it("a patch carries the definition without secrets, counts or ids", () => {
    const { ndjson: out } = buildPortablePatch(snap(form({ hasCaptchaSecret: true, captchaSecret: "s3cret", submissionCounts: { total: 3 }, settings: { captchaProvider: "turnstile", captchaSiteKey: "pub", captchaSecret: "s3cret" } })), ["form:contact"]);
    const line = out.trim().split("\n").map((l) => JSON.parse(l) as { type: string; data: Record<string, unknown> }).find((l) => l.type === "form")!;
    expect(Object.keys(line.data).sort()).toEqual(["fields", "name", "settings", "slug", "status"]);
    expect(line.data.settings).toEqual({ captchaProvider: "turnstile", captchaSiteKey: "pub" });
    expect(out).not.toContain("s3cret");
  });

  it("a Cloud Core without forms does not count them as synced, so they go once it is updated", () => {
    const here = snap(form());
    const keys = planContentSync(here, snap(), { "site:settings": "x" }).push.map((i) => i.key);
    const base = nextContentBase({ "site:settings": "x" }, here, snap(), importedKeys(keys, 0), []);
    expect(planContentSync(here, snap(), base).push).toMatchObject([{ key: "form:contact" }]);
    expect(importedKeys(keys, 1)).toEqual(["form:contact"]);
  });
});

describe("media inside rich text", () => {
  const A = "0198c1d2-0000-7000-8000-00000000000a";
  const B = "0198c1d2-0000-7000-8000-00000000000b";
  const VIDEO = "0198c1d2-0000-7000-8000-00000000000c";
  const html = (img: string, video: string) =>
    `<p>Hi <a href="/delivery/v1/media/${video}">film</a></p><img src="/delivery/v1/media/${img}" data-asset-id="${img}" width="3" height="4"><video poster="/media/${img}"><source src="/delivery/v1/media/${video}"></video>`;
  const site = (img: string, video: string, body = html(img, video)) =>
    parsePortableNDJSON(
      ndjson(
        { type: "media", data: { id: img, sha256: "s-img", filename: "a.png", url: `/delivery/v1/media/${img}` } },
        { type: "media", data: { id: video, sha256: "s-vid", filename: "b.mp4", url: `/delivery/v1/media/${video}` } },
        { type: "entry", data: { id: "e1", postTypeSlug: "posts", locale: "en", status: "published", slug: "hi", draftData: { body, clip: { posterAssetId: img } }, publishedData: { body, clip: { posterAssetId: img } } } },
      ),
    );

  it("the same page with each Core's own media ids is the same page", () => {
    const here = site(A, VIDEO);
    const cloud = site(B, "0198c1d2-0000-7000-8000-00000000000d");
    expect(here.hashes["entry:e1"]).toBe(cloud.hashes["entry:e1"]);
    // Another picture is a change.
    const other = parsePortableNDJSON(ndjson({ type: "media", data: { id: A, sha256: "s-other", filename: "c.png" } }, { type: "entry", data: { id: "e1", postTypeSlug: "posts", locale: "en", status: "published", slug: "hi", draftData: { body: `<img data-asset-id="${A}">` } } }));
    expect(other.hashes["entry:e1"]).not.toBe(here.hashes["entry:e1"]);
  });

  it("a patch brings every file the text shows, at the address it has there", () => {
    const patch = buildPortablePatch(site(A, VIDEO), ["entry:e1"]);
    expect(patch.mediaNeeded.map((m) => m.id).sort()).toEqual([A, VIDEO].sort());
    const there = buildPortablePatch(site(A, VIDEO), ["entry:e1"], { mediaUrls: { [A]: "https://cdn.example/a.png", [VIDEO]: "https://cdn.example/b.mp4" } }).ndjson;
    const body = JSON.parse(there.split("\n").find((l) => l.includes('"type":"entry"'))!).data.publishedData.body as string;
    expect(body).toContain('poster="https://cdn.example/a.png"');
    expect(body).toContain('<source src="https://cdn.example/b.mp4">');
    expect(body).toContain('href="https://cdn.example/b.mp4"');
    expect(body).not.toContain(`/media/${VIDEO}`);
  });
});

describe("sites that share a Core", () => {
  const X = "0198c1d2-aaaa-7000-8000-000000000001";
  const Y = "0198c1d2-bbbb-7000-8000-000000000002";
  const page = (id: string, slug: string) => ({ type: "entry", data: { id, postTypeSlug: "pages", locale: "en", status: "published", slug, draftData: { t: slug }, publishedData: { t: slug } } });

  it("a second site from the same one gets ids of its own there, the same ones each time, and they translate back", () => {
    const text = ndjson(page(X, "home"));
    const here = parsePortableNDJSON(text);
    const none = parsePortableNDJSON(ndjson());
    const one = matchEntryIds(here, none, {}, { toCloud: "p1/first" });
    const two = matchEntryIds(here, none, {}, { toCloud: "p1/second" });
    expect(one[X]).toMatch(/^[0-9a-f-]{36}$/);
    expect(new Set([X, one[X], two[X]]).size).toBe(3);
    expect(matchEntryIds(here, none, {}, { toCloud: "p1/first" })).toEqual(one);
    expect(translateIds(translateIds(text, one), invertIds(one))).toBe(text);
  });

  it("the same page made on both sides is one page to choose a version of, not a clash of addresses", () => {
    const text = ndjson(page(X, "home"));
    const cloud = parsePortableNDJSON(ndjson({ ...page(Y, "home"), data: { ...page(Y, "home").data, draftData: { t: "theirs" }, publishedData: { t: "theirs" } } }));
    const ids = matchEntryIds(parsePortableNDJSON(text), cloud, {});
    expect(ids).toEqual({ [X]: Y });
    const plan = planContentSync(parsePortableNDJSON(translateIds(text, ids)), cloud, null);
    expect(plan.push).toEqual([]);
    expect(plan.conflicts).toMatchObject([{ key: `entry:${Y}` }]);
  });
});

describe("deletions", () => {
  const redirect = { type: "redirect", data: { id: "r1", fromPath: "/old", toPath: "/new", statusCode: 301 } };
  it("a redirect deleted here is reported as still live and can be deleted there; one edited there is not lost", () => {
    const both = parsePortableNDJSON(ndjson(redirect));
    const plan = planContentSync(parsePortableNDJSON(ndjson()), both, both.hashes);
    expect(plan.push).toEqual([]);
    expect(plan.deletedHere).toHaveLength(1);
    expect(canDeleteLive(plan.deletedHere[0]!)).toBe(true);
    const edited = parsePortableNDJSON(ndjson({ ...redirect, data: { ...redirect.data, toPath: "/newer" } }));
    expect(planContentSync(parsePortableNDJSON(ndjson()), edited, both.hashes).deletedHere).toEqual([]);
  });
});
