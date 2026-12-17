/**
 * The chat tools for Core's lifecycle, history, bulk, media, webhook and audit features: their
 * tiers and rights, the up-front refusals (scheduling a live entry, a batch over 50, forcing a
 * file delete before its uses were shown), what an approval binds, undo, and list_entries
 * keeping today's results when the new arguments are not given.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import * as apiModule from "../src/lib/api";
import { Store, type Entry } from "../src/lib/store";
import type { AdminEntry, MediaAsset, Schema, User } from "../src/lib/types";
import { runTool, TOOL_TABLE, toolNamed, toolsFor, type ToolEnv } from "../src/ai/tools";
import type { Approval } from "../src/ai/types";

const user = (role: string): User => ({ id: `u-${role}`, email: `${role}@example.com`, role });
const SCHEMA = { components: [], postTypes: [{ slug: "posts", singularName: "Post", pluralName: "Posts", kind: "collection", displayField: "title", fields: [{ key: "title", label: "Title", type: "string" }, { key: "cover", label: "Cover", type: "media" }] }] } as unknown as Schema;

const soon = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

function post(id: string, status: Entry["status"], extra: Partial<Entry> = {}): Entry {
  const live = status === "published";
  return { id, postType: "posts", singleton: false, slug: id, status, version: live ? 3 : 1, data: { title: `Post ${id}` }, synced: { title: `Post ${id}` }, syncedSlug: id, published: live ? { title: `Post ${id}` } : null, createdAt: "", updatedAt: "", rev: 0, removed: false, ...extra };
}

function site(role = "owner", ...entries: Entry[]) {
  const s = new Store();
  s.user = user(role);
  s.slug = "default";
  s.schema = SCHEMA;
  for (const e of entries) {
    s.entries.set(e.id, e);
    s.order.set(e.postType, [...(s.order.get(e.postType) ?? []), e.id]);
  }
  return s;
}

const env = (s: Store, api: unknown = {}, compensate: ToolEnv["compensate"] = () => undefined): ToolEnv => ({ store: s, api: api as ToolEnv["api"], listSites: async () => [], compensate });
const opts = (s: Store, approve: (a: Approval) => Promise<boolean> = async () => true) => ({ schemaTier: "confirm" as const, user: s.user, approve });
/** The Store's own Admin API client, replaced for a test. */
const setApi = (s: Store, api: unknown) => ((s as unknown as { api: unknown }).api = api);

afterEach(() => vi.restoreAllMocks());

describe("tiers and rights", () => {
  const names = (role: string) => toolsFor(user(role)).map((t) => t.name);
  const NEW = ["load_skill", "list_schema_versions", "list_trash", "list_scheduled", "search_reference_options", "list_webhook_deliveries", "recent_activity", "restore_version", "restore_entry", "import_media_from_url", "cancel_schedule", "archive_entry", "purge_entry", "batch_entries", "delete_media", "replay_webhook_delivery", "update_webhook"];

  it("every new tool is in the table with its tier", () => {
    const tier = (n: string) => Object.entries(TOOL_TABLE).find(([, list]) => list.includes(n))?.[0];
    for (const n of NEW) expect(tier(n), n).toBe(toolNamed(n)?.tier);
    expect(Object.fromEntries(Object.entries(TOOL_TABLE).map(([k, v]) => [k, v.length]))).toEqual({ read: 26, draft: 21, schema: 4, high: 20 });
  });

  it("a viewer reads trash, schedules and reference options, never deliveries, activity or writes", () => {
    const v = names("viewer");
    for (const n of ["list_trash", "list_scheduled", "search_reference_options", "list_schema_versions", "load_skill"]) expect(v, n).toContain(n);
    for (const n of ["list_webhook_deliveries", "recent_activity", "restore_version", "restore_entry", "import_media_from_url", "batch_entries", "delete_media"]) expect(v, n).not.toContain(n);
  });

  it("a writer restores versions and imports files, but never restores from the trash, archives or purges", () => {
    const w = names("writer");
    for (const n of ["restore_version", "import_media_from_url"]) expect(w, n).toContain(n);
    for (const n of ["restore_entry", "archive_entry", "purge_entry", "cancel_schedule", "delete_media", "update_webhook", "recent_activity"]) expect(w, n).not.toContain(n);
  });

  it("an editor archives, cancels schedules, batches and deletes files, but never purges or touches webhooks and the audit log", () => {
    const e = names("editor");
    for (const n of ["restore_entry", "archive_entry", "cancel_schedule", "batch_entries", "delete_media"]) expect(e, n).toContain(n);
    for (const n of ["purge_entry", "update_webhook", "replay_webhook_delivery", "list_webhook_deliveries", "recent_activity"]) expect(e, n).not.toContain(n);
  });

  it("owners and admins purge and read the activity", () => {
    for (const role of ["owner", "admin"]) for (const n of ["purge_entry", "recent_activity", "update_webhook"]) expect(names(role), `${role} ${n}`).toContain(n);
  });
});

