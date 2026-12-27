/**
 * The AI's tools: approval tiers; High-Impact tools never run without a human approval;
 * Schema tools ask first unless set to run at once; an account is never offered a tool its role
 * cannot use; arguments are checked before anything runs.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../src/lib/api";
import { Store, type Entry } from "../src/lib/store";
import type { User } from "../src/lib/types";
import { ALL_TOOLS, needsApproval, runTool, TOOL_TABLE, toolNamed, toolsFor, uploadFile, uploadName, UPLOAD_LIMIT, validateInput, type ToolEnv } from "../src/ai/tools";
import type { MediaAsset } from "../src/lib/types";
import type { Approval, JsonSchema, ToolTier } from "../src/ai/types";

/** Tool catalog grouped by approval tier (Read, Draft, Schema, High-Impact). */
const SPEC: Record<ToolTier, string[]> = {
  read: [
    ...["list_sites", "get_site", "get_schema", "list_entries", "get_entry", "get_singleton", "list_media", "view_media", "get_visibility", "preview_visibility_artifact", "list_redirects", "list_webhooks", "list_versions", "diff_versions"],
    ...["load_skill", "list_schema_versions", "list_trash", "list_scheduled", "search_reference_options", "list_webhook_deliveries", "recent_activity"],
    ...["list_translations"],
    ...["list_forms", "get_form", "list_form_submissions"],
    ...["list_env_vars"],
    ...["list_files", "read_file", "search_files", "get_build_status", "web_fetch", "inspect_reference", "read_local_file", "list_local_dir", "ask_user", "suggest_handoff"],
    ...["review_page", "browser_screenshot", "browser_snapshot", "browser_click", "browser_type", "browser_press_key", "browser_scroll", "browser_hover", "browser_navigate", "browser_wait", "browser_console", "browser_network", "browser_eval", "browser_device", "dev_server_logs"],
  ],
  draft: [
    ...["create_page", "create_entry", "update_entry_draft", "update_singleton_draft", "add_block", "update_block", "move_block", "remove_block", "upload_media", "update_media_meta", "create_redirect", "update_visibility", "update_site_details"],
    ...["restore_version", "restore_entry", "import_media_from_url"],
    ...["translate_entry"],
    ...["schedule_entry", "cancel_schedule", "archive_entry", "trash_entry", "delete_redirect", "create_webhook", "update_webhook", "test_webhook", "replay_webhook_delivery"],
    ...["create_form", "update_form"],
    ...["request_env_var"],
    ...["write_file", "edit_file", "delete_file", "build_preview"],
  ],
  schema: ["create_component", "update_component", "create_post_type", "update_post_type"],
  high: [
    ...["publish_entries", "unpublish_entry", "purge_entry", "delete_post_type", "delete_component", "delete_media", "delete_webhook", "pause_agent_writes", "resume_agent_writes", "batch_entries", "import_site_ndjson"],
    ...["delete_form"],
  ],
};

/** The smallest input a schema accepts. */
function sample(s: JsonSchema): unknown {
  const t = Array.isArray(s.type) ? s.type[0] : s.type;
  if (s.enum?.length) return s.enum[0];
  if (t === "object") return Object.fromEntries((s.required ?? []).map((k) => [k, sample(s.properties?.[k] ?? {})]));
  if (t === "array") return s.minItems ? Array.from({ length: s.minItems }, () => sample(s.items ?? {})) : [];
  if (t === "integer" || t === "number") return s.minimum ?? 1;
  if (t === "boolean") return true;
  return "x";
}

const user = (role: string, extra: Partial<User> = {}): User => ({ id: `u-${role}`, email: `${role}@example.com`, role, ...extra });
const env = (store = new Store()): ToolEnv => ({ store, api: {} as ToolEnv["api"], listSites: async () => [], compensate: () => undefined });

afterEach(() => vi.restoreAllMocks());