describe("scheduling", () => {
  it("schedule_entry refuses a live entry before any card, and says what to do instead", async () => {
    const s = site("owner", post("p1", "published"));
    const ask = vi.fn(async () => true);
    const r = await runTool("schedule_entry", { id: "p1", at: soon(60) }, env(s), opts(s, ask));
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining("is live, so it cannot be scheduled") });
    expect(r.ok ? "" : r.error).toContain("publish_entries");
    expect(ask).not.toHaveBeenCalled();
  });

  it("schedule_entry sends unpublishAt and the note, and refuses a take-down before the go-live", async () => {
    const s = site("owner", post("p1", "draft"));
    const schedule = vi.spyOn(s, "schedule").mockResolvedValue({ done: [s.get("p1")!], failed: [] });
    const early = await runTool("schedule_entry", { id: "p1", at: soon(60), unpublishAt: soon(30) }, env(s), opts(s));
    expect(early).toMatchObject({ ok: false, error: expect.stringContaining("must come after") });
    let card: Approval | undefined;
    const at = soon(60);
    const until = soon(120);
    const r = await runTool("schedule_entry", { id: "p1", at, unpublishAt: until, commitMessage: "Launch" }, env(s), opts(s, async (a) => ((card = a), true)));
    expect(r).toMatchObject({ ok: true });
    expect(card?.facts?.map((f) => f[0])).toEqual(["Goes live", "Comes down", "Note"]);
    expect(schedule).toHaveBeenCalledWith(["p1"], new Date(at).toISOString(), new Date(until).toISOString(), "Launch");
  });

  it("unpublish_entry on a scheduled entry cancels the schedule, as cancel_schedule does", async () => {
    const s = site("owner", post("p1", "scheduled", { scheduledAt: soon(60) }));
    const unpublish = vi.spyOn(s, "unpublish").mockResolvedValue(undefined);
    let card: Approval | undefined;
    const r = await runTool("unpublish_entry", { id: "p1" }, env(s), opts(s, async (a) => ((card = a), true)));
    expect(card?.title).toBe("Cancel the schedule of Post p1");
    expect(r).toMatchObject({ ok: true, outcome: { summary: "Unscheduled Post p1" } });
    expect(unpublish).toHaveBeenCalledWith("p1");
    const again = await runTool("cancel_schedule", { id: "p1" }, env(s), opts(s));
    expect(again).toMatchObject({ ok: true });
    expect(unpublish).toHaveBeenCalledTimes(2);
    s.entries.set("p2", post("p2", "draft"));
    expect(await runTool("cancel_schedule", { id: "p2" }, env(s), opts(s))).toMatchObject({ ok: false, error: expect.stringContaining("is not scheduled") });
  });

  it("unpublish_entry with unpublishAt sets a take-down time on a live entry instead of taking it down now", async () => {
    const s = site("owner", post("p1", "published"));
    const save = vi.spyOn(s, "saveWith").mockResolvedValue(s.get("p1"));
    const unpublish = vi.spyOn(s, "unpublish");
    const at = soon(90);
    const r = await runTool("unpublish_entry", { id: "p1", unpublishAt: at }, env(s), opts(s));
    expect(r).toMatchObject({ ok: true, outcome: { summary: expect.stringMatching(/^Scheduled Post p1 to come down/) } });
    expect(save).toHaveBeenCalledWith("p1", { unpublishAt: new Date(at).toISOString() });
    expect(unpublish).not.toHaveBeenCalled();
  });

  it("unpublish_entry with clearUnpublishAt keeps a live entry up, after its own card; update_entry_draft points there", async () => {
    const was = soon(90);
    const s = site("owner", post("p1", "published", { unpublishAt: was }), post("p2", "published"), post("p3", "scheduled", { scheduledAt: soon(60), unpublishAt: soon(120) }));
    const save = vi.spyOn(s, "saveWith").mockResolvedValue(s.get("p1"));
    const unpublish = vi.spyOn(s, "unpublish");
    const draftTool = await runTool("update_entry_draft", { id: "p1", clearUnpublishAt: true }, env(s), opts(s));
    expect(draftTool).toMatchObject({ ok: false, error: expect.stringContaining("unpublish_entry with clearUnpublishAt") });
    let card: Approval | undefined;
    const r = await runTool("unpublish_entry", { id: "p1", clearUnpublishAt: true }, env(s), opts(s, async (a) => ((card = a), true)));
    expect(card).toMatchObject({ title: "Keep Post p1 on the site", action: "Remove take-down time" });
    expect(card?.danger).toBeFalsy();
    expect(r).toMatchObject({ ok: true, outcome: { summary: "Removed the take-down time of Post p1", output: { unpublishAt: null, previously: was } } });
    expect(save).toHaveBeenCalledWith("p1", { clearUnpublishAt: true });
    expect(unpublish).not.toHaveBeenCalled();
    const ask = vi.fn(async () => true);
    expect(await runTool("unpublish_entry", { id: "p2", clearUnpublishAt: true }, env(s), opts(s, ask))).toMatchObject({ ok: false, error: expect.stringContaining("has no take-down time") });
    expect(await runTool("unpublish_entry", { id: "p3", clearUnpublishAt: true }, env(s), opts(s, ask))).toMatchObject({ ok: false, error: expect.stringContaining("update_entry_draft") });
    expect(await runTool("unpublish_entry", { id: "p1", clearUnpublishAt: true, unpublishAt: soon(60) }, env(s), opts(s, ask))).toMatchObject({ ok: false, error: expect.stringContaining("not both") });
    expect(ask).not.toHaveBeenCalled();
  });

  it("unpublish_entry with clearUnpublishAt leaves the entry alone when its take-down time changed after the card", async () => {
    const s = site("owner", post("p1", "published", { unpublishAt: soon(90) }));
    const save = vi.spyOn(s, "saveWith");
    const r = await runTool("unpublish_entry", { id: "p1", clearUnpublishAt: true }, env(s), opts(s, async () => ((s.entries.get("p1")!.unpublishAt = soon(200)), true)));
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining("take-down time changed") });
    expect(save).not.toHaveBeenCalled();
  });

  it("schedule_entry and publish_entries name the fields Core refused", async () => {
    const s = site("owner", post("p1", "draft"), post("p2", "draft", { data: { title: "New" } }));
    const issues = [{ field: "published_on", label: "Published on", message: "Published on is required" }];
    vi.spyOn(s, "schedule").mockResolvedValue({ done: [], failed: [{ entry: s.get("p1")!, message: "entry schedule validation failed", issues }] });
    const scheduled = await runTool("schedule_entry", { id: "p1", at: soon(60) }, env(s), opts(s));
    expect(scheduled).toMatchObject({ ok: false, error: "entry schedule validation failed (Published on: Published on is required)" });
    vi.spyOn(s, "publish").mockResolvedValue({ published: [], deleted: [], failed: [{ entry: s.get("p2")!, message: "entry publish validation failed", issues }] });
    const published = await runTool("publish_entries", { ids: ["p2"] }, env(s), opts(s));
    expect(published.ok && (published.outcome.output as { failed: { message: string }[] }).failed[0]?.message).toBe("entry publish validation failed (Published on: Published on is required)");
  });

  it("update_entry_draft sets a take-down time only on scheduled entries, and checks it before changing anything", async () => {
    const s = site("owner", post("live", "published"), post("later", "scheduled", { scheduledAt: soon(60) }));
    const update = vi.spyOn(s, "update");
    const live = await runTool("update_entry_draft", { id: "live", data: { title: "New" }, unpublishAt: soon(90) }, env(s), opts(s));
    expect(live).toMatchObject({ ok: false, error: expect.stringContaining("unpublish_entry") });
    expect(update).not.toHaveBeenCalled();
    const save = vi.spyOn(s, "saveWith").mockResolvedValue(s.get("later"));
    const undo: (() => Promise<void>)[] = [];
    const r = await runTool("update_entry_draft", { id: "later", unpublishAt: soon(120), commitMessage: "Shorter run" }, env(s, {}, (_l, fn) => undo.push(fn)), opts(s));
    expect(r).toMatchObject({ ok: true });
    expect(save).toHaveBeenCalledWith("later", expect.objectContaining({ commitMessage: "Shorter run", unpublishAt: expect.any(String) }));
    expect(undo).toHaveLength(1);
  });

  it("publish_entries carries unpublishAt and the note to Core, and the card shows them", async () => {
    const s = site("owner", post("p1", "published", { data: { title: "Changed" } }));
    const publish = vi.spyOn(s, "publish").mockResolvedValue({ published: [], deleted: [], failed: [] });
    let card: Approval | undefined;
    const at = soon(600);
    await runTool("publish_entries", { ids: ["p1"], unpublishAt: at, commitMessage: "Spring offer" }, env(s), opts(s, async (a) => ((card = a), true)));
    expect(card?.facts?.map((f) => f[0])).toEqual(["Site", "Comes down", "Note"]);
    expect(publish.mock.calls[0]![1]).toEqual({ unpublishAt: new Date(at).toISOString(), commitMessage: "Spring offer" });
  });
});

describe("batches", () => {
  it("refuses more than 50 items before asking (Core's MaxBatchItems)", async () => {
    const s = site("owner", post("p1", "draft"));
    const ask = vi.fn(async () => true);
    const items = Array.from({ length: 51 }, () => ({ op: "create", data: { title: "x" } }));
    const r = await runTool("batch_entries", { postType: "posts", items }, env(s), opts(s, ask));
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining("at most 50") });
    expect(ask).not.toHaveBeenCalled();
  });

  it("refuses an entry twice, a live entry to schedule, and an op the role cannot do", async () => {
    const s = site("owner", post("p1", "published"), post("p2", "draft"));
    const twice = await runTool("batch_entries", { postType: "posts", items: [{ op: "publish", id: "p2" }, { op: "trash", id: "p2" }] }, env(s), opts(s));
    expect(twice).toMatchObject({ ok: false, error: expect.stringContaining("appears twice") });
    const live = await runTool("batch_entries", { postType: "posts", items: [{ op: "schedule", id: "p1", scheduledAt: soon(60) }] }, env(s), opts(s));
    expect(live).toMatchObject({ ok: false, error: expect.stringContaining("is live") });
    const w = site("writer", post("p2", "draft"));
    const writer = await runTool("batch_entries", { postType: "posts", items: [{ op: "create", data: { title: "Fine" } }, { op: "publish", id: "p2" }] }, env(w), opts(w));
    expect(writer).toMatchObject({ ok: false, error: expect.stringContaining("may not publish") });
  });

  it("sends exactly the card's items with their versions, then reads the entries again", async () => {
    const s = site("owner", post("p1", "published"), post("p2", "draft"));
    vi.spyOn(s, "flush").mockResolvedValue(true);
    const reload = vi.spyOn(s, "reloadEntries").mockResolvedValue(undefined);
    const batch = vi.fn(async () => [
      { index: 0, op: "unpublish", id: "p1", status: "draft", version: 4 },
      { index: 1, op: "update", id: "p2", error: { code: "validation_failed", message: "Title is too long" } },
    ]);
    let card: Approval | undefined;
    const r = await runTool("batch_entries", { postType: "posts", items: [{ op: "unpublish", id: "p1" }, { op: "update", id: "p2", data: { title: "Better" } }], commitMessage: "Tidy" }, env(s, { content: { batch } }), opts(s, async (a) => ((card = a), true)));
    expect(card?.rows.map((x) => x.tone)).toEqual(["danger", "changed"]);
    expect(card?.danger).toBe(true);
    expect(batch).toHaveBeenCalledWith("posts", [
      { op: "unpublish", id: "p1", expectedVersion: 3, commitMessage: "Tidy", confirmUnpublish: true },
      { op: "update", id: "p2", expectedVersion: 1, commitMessage: "Tidy", data: { title: "Better" }, nullClears: true },
    ]);
    expect(reload).toHaveBeenCalledWith("posts", ["p1", "p2"]);
    expect(r).toMatchObject({ ok: true, outcome: { summary: "Applied 1 of 2 changes to Posts" } });
  });
});