describe("the tool table", () => {
  it("matches the expected approval tiers", () => {
    expect(Object.fromEntries(Object.entries(TOOL_TABLE).map(([k, v]) => [k, [...v]]))).toEqual(SPEC);
  });

  it("every tool in the table exists with its tier, and there is no other", () => {
    const names = ALL_TOOLS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    expect([...names].sort()).toEqual(Object.values(SPEC).flat().sort());
    for (const [tier, list] of Object.entries(SPEC)) for (const n of list) expect(toolNamed(n)?.tier, n).toBe(tier);
  });

  it("every input schema is a closed object with described properties", () => {
    for (const t of ALL_TOOLS) {
      expect(t.input_schema.type, t.name).toBe("object");
      expect(t.input_schema.additionalProperties, t.name).toBe(false);
      expect(t.description.length, t.name).toBeGreaterThan(20);
      for (const r of t.input_schema.required ?? []) expect(t.input_schema.properties, `${t.name}.${r}`).toHaveProperty(r);
      expect(validateInput(t.input_schema, sample(t.input_schema)), t.name).toBeNull();
    }
  });
});

describe("approvals", () => {
  const high = ALL_TOOLS.filter((t) => t.tier === "high");

  it.each(["confirm", "auto"] as const)("High-Impact tools never run when the person declines (schema setting %s)", async (schemaTier) => {
    expect(high).toHaveLength(12);
    for (const def of high) {
      const run = vi.spyOn(def, "run").mockResolvedValue({ output: null, summary: "ran" });
      expect(def.prepare, def.name).toBeDefined();
      vi.spyOn(def, "prepare").mockResolvedValue({ approval: { title: `Do ${def.name}`, rows: [], action: "Go" }, scope: { site: "" } });
      const asked: Approval[] = [];
      const r = await runTool(def.name, sample(def.input_schema) as Record<string, unknown>, env(), { schemaTier, user: user("owner"), approve: async (a) => (asked.push(a), false) });
      expect(asked, def.name).toHaveLength(1);
      expect(run, def.name).not.toHaveBeenCalled();
      expect(r).toMatchObject({ ok: false, cancelled: true });
      expect(needsApproval(def, schemaTier)).toBe(true);
    }
  });

  it("a High-Impact tool runs only after approve() resolves true, once", async () => {
    const def = toolNamed("pause_agent_writes")!;
    const run = vi.spyOn(def, "run").mockResolvedValue({ output: { paused: true }, summary: "Paused" });
    let release!: (yes: boolean) => void;
    const pending = runTool(def.name, {}, env(), { schemaTier: "auto", user: user("owner"), approve: () => new Promise((r) => (release = r)) });
    await new Promise((r) => setTimeout(r, 5));
    expect(run).not.toHaveBeenCalled();
    release(true);
    expect(await pending).toMatchObject({ ok: true, outcome: { summary: "Paused" } });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("the card is built from the actual arguments", async () => {
    const s = new Store();
    s.user = user("owner");
    const e: Entry = { id: "e1", postType: "posts", singleton: false, slug: "hello", status: "published", version: 2, data: { title: "New title" }, synced: { title: "New title" }, syncedSlug: "hello", published: { title: "Old title" }, createdAt: "", updatedAt: "", rev: 0, removed: false };
    s.entries.set(e.id, e);
    let card: Approval | undefined;
    await runTool("publish_entries", { ids: ["e1"] }, env(s), { schemaTier: "confirm", user: s.user, approve: async (a) => ((card = a), false) });
    expect(card?.title).toBe("Publish 1 change");
    expect(card?.rows[0]).toMatchObject({ tone: "changed" });
    expect(JSON.stringify(card)).toContain("New title");
    const missing = await runTool("publish_entries", { ids: ["nope"] }, env(s), { schemaTier: "confirm", user: s.user, approve: async () => true });
    expect(missing).toMatchObject({ ok: false });
  });

  it("Schema tools ask first by default and run at once when set", async () => {
    for (const def of ALL_TOOLS.filter((t) => t.tier === "schema")) {
      vi.spyOn(def, "run").mockResolvedValue({ output: null, summary: "ok" });
      if (def.prepare) vi.spyOn(def, "prepare").mockResolvedValue({ approval: { title: "Change", rows: [], action: "Save" } });
      const input = sample(def.input_schema) as Record<string, unknown>;
      const ask = vi.fn(async () => false);
      await runTool(def.name, input, env(), { schemaTier: "confirm", user: user("owner"), approve: ask });
      expect(ask, def.name).toHaveBeenCalledTimes(1);
      const never = vi.fn(async () => false);
      expect(await runTool(def.name, input, env(), { schemaTier: "auto", user: user("owner"), approve: never })).toMatchObject({ ok: true });
      expect(never, def.name).not.toHaveBeenCalled();
    }
  });

  it("Read and Draft tools never ask", () => {
    for (const def of ALL_TOOLS.filter((t) => t.tier === "read" || t.tier === "draft")) {
      expect(needsApproval(def, "confirm"), def.name).toBe(false);
      expect(def.prepare, def.name).toBeUndefined();
    }
  });
});

describe("what an approval binds", () => {
  const published = (id: string, before: string, after: string): Entry => ({ id, postType: "posts", singleton: false, slug: id, status: "published", version: 2, data: { title: after }, synced: { title: after }, syncedSlug: id, published: { title: before }, createdAt: "", updatedAt: "", rev: 0, removed: false });
  const draft = (id: string): Entry => ({ id, postType: "posts", singleton: false, slug: id, status: "draft", version: 1, data: { title: id }, synced: { title: id }, syncedSlug: id, published: null, createdAt: "", updatedAt: "", rev: 0, removed: false });
  const siteStore = () => {
    const s = new Store();
    s.user = user("owner");
    s.slug = "default";
    return s;
  };

  it("Publish everything leaves out a page that was taken down, unless its id is given", async () => {
    const s = siteStore();
    s.entries.set("e1", published("e1", "Old", "New"));
    s.entries.set("gone", { ...draft("gone"), publishedAt: "2026-01-01T00:00:00Z" });
    const publish = vi.spyOn(s, "publish").mockResolvedValue({ published: [], deleted: [], failed: [] });
    for (const [input, ids] of [[{}, ["e1"]], [{}, ["e1"]], [{ ids: ["gone"] }, ["gone"]]] as const) {
      await runTool("publish_entries", input as Record<string, unknown>, env(s), { schemaTier: "confirm", user: s.user, approve: async () => true });
      expect([...publish.mock.lastCall![0]!]).toEqual(ids);
    }
  });

  it("Publish everything publishes only the changes the card listed: a draft added after the card appears is not published", async () => {
    const s = siteStore();
    s.entries.set("e1", published("e1", "Old", "New"));
    const publish = vi.spyOn(s, "publish").mockResolvedValue({ published: [], deleted: [], failed: [] });
    let shown: Approval | undefined;
    const r = await runTool("publish_entries", {}, env(s), {
      schemaTier: "confirm",
      user: s.user,
      approve: async (a) => {
        shown = a;
        // While the card is open, a new draft appears (another tool, another tab, the person).
        s.entries.set("e2", draft("e2"));
        s.emit();
        expect(s.pending.map((p) => p.entry.id).sort()).toEqual(["e1", "e2"]);
        return true;
      },
    });
    expect(r).toMatchObject({ ok: true });
    expect(shown?.rows).toHaveLength(1);
    expect(publish).toHaveBeenCalledTimes(1);
    expect([...(publish.mock.calls[0]![0] as Set<string>)]).toEqual(["e1"]);
  });

  it("an entry edited after the card appears is not published at all", async () => {
    const s = siteStore();
    s.entries.set("e1", published("e1", "Old", "New"));
    const publish = vi.spyOn(s, "publish").mockResolvedValue({ published: [], deleted: [], failed: [] });
    const r = await runTool("publish_entries", { ids: ["e1"] }, env(s), {
      schemaTier: "confirm",
      user: s.user,
      approve: async () => {
        s.entries.set("e1", published("e1", "Old", "Newer, unseen"));
        return true;
      },
    });
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining("changed after the approval card") });
    expect(publish).not.toHaveBeenCalled();
  });

  it("the import applies the very file that was dry-run", async () => {
    const s = siteStore();
    vi.spyOn(s, "load").mockResolvedValue(undefined as never);
    const bodies: { text: string; dryRun: boolean }[] = [];
    const api = {
      portable: {
        import: async (blob: Blob, o?: { dryRun?: boolean }) => {
          bodies.push({ text: await blob.text(), dryRun: Boolean(o?.dryRun) });
          return { valid: true, summary: { dryRun: Boolean(o?.dryRun), postTypes: 1, components: 0, entries: 2, media: 0, redirects: 0, warnings: [] } };
        },
      },
    };
    const input = { ndjson: '{"kind":"header"}\n{"kind":"entry"}' };
    const r = await runTool("import_site_ndjson", input, { ...env(s), api: api as unknown as ToolEnv["api"] }, {
      schemaTier: "confirm",
      user: s.user,
      approve: async () => {
        input.ndjson = '{"kind":"something else"}';
        return true;
      },
    });
    expect(r).toMatchObject({ ok: true });
    expect(bodies.map((b) => b.dryRun)).toEqual([true, false]);
    expect(bodies[1]!.text).toBe(bodies[0]!.text);
  });

  it("trash and unpublish act on the entry shown, and nothing runs on another site", async () => {
    const s = siteStore();
    s.entries.set("e1", published("e1", "Live", "Live"));
    const trash = vi.spyOn(s, "trash").mockResolvedValue(undefined as never);
    expect(await runTool("trash_entry", { id: "e1" }, env(s), { schemaTier: "confirm", user: s.user, approve: async () => true })).toMatchObject({ ok: true });
    expect(trash).toHaveBeenCalledWith("e1");
    const unpublish = vi.spyOn(s, "unpublish").mockResolvedValue(undefined as never);
    const moved = await runTool("unpublish_entry", { id: "e1" }, env(s), {
      schemaTier: "confirm",
      user: s.user,
      approve: async () => {
        s.slug = "other";
        return true;
      },
    });
    expect(moved).toMatchObject({ ok: false, error: expect.stringContaining("site changed") });
    expect(unpublish).not.toHaveBeenCalled();
  });

  it("a High-Impact tool whose card resolves no scope never asks and never runs", async () => {
    const def = toolNamed("pause_agent_writes")!;
    vi.spyOn(def, "prepare").mockResolvedValue({ approval: { title: "Pause", rows: [], action: "Pause" } });
    const run = vi.spyOn(def, "run");
    const ask = vi.fn(async () => true);
    expect(await runTool(def.name, {}, env(), { schemaTier: "confirm", user: user("owner"), approve: ask })).toMatchObject({ ok: false });
    expect(ask).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("every High-Impact tool's run reads its scope", () => {
    for (const def of ALL_TOOLS.filter((t) => t.tier === "high")) expect(def.run.toString(), def.name).toMatch(/scoped\b/);
  });
});

describe("receipts name things, never slugs", () => {
  it("models, components, blocks and fields by their display names", async () => {
    const s = new Store();
    s.user = user("owner");
    s.schema = {
      components: [{ slug: "block_hero", label: "Hero", fields: [] }],
      postTypes: [{ slug: "case_studies", singularName: "Case study", pluralName: "Case studies", kind: "collection", fields: [{ key: "summary_text", label: "Summary", type: "text" }] }],
    } as unknown as Store["schema"];
    const e = env(s);
    const d = (name: string, input: Record<string, unknown>) => toolNamed(name)!.describe(e, input);
    expect(d("get_schema", { component: "block_hero" })).toBe("Read Hero component");
    expect(d("get_schema", { postType: "case_studies" })).toBe("Read Case studies model");
    expect(d("update_component", { slug: "block_hero" })).toBe("Updated Hero component");
    expect(d("update_post_type", { slug: "case_studies" })).toBe("Updated Case studies model");
    expect(d("delete_post_type", { slug: "case_studies" })).toBe("Deleted Case studies model");
    expect(d("delete_component", { slug: "block_hero" })).toBe("Deleted Hero component");
    expect(d("create_component", { slug: "pricing_tier", label: "Pricing tier" })).toBe("Created Pricing tier component");
    expect(d("add_block", { pageId: "p", type: "photo_grid" })).toBe("Added Photo grid to a page");
    const r = await runTool("get_schema", { component: "block_hero" }, e, { schemaTier: "confirm", user: s.user, approve: async () => false });
    expect(r).toMatchObject({ ok: true, outcome: { summary: "Read Hero component" } });
    for (const t of ALL_TOOLS) {
      const label = t.describe(e, { slug: "case_studies", component: "block_hero", postType: "case_studies", label: "Pricing tier", pluralName: "Pricing tiers", type: "photo_grid" });
      expect(label, t.name).not.toMatch(/block_hero|case_studies|photo_grid|_/);
    }
  });
});

describe("rights", () => {
  const names = (u: User | null) => toolsFor(u).map((t) => t.name);

  it("a viewer is offered reading only", () => {
    const v = names(user("viewer"));
    expect(v.length).toBeGreaterThan(0);
    for (const n of v) expect(toolNamed(n)!.tier, n).toBe("read");
    expect(v).not.toContain("list_webhooks");
  });

  it("a writer drafts but never publishes, deletes or changes the schema", () => {
    const w = names(user("writer"));
    expect(w).toContain("update_block");
    expect(w).toContain("create_entry");
    for (const n of ["publish_entries", "trash_entry", "unpublish_entry", "create_component", "update_post_type", "create_webhook", "pause_agent_writes", "import_site_ndjson", "update_visibility", "create_redirect"]) expect(w, n).not.toContain(n);
  });

  it("an editor publishes but does not touch the schema, webhooks or the agent switch", () => {
    const e = names(user("editor"));
    expect(e).toContain("publish_entries");
    expect(e).toContain("trash_entry");
    for (const n of ["create_component", "delete_post_type", "create_webhook", "pause_agent_writes", "import_site_ndjson"]) expect(e, n).not.toContain(n);
  });

  it("an owner gets every tool (but the language tools on a one-language site, workspace tools when no workspace is attached and the browser's tools outside the desktop app); nobody signed in gets none; an unknown role gets none", () => {
    expect(names(user("owner")).length).toBe(ALL_TOOLS.length - 11 - 16 - 2 - 2);
    expect(names(user("owner"))).not.toContain("browser_screenshot");
    expect(names(user("owner"))).not.toContain("read_local_file");
    expect(names(user("owner"))).not.toContain("list_local_dir");
    expect(names(user("owner"))).toContain("ask_user");
    expect(names(user("owner"))).not.toContain("translate_entry");
    expect(names(user("owner"))).not.toContain("write_file");
    expect(names(user("owner"))).not.toContain("request_env_var");
    expect(names(null)).toEqual([]);
    expect(names(user("superuser"))).toEqual([]);
  });

  it("runTool refuses a tool the account may not use, even if the model names it", async () => {
    const def = toolNamed("publish_entries")!;
    const run = vi.spyOn(def, "run");
    const ask = vi.fn(async () => true);
    expect(await runTool("publish_entries", {}, env(), { schemaTier: "auto", user: user("writer"), approve: ask })).toMatchObject({ ok: false });
    expect(ask).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(await runTool("drop_database", {}, env(), { schemaTier: "auto", user: user("owner"), approve: ask })).toMatchObject({ ok: false, error: expect.stringContaining("no tool") });
  });
});

describe("arguments", () => {
  it("are checked before anything runs or asks", async () => {
    const def = toolNamed("trash_entry")!;
    const run = vi.spyOn(def, "run");
    const ask = vi.fn(async () => true);
    const bad = await runTool("trash_entry", { id: 5 } as unknown as Record<string, unknown>, env(), { schemaTier: "auto", user: user("owner"), approve: ask });
    expect(bad).toMatchObject({ ok: false, error: expect.stringContaining("Invalid arguments") });
    expect(ask).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("types, required keys, enums and unknown keys", () => {
    const s: JsonSchema = { type: "object", properties: { a: { type: "string" }, n: { type: "integer", minimum: 0 }, k: { type: "string", enum: ["x", "y"] } }, required: ["a"], additionalProperties: false };
    expect(validateInput(s, { a: "ok", n: 2, k: "x" })).toBeNull();
    expect(validateInput(s, {})).toMatch(/a/);
    expect(validateInput(s, { a: 1 })).toBeTruthy();
    expect(validateInput(s, { a: "ok", n: 1.5 })).toBeTruthy();
    expect(validateInput(s, { a: "ok", k: "z" })).toBeTruthy();
    expect(validateInput(s, { a: "ok", extra: true })).toMatch(/extra/);
  });
});

describe("upload_media", () => {
  const PNG = btoa(String.fromCharCode(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82));
  const asset = (over: Partial<MediaAsset> = {}): MediaAsset => ({ id: "m1", kind: "image", mimeType: "image/png", filename: "x.png", byteSize: 16, url: "/delivery/v1/media/m1", status: "ready", createdAt: "", ...over });
  /** A store whose uploads are recorded instead of sent; returns the File it was given. */
  function uploading() {
    const s = new Store();
    s.user = user("writer");
    const sent: File[] = [];
    vi.spyOn(s, "upload").mockImplementation(async (f: File) => (sent.push(f), asset({ id: "m-new", filename: f.name, mimeType: f.type })));
    const meta = vi.spyOn(s, "updateAsset").mockResolvedValue(undefined);
    const removed = vi.spyOn(s, "removeAsset").mockResolvedValue(undefined);
    const undo: { label: string; run: () => Promise<void> }[] = [];
    const e: ToolEnv = { store: s, api: {} as ToolEnv["api"], listSites: async () => [], compensate: (label, run) => void undo.push({ label, run }) };
    return { s, e, sent, meta, removed, undo };
  }
  const run = (e: ToolEnv, input: Record<string, unknown>, who = user("writer")) => runTool("upload_media", input, e, { schemaTier: "confirm", user: who, approve: async () => true });

  it("is a Draft tool that never asks, gated on uploading media", () => {
    const def = toolNamed("upload_media")!;
    expect(def.tier).toBe("draft");
    expect(needsApproval(def, "confirm")).toBe(false);
    expect(def.input_schema.required).toEqual(["filename", "alt"]);
    expect(toolsFor(user("writer")).map((t) => t.name)).toContain("upload_media");
    expect(toolsFor(user("viewer")).map((t) => t.name)).not.toContain("upload_media");
  });

  it("a viewer cannot upload, even when the model names the tool", async () => {
    const { e, sent } = uploading();
    expect(await run(e, { filename: "a.png", alt: "A dot", dataBase64: PNG, contentType: "image/png" }, user("viewer"))).toMatchObject({ ok: false });
    expect(sent).toHaveLength(0);
  });

  it("uploads an image through the Media library's path, sets its text and says Uploaded", async () => {
    const { e, sent, meta } = uploading();
    const r = await run(e, { filename: "Team Photo!.PNG", alt: "The team at the workshop", caption: "Spring 2026", dataBase64: `data:image/png;base64,${PNG}`, contentType: "image/png" });
    expect(r).toMatchObject({ ok: true, outcome: { summary: "Uploaded team-photo.png", output: { id: "m-new", url: "/delivery/v1/media/m1", contentType: "image/png", alt: "The team at the workshop", caption: "Spring 2026" } } });
    expect(sent[0]).toMatchObject({ name: "team-photo.png", type: "image/png", size: 16 });
    expect(meta).toHaveBeenCalledWith("m-new", { alt: "The team at the workshop", caption: "Spring 2026" });
    expect(toolNamed("upload_media")!.describe(e, { filename: "logo.svg" })).toBe("Uploaded logo.svg");
  });

  it("sanitises SVG markup, keeps it drawable and makes it a standalone file", async () => {
    const { e, sent } = uploading();
    const markup = '<svg viewBox="0 0 24 24" onload="alert(1)"><script>alert(2)</script><style>*{}</style><a href="javascript:x"><text>hi</text></a><path d="M4 12h16" stroke="currentColor"/><image href="https://evil.example/x.png"/></svg>';
    expect(await run(e, { filename: "mark", alt: "A horizontal line", svg: markup })).toMatchObject({ ok: true, outcome: { summary: "Uploaded mark.svg" } });
    const body = await sent[0]!.text();
    expect(sent[0]!.type).toBe("image/svg+xml");
    expect(body.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true);
    expect(body).toContain('<path d="M4 12h16" stroke="currentColor"');
    for (const bad of ["script", "onload", "style", "javascript", "<text", "evil.example", "<image"]) expect(body, bad).not.toContain(bad);
  });

  it("refuses SVG that sanitising empties, and never uploads it", async () => {
    const { e, sent } = uploading();
    for (const svg of ['<svg><script>alert(1)</script><text>hello</text></svg>', "<div>not svg</div>", "<svg></svg>"]) {
      const r = await run(e, { filename: "x", alt: "x", svg });
      expect(r, svg).toMatchObject({ ok: false, error: expect.stringContaining("Nothing drawable") });
    }
    expect(sent).toHaveLength(0);
  });

  it("checks the input before anything is sent", async () => {
    const { e, sent } = uploading();
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ filename: "a", alt: "x" }, /svg .*or dataBase64/],
      [{ filename: "a", alt: "x", svg: "<svg><path d='M0 0'/></svg>", dataBase64: PNG }, /not both/],
      [{ filename: "a", alt: "   ", dataBase64: PNG, contentType: "image/png" }, /alt is required/],
      [{ filename: "a", alt: "x", dataBase64: PNG, contentType: "text/html" }, /Invalid arguments|contentType/],
      [{ filename: "a", alt: "x", dataBase64: PNG }, /contentType must be/],
      [{ filename: "a", alt: "x", dataBase64: "not base64!", contentType: "image/png" }, /not valid base64/],
      [{ filename: "a", alt: "x", dataBase64: PNG, contentType: "image/jpeg" }, /not a JPG image/],
      [{ filename: "a", alt: "x", svg: "<svg><path d='M0 0'/></svg>", contentType: "image/png" }, /image\/svg\+xml/],
    ];
    for (const [input, error] of cases) expect(await run(e, input), JSON.stringify(input)).toMatchObject({ ok: false, error: expect.stringMatching(error) });
    expect(sent).toHaveLength(0);
  });

  it("refuses files over 5 MB", () => {
    const big = "A".repeat(Math.ceil(((UPLOAD_LIMIT + 1024) * 4) / 3 / 4) * 4);
    expect(() => uploadFile({ filename: "big.png", alt: "x", dataBase64: big, contentType: "image/png" })).toThrow(/larger than 5 MB/);
  });

  it("names files as Media keeps them", () => {
    expect(uploadName("../../etc/Passwd", "image/png")).toBe("passwd.png");
    expect(uploadName("", "image/webp")).toBe("image.webp");
    expect(uploadName("Hero shot.final.JPEG", "image/jpeg")).toBe("hero-shot.final.jpg");
  });

  it("Undo removes the uploaded file", async () => {
    const { e, undo, removed } = uploading();
    await run(e, { filename: "dot.png", alt: "A dot", dataBase64: PNG, contentType: "image/png" });
    expect(undo).toHaveLength(1);
    expect(undo[0]!.label).toContain("dot.png");
    await undo[0]!.run();
    expect(removed).toHaveBeenCalledWith("m-new");
  });
});

describe("a draft Core refuses", () => {
  it("comes back to the model as an error with Core's reason, and stays an unsaved draft", async () => {
    const s = new Store();
    s.user = user("owner");
    s.slug = "default";
    s.ready = true;
    vi.spyOn(s, "postType").mockReturnValue({ slug: "pages", fields: [{ key: "title", label: "Title", type: "string" }] } as unknown as ReturnType<Store["postType"]>);
    const e: Entry = { id: "p1", postType: "pages", singleton: false, slug: "about", status: "published", version: 3, data: { title: "About" }, synced: { title: "About" }, syncedSlug: "about", published: { title: "About" }, createdAt: "", updatedAt: "", rev: 0, removed: false };
    s.entries.set(e.id, e);
    const patch = vi.fn(async () => {
      throw new ApiError("Validation failed", 422, "validation_failed", undefined, [{ field: "title", label: "Title", message: "must be at most 24 characters" }]);
    });
    (s as unknown as { api: unknown }).api = { content: { patch } };
    const r = await runTool("update_entry_draft", { id: "p1", data: { title: "A title much longer than the field allows" } }, env(s), { schemaTier: "confirm", user: s.user, approve: async () => true });
    expect(patch).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ ok: false });
    expect(r.ok === false && r.error).toMatch(/Core did not accept the change to about \(Title: must be at most 24 characters\)/i);
    expect(s.get("p1")?.data.title).toBe("A title much longer than the field allows");
    expect(s.saveState).toBe("error");
  });
});