describe("reference options", () => {
  const ref = (to: string) => ({ key: "items", label: "Items", type: "reference", constraints: { targets: [to], multiple: true } });
  const BLOCKS = {
    components: [
      { slug: "block_projects", name: "Projects", fields: [{ key: "title", label: "Title", type: "string" }, ref("projects")] },
      { slug: "block_timeline", name: "Timeline", fields: [ref("milestones")] },
      { slug: "block_text", name: "Text", fields: [{ key: "body", label: "Body", type: "text" }] },
    ],
    postTypes: [
      {
        slug: "pages",
        singularName: "Page",
        pluralName: "Pages",
        kind: "collection",
        displayField: "title",
        fields: [
          { key: "title", label: "Title", type: "string" },
          { key: "blocks", label: "Blocks", type: "list", constraints: { of: { variants: [{ type: "text", label: "Text", componentRef: "block_text" }, { type: "projects", label: "Projects", componentRef: "block_projects" }, { type: "timeline", label: "Timeline", componentRef: "block_timeline" }] } } },
        ],
      },
    ],
  } as unknown as Schema;

  function pages() {
    const s = site("owner");
    s.schema = BLOCKS;
    const referenceOptions = vi.fn(async (_pt: string, field: string) => ({ field, targets: ["projects"], items: [{ id: "x1", postType: "projects", slug: "one", displayLabel: "One", status: "published" }], hasMore: false, totalEligible: 1 }));
    return { s, referenceOptions, e: env(s, { content: { referenceOptions } }) };
  }

  it("asks Core for a block field by its kind, as given, without list positions", async () => {
    const { s, referenceOptions, e } = pages();
    const r = await runTool("search_reference_options", { postType: "pages", field: "blocks[2].projects.items", q: "one" }, e, opts(s));
    expect(r).toMatchObject({ ok: true, outcome: { output: { field: "blocks.projects.items", options: [{ id: "x1", title: "One" }] }, summary: "Listed 1 options for Items" } });
    expect(referenceOptions).toHaveBeenCalledWith("pages", "blocks.projects.items", { q: "one", limit: 20 });
  });

  it("refuses a block field more than one kind has, unless the target names one; Core would take the first kind", async () => {
    const { s, referenceOptions, e } = pages();
    const bare = await runTool("search_reference_options", { postType: "pages", field: "blocks.items" }, e, opts(s));
    expect(bare).toMatchObject({ ok: false, error: expect.stringContaining("blocks.projects.items (projects); blocks.timeline.items (milestones)") });
    expect(referenceOptions).not.toHaveBeenCalled();
    const settled = await runTool("search_reference_options", { postType: "pages", field: "blocks.1.items", target: "milestones" }, e, opts(s));
    expect(settled).toMatchObject({ ok: true, outcome: { output: { field: "blocks.timeline.items" } } });
    expect(referenceOptions).toHaveBeenCalledWith("pages", "blocks.timeline.items", { target: "milestones", limit: 20 });
  });
});

describe("media", () => {
  const asset = (id: string): MediaAsset => ({ id, kind: "image", mimeType: "image/jpeg", filename: `${id}.jpg`, byteSize: 10, url: `/m/${id}`, status: "ready", createdAt: "" });

  it("delete_media says where a file is used and forces only after that, for owners and admins", async () => {
    const s = site("owner", post("p1", "published", { data: { title: "With cover", cover: { assetId: "m1" } }, published: { title: "With cover", cover: { assetId: "m1" } } }));
    s.assets = [asset("m1")];
    const remove = vi.spyOn(s, "removeAsset").mockResolvedValue(undefined);
    const ask = vi.fn(async () => true);
    const early = await runTool("delete_media", { assetId: "m1", force: true }, env(s), opts(s, ask));
    expect(early).toMatchObject({ ok: false, error: expect.stringContaining("without force first") });
    const used = await runTool("delete_media", { assetId: "m1" }, env(s), opts(s, ask));
    expect(used).toMatchObject({ ok: false, error: expect.stringContaining("is used by With cover (live)") });
    expect(ask).not.toHaveBeenCalled();
    const editor = site("editor", s.get("p1")!);
    editor.assets = s.assets;
    await runTool("delete_media", { assetId: "m1" }, env(editor), opts(editor, ask));
    expect(await runTool("delete_media", { assetId: "m1", force: true }, env(editor), opts(editor, ask))).toMatchObject({ ok: false, error: expect.stringContaining("Only owners and admins") });
    const forced = await runTool("delete_media", { assetId: "m1", force: true }, env(s), opts(s, ask));
    expect(forced).toMatchObject({ ok: true, outcome: { summary: "Deleted m1.jpg" } });
    expect(ask).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith("m1", true);
  });

  it("delete_media deletes an unused file without force", async () => {
    const s = site("editor");
    s.assets = [asset("m2")];
    const remove = vi.spyOn(s, "removeAsset").mockResolvedValue(undefined);
    expect(await runTool("delete_media", { assetId: "m2" }, env(s), opts(s))).toMatchObject({ ok: true });
    expect(remove).toHaveBeenCalledWith("m2", false);
  });

  it("import_media_from_url undoes only a file that is new to Media", async () => {
    const s = site("writer");
    s.assets = [asset("old")];
    const undo: string[] = [];
    vi.spyOn(s, "importAsset").mockResolvedValueOnce(asset("new")).mockResolvedValueOnce(asset("old"));
    const fresh = await runTool("import_media_from_url", { url: "https://example.com/a.jpg", alt: "A harbour at dawn", focalPoint: { x: 0.5, y: 0.3 } }, env(s, {}, (l) => undo.push(l)), opts(s));
    expect(fresh).toMatchObject({ ok: true, outcome: { output: { alreadyInMedia: false } } });
    const again = await runTool("import_media_from_url", { url: "https://example.com/b.jpg", alt: "The same file" }, env(s, {}, (l) => undo.push(l)), opts(s));
    expect(again).toMatchObject({ ok: true, outcome: { output: { alreadyInMedia: true } } });
    expect(undo).toEqual(["Import of new.jpg"]);
    expect(await runTool("import_media_from_url", { url: "file:///etc/passwd", alt: "x" }, env(s), opts(s))).toMatchObject({ ok: false });
    expect(await runTool("import_media_from_url", { url: "https://example.com/c.jpg", alt: "x", focalPoint: { x: 2, y: 0 } }, env(s), opts(s))).toMatchObject({ ok: false, error: expect.stringContaining("between 0 and 1") });
  });
});

describe("history and the trash", () => {
  it("restore_version is one undo step with the rest of the turn: undo puts the draft back", async () => {
    const s = site("owner", post("p1", "draft", { version: 5, data: { title: "Now" }, synced: { title: "Now" } }));
    const restored: AdminEntry = { id: "p1", postTypeSlug: "posts", status: "draft", slug: "p1", version: 6, draftData: { title: "Before" }, createdAt: "", updatedAt: "" };
    const patch = vi.fn(async () => ({ ...restored, version: 7, draftData: { title: "Now" } }));
    setApi(s, { content: { restoreVersion: vi.fn(async () => restored), patch } });
    s.beginGroup("AI turn", "turn-1");
    const r = await runTool("restore_version", { id: "p1", version: 2 }, env(s), opts(s));
    s.endGroup();
    expect(r).toMatchObject({ ok: true, outcome: { summary: "Restored Before to version 2" } });
    expect(s.get("p1")!.data).toEqual({ title: "Before" });
    expect(s.undoStep("turn-1")).toBe(true);
    expect(s.get("p1")!.data).toEqual({ title: "Now" });
    expect(await runTool("restore_version", { id: "p1", version: 9 }, env(s), opts(s))).toMatchObject({ ok: false, error: expect.stringContaining("earlier version") });
  });

  it("restore_entry brings an entry back from the trash, and undo trashes it again", async () => {
    const s = site("editor");
    const trashed: AdminEntry = { id: "t1", postTypeSlug: "posts", status: "trashed", slug: "gone", version: 4, draftData: { title: "Gone" }, createdAt: "", updatedAt: "" };
    const back = post("t1", "draft", { data: { title: "Gone" } });
    vi.spyOn(s, "restoreTrashed").mockImplementation(async () => (s.entries.set("t1", back), back));
    const trash = vi.spyOn(s, "trash").mockResolvedValue(undefined);
    const undo: (() => Promise<void>)[] = [];
    const r = await runTool("restore_entry", { postType: "posts", id: "t1" }, env(s, { content: { get: async () => trashed } }, (_l, fn) => undo.push(fn)), opts(s));
    expect(r).toMatchObject({ ok: true, outcome: { summary: "Restored Gone from the trash" } });
    await undo[0]!();
    expect(trash).toHaveBeenCalledWith("t1");
  });

  it("purge_entry deletes only what is in the trash, after a card that says it cannot be undone", async () => {
    const s = site("admin");
    const a: AdminEntry = { id: "t1", postTypeSlug: "posts", status: "trashed", slug: "gone", version: 4, draftData: { title: "Gone" }, trashedAt: "2026-12-01T10:00:00Z", createdAt: "", updatedAt: "" };
    const purge = vi.spyOn(s, "purge").mockResolvedValue(undefined);
    let card: Approval | undefined;
    const r = await runTool("purge_entry", { postType: "posts", id: "t1" }, env(s, { content: { get: async () => a } }), opts(s, async (c) => ((card = c), true)));
    expect(card).toMatchObject({ title: "Delete Gone for good", danger: true, rows: [{ detail: "Cannot be undone" }] });
    expect(r).toMatchObject({ ok: true });
    expect(purge).toHaveBeenCalledTimes(1);
    const live = await runTool("purge_entry", { postType: "posts", id: "t1" }, env(s, { content: { get: async () => ({ ...a, status: "draft" }) } }), opts(s));
    expect(live).toMatchObject({ ok: false, error: expect.stringContaining("trash_entry") });
  });

  it("recent_activity asks Core's audit log for this site only, and names entries by their titles", async () => {
    const s = site("owner", post("p1", "published"));
    s.site = { id: "site-1", slug: "default", name: "Dock" } as Store["site"];
    const list = vi.spyOn(apiModule.audit, "list").mockResolvedValue({ items: [{ id: "a1", organizationId: "o", siteId: "site-1", actorKind: "user", actorId: "u", actorName: "Theo", action: "entry.published", resourceType: "entry", resourceId: "p1", diffSummary: { version: 3 }, createdAt: "2026-12-15T09:00:00Z" }], hasMore: false });
    const r = await runTool("recent_activity", { entryId: "p1" }, env(s), opts(s));
    expect(list).toHaveBeenCalledWith({ siteId: "site-1", limit: 20, resourceType: "entry", resourceId: "p1" });
    expect(r).toMatchObject({ ok: true, outcome: { output: { activity: [{ who: "Theo", action: "entry.published", what: "Post p1" }] } } });
  });
});

describe("list_entries keeps today's results", () => {
  it("lists from the store without asking Core when q, includeTrashed and archived or trashed are not given", async () => {
    const s = site("owner", post("p1", "draft"), post("p2", "published"));
    const r = await runTool("list_entries", { postType: "posts", status: "draft" }, env(s, {}), opts(s));
    expect(r).toMatchObject({ ok: true, outcome: { output: { total: 1, entries: [{ id: "p1" }] }, summary: "Listed 1 post" } });
  });

  it("asks Core for a search and for trashed entries", async () => {
    const s = site("owner", post("p1", "draft"));
    const page = vi.fn(async () => ({ items: [{ id: "x", postTypeSlug: "posts", status: "trashed", slug: "old", version: 1, draftData: { title: "Old" }, createdAt: "", updatedAt: "" }], hasMore: false }));
    const r = await runTool("list_entries", { postType: "posts", q: "old", status: "trashed" }, env(s, { content: { page } }), opts(s));
    expect(page).toHaveBeenCalledWith("posts", { q: "old", status: "trashed", includeTrashed: true, limit: 25 });
    expect(r).toMatchObject({ ok: true, outcome: { output: { entries: [{ id: "x", title: "Old", status: "trashed" }] } } });
  });
});

describe("webhooks", () => {
  const hook = { id: "w1", siteId: "s", name: "Deploy", url: "https://ci.example.com/hook", events: ["entry.published"], enabled: true, version: 1, createdAt: "", updatedAt: "" };

  it("update_webhook shows a rotated secret to the person, never to the model", async () => {
    const s = site("owner");
    const update = vi.fn(async () => ({ webhook: hook, signingSecret: "whsec_secret_value" }));
    const r = await runTool("update_webhook", { id: "w1", rotateSecret: true }, env(s, { webhooks: { get: async () => hook, update } }), opts(s));
    expect(update).toHaveBeenCalledWith("w1", { rotateSecret: true });
    if (!r.ok) throw new Error(r.error);
    expect(r.outcome.secret?.value).toBe("whsec_secret_value");
    expect(JSON.stringify(r.outcome.output)).not.toContain("whsec");
  });

  it("replay_webhook_delivery refuses a webhook that is off, and a delivery that went through", async () => {
    const s = site("owner");
    const off = await runTool("replay_webhook_delivery", { webhookId: "w1", deliveryId: "d1" }, env(s, { webhooks: { get: async () => ({ ...hook, enabled: false }) } }), opts(s));
    expect(off).toMatchObject({ ok: false, error: expect.stringContaining("switched off") });
    const delivered = { id: "d1", webhookId: "w1", outboxEventId: "o", eventType: "entry.published", requestUrl: "", payload: {}, status: "delivered", attempts: 1, maxAttempts: 5, nextAttemptAt: "", createdAt: "" };
    const deliveries = vi.fn(async (_id: string, q: { status?: string }) => ({ items: q.status ? [] : [delivered], hasMore: false }));
    const done = await runTool("replay_webhook_delivery", { webhookId: "w1", deliveryId: "d1" }, env(s, { webhooks: { get: async () => hook, deliveries } }), opts(s));
    expect(done).toMatchObject({ ok: false, error: expect.stringContaining("only failed or dead-letter") });
  });
});
