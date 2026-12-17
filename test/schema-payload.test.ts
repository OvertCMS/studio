import { readFileSync, existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  CORE_FIELD_TYPES,
  FIELD_TYPES,
  changes,
  cleanField,
  componentDraftOf,
  createComponentPayload,
  createPostTypePayload,
  draftOf,
  groupIssues,
  issueTarget,
  keyFor,
  localProblems,
  modelDraftOf,
  move,
  newField,
  newModelDraft,
  relabel,
  retype,
  slugFor,
  snakeCase,
  updateComponentPayload,
  updatePostTypePayload,
  type DraftField,
} from "../src/lib/schemaPayload";
import type { Field, PostTypeRecord } from "../src/lib/types";

const KEY_RE = /^[a-z][a-zA-Z0-9_]{0,63}$/;

describe("field types", () => {
  it("are Core's 19, in its order", () => {
    expect(CORE_FIELD_TYPES).toHaveLength(19);
    expect(FIELD_TYPES.map((t) => t.type)).toEqual([...CORE_FIELD_TYPES]);
  });

  // When Core's sources sit beside this repository, read the list from them, not from memory.
  const core = new URL("../../../../overt-cms-core/internal/schema/types.go", import.meta.url);
  it.runIf(existsSync(core))("match internal/schema/types.go", () => {
    const go = readFileSync(core, "utf8");
    const block = /var allFieldTypes = \[\]FieldType\{([\s\S]*?)\}/.exec(go)![1]!;
    const names = [...block.matchAll(/FieldType(\w+)/g)].map((m) => m[1]!);
    const values = Object.fromEntries([...go.matchAll(/FieldType(\w+)\s+FieldType = "(\w+)"/g)].map((m) => [m[1], m[2]]));
    expect(names.map((n) => values[n])).toEqual([...CORE_FIELD_TYPES]);
  });
});

describe("names", () => {
  it("snake_case keys and slugs from labels", () => {
    expect(snakeCase("Hero image")).toBe("hero_image");
    expect(snakeCase("  Call-to-action  URL ")).toBe("call_to_action_url");
    expect(snakeCase("Café crème")).toBe("cafe_creme");
    expect(snakeCase("404 page")).toBe("page");
    expect(snakeCase("authorName")).toBe("author_name");
    expect(snakeCase("x".repeat(100))).toHaveLength(64);
  });
  it("never gives a reserved, duplicate or invalid key", () => {
    expect(keyFor("Status", "string")).toBe("status_field");
    expect(keyFor("Slug", "string")).toBe("slug_field");
    expect(keyFor("Slug", "slug")).toBe("slug");
    expect(keyFor("Title", "string", ["title"])).toBe("title_2");
    expect(keyFor("Title", "string", ["title", "title_2"])).toBe("title_3");
    expect(keyFor("!!!", "string")).toBe("field");
    for (const label of ["Created at", "ID", "Version", "Locale", "__proto__"]) expect(keyFor(label, "string")).toMatch(KEY_RE);
  });
  it("never gives a reserved or taken model slug", () => {
    expect(slugFor("Blog posts")).toBe("blog_posts");
    expect(slugFor("Media")).toBe("media_items");
    expect(slugFor("Site")).toBe("site_items");
    expect(slugFor("Posts", ["posts"])).toBe("posts_2");
    expect(slugFor("Media", [], false)).toBe("media");
  });
});

describe("new fields", () => {
  const ctx = { postTypes: ["posts", "authors"], components: ["cta"] };
  it("are valid for every type", () => {
    for (const { type } of FIELD_TYPES) {
      const f = cleanField(newField(type, [], ctx));
      expect(f.type).toBe(type);
      expect(f.key).toMatch(KEY_RE);
      expect(f.required).toBe(false);
      expect(f).not.toHaveProperty("_uid");
      expect(f).not.toHaveProperty("fieldId");
      expect(localProblems([f])).toEqual({});
    }
  });
  it("carry what Core requires per type", () => {
    expect(cleanField(newField("select", [], ctx)).constraints).toEqual({ options: [{ value: "option_1", label: "Option 1" }] });
    expect(cleanField(newField("reference", [], ctx)).constraints).toEqual({ targets: ["posts"] });
    expect(cleanField(newField("object", [], ctx)).constraints).toEqual({ componentRef: "cta" });
    expect(cleanField(newField("object", [], {})).constraints).toEqual({ fields: [{ key: "title", label: "Title", type: "string", required: false }] });
    expect(cleanField(newField("list", [], ctx)).constraints).toEqual({ of: { type: "string" } });
    for (const t of ["string", "text", "boolean", "date", "image", "json"]) expect(cleanField(newField(t, [], ctx))).not.toHaveProperty("constraints");
  });
  it("get unique keys beside their siblings", () => {
    const a = newField("string", []);
    const b = newField("string", [a]);
    expect(a.key).toBe("text");
    expect(b.key).toBe("text_2");
  });
});

describe("constraints", () => {
  it("drop empties and what does not belong to the type", () => {
    const f: Field = { key: "price", label: "Price", type: "number", constraints: { min: 0, max: undefined, integer: false, maxLength: 20, options: [], targets: ["x"] } };
    expect(cleanField(f).constraints).toEqual({ min: 0 });
  });
  it("keep options with labels and instructions", () => {
    const f: Field = {
      key: "tone",
      label: "Tone",
      type: "select",
      constraints: {
        multiple: true,
        options: [
          { value: " calm ", label: "Calm", instruction: " Quiet copy " },
          { value: "", label: "Nothing" },
          { value: "loud", label: "" },
        ],
      },
    };
    expect(cleanField(f).constraints).toEqual({
      multiple: true,
      options: [
        { value: "calm", label: "Calm", instruction: "Quiet copy" },
        { value: "loud", label: "loud" },
      ],
    });
  });
  it("give an object either a component or fields, never both", () => {
    const f: Field = { key: "cta", label: "CTA", type: "object", constraints: { componentRef: "cta", fields: [{ key: "a", label: "A", type: "string" }] } };
    expect(cleanField(f).constraints).toEqual({ componentRef: "cta" });
  });
  it("keep constraints Core sent that Studio does not edit", () => {
    const f = { key: "title", label: "Title", type: "string", constraints: { maxLength: 80, lengthUnit: "graphemes", minWords: 2 } } as Field;
    expect(cleanField(f).constraints).toEqual({ maxLength: 80, lengthUnit: "graphemes", minWords: 2 });
  });
  it("shape list items: a type, a component, fields or variants", () => {
    const list = (of: NonNullable<Field["constraints"]>["of"]): Field => ({ key: "items", label: "Items", type: "list", constraints: { of, maxItems: 10, uniqueItems: false } });
    expect(cleanField(list({ type: "reference", constraints: { targets: ["posts"], maxLength: 4 } })).constraints).toEqual({ of: { type: "reference", constraints: { targets: ["posts"] } }, maxItems: 10 });
    expect(cleanField(list({ type: "object", componentRef: "card", fields: [] })).constraints).toEqual({ of: { componentRef: "card" }, maxItems: 10 });
    expect(cleanField(list({ fields: [{ key: "q", label: "Question", type: "string" }] })).constraints?.of).toEqual({ fields: [{ key: "q", label: "Question", type: "string", required: false }] });
  });
  it("shape variants (blocks)", () => {
    const f: Field = {
      key: "blocks",
      label: "Blocks",
      type: "list",
      constraints: {
        of: {
          type: "string",
          variants: [
            { type: "hero", label: "Hero", componentRef: "hero", fields: [{ key: "x", label: "X", type: "string" }] },
            { type: "quote", label: "", instruction: " A pull quote ", fields: [{ key: "text", label: "Text", type: "text" }] },
          ],
        },
      },
    };
    expect(cleanField(f).constraints).toEqual({
      of: {
        variants: [
          { type: "hero", label: "Hero", componentRef: "hero" },
          { type: "quote", label: "quote", instruction: "A pull quote", fields: [{ key: "text", label: "Text", type: "text", required: false }] },
        ],
      },
    });
    expect(localProblems([cleanField(f)])).toEqual({});
    const bad = structuredClone(f);
    bad.constraints!.of!.variants![1]!.fields = [];
    expect(localProblems([bad]).blocks).toMatch(/component or fields/);
  });
});

describe("defaults, hints and flags", () => {
  it("keep a default of the right shape only", () => {
    expect(cleanField({ key: "n", label: "N", type: "number", defaultValue: "3" }).defaultValue).toBe(3);
    expect(cleanField({ key: "n", label: "N", type: "number", defaultValue: "x" })).not.toHaveProperty("defaultValue");
    expect(cleanField({ key: "b", label: "B", type: "boolean", defaultValue: true }).defaultValue).toBe(true);
    expect(cleanField({ key: "s", label: "S", type: "select", defaultValue: "b", constraints: { options: [{ value: "a", label: "A" }] } })).not.toHaveProperty("defaultValue");
    expect(cleanField({ key: "s", label: "S", type: "select", defaultValue: "a", constraints: { options: [{ value: "a", label: "A" }] } }).defaultValue).toBe("a");
    expect(cleanField({ key: "t", label: "T", type: "string", defaultValue: "" })).not.toHaveProperty("defaultValue");
  });
  it("send UI hints, readOnly and sortable only when set", () => {
    const f = cleanField({ key: "a", label: "A", type: "string", readOnly: false, sortable: true, instruction: "  Short. ", ui: { group: " SEO ", order: 2, width: "half", placeholder: "" } });
    expect(f).toEqual({ key: "a", label: "A", type: "string", required: false, sortable: true, instruction: "Short.", ui: { group: "SEO", order: 2, width: "half" } });
    expect(cleanField({ key: "a", label: "A", type: "string", ui: { width: "full", order: 0 } })).not.toHaveProperty("ui");
  });
});

describe("renaming", () => {
  const stored: Field = { fieldId: "0190-title", key: "title", label: "Title", type: "string", required: true, writable: true, requiredOn: "publish" };
  it("keeps a stored field's key and id", () => {
    const d = relabel(draftOf(stored), "Headline", [stored]);
    expect(d.label).toBe("Headline");
    const out = cleanField(d);
    expect(out.key).toBe("title");
    expect(out.fieldId).toBe("0190-title");
    expect(out.writable).toBe(true);
    expect(out.requiredOn).toBe("publish");
  });
  it("lets a new field's key follow its label until the key is typed", () => {
    let d: DraftField = newField("string", []);
    d = relabel(d, "Hero heading", [d]);
    expect(d.key).toBe("hero_heading");
    d = { ...d, key: "heading", _keyTyped: true };
    d = relabel(d, "Main heading", [d]);
    expect(d.key).toBe("heading");
  });
  it("starts a retyped field's constraints over", () => {
    const d = retype({ ...draftOf(stored), constraints: { maxLength: 3 }, defaultValue: "x" }, "select");
    expect(d.constraints).toEqual({ options: [{ value: "option_1", label: "Option 1" }] });
    expect(d).not.toHaveProperty("defaultValue");
    expect(d.key).toBe("title");
  });
});

const POSTS: PostTypeRecord = {
  id: "pt1",
  siteId: "s1",
  slug: "posts",
  singularName: "Post",
  pluralName: "Posts",
  kind: "collection",
  instruction: "News.",
  capabilities: { draft: true, publish: true, schedule: true, delete: true, localize: false },
  urlTemplate: "/blog/{slug}",
  displayField: "title",
  slugSourceField: "title",
  fields: [
    { fieldId: "f1", key: "title", label: "Title", type: "string", required: true, requiredOn: "publish", writable: true, constraints: { maxLength: 120, lengthUnit: "graphemes" } },
    { fieldId: "f2", key: "body", label: "Body", type: "rich_html", required: false, requiredOn: "publish", writable: true, constraints: { strictness: "strict" } },
  ],
  schemaVersion: 3,
  schemaFingerprint: "abc",
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

describe("model payloads", () => {
  it("create a model", () => {
    const d = newModelDraft();
    d.singularName = "Project";
    d.pluralName = "Projects";
    d.slug = slugFor(d.pluralName);
    d.fields = [newField("string", [], {}, "Name")];
    d.displayField = "name";
    d.slugSourceField = "missing";
    expect(createPostTypePayload(d)).toEqual({
      slug: "projects",
      singularName: "Project",
      pluralName: "Projects",
      kind: "collection",
      instruction: "",
      capabilities: { draft: true, publish: true, schedule: true, delete: true, localize: false },
      urlTemplate: "",
      displayField: "name",
      slugSourceField: "",
      fields: [{ key: "name", label: "Name", type: "string", required: false }],
    });
  });
  it("give a singleton its plural name", () => {
    const d = newModelDraft("singleton");
    d.singularName = "Brand";
    d.slug = "brand";
    expect(createPostTypePayload(d).pluralName).toBe("Brand");
  });
  it("send nothing when nothing changed", () => {
    const body = updatePostTypePayload(POSTS, modelDraftOf(POSTS));
    expect(body).toEqual({ clearFields: [] });
    expect(changes(body)).toBe(false);
  });
  it("send only what changed, with emptied strings cleared", () => {
    const d = modelDraftOf(POSTS);
    d.singularName = "Article";
    d.urlTemplate = "";
    d.instruction = "Articles.";
    const body = updatePostTypePayload(POSTS, d);
    expect(body).toEqual({ clearFields: ["urlTemplate"], singularName: "Article", instruction: "Articles." });
  });
  it("send the whole field list on a field change, ids kept", () => {
    const d = modelDraftOf(POSTS);
    d.fields = move(d.fields, 1, 0);
    d.fields[1] = relabel(d.fields[1]!, "Headline", d.fields);
    const body = updatePostTypePayload(POSTS, d);
    expect(body.fields?.map((f) => [f.fieldId, f.key, f.label])).toEqual([
      ["f2", "body", "Body"],
      ["f1", "title", "Headline"],
    ]);
    expect(body.fields?.[1]?.constraints).toEqual({ maxLength: 120, lengthUnit: "graphemes" });
  });
});

describe("component payloads", () => {
  const CTA = { slug: "cta", label: "Call to action", instruction: "", fields: [{ fieldId: "c1", key: "label", label: "Label", type: "string", required: true }] };
  it("create a component", () => {
    const d = componentDraftOf({ ...CTA, slug: "" });
    d.slug = slugFor("Call to action", [], false);
    expect(createComponentPayload(d)).toEqual({ slug: "call_to_action", label: "Call to action", instruction: "", fields: [{ fieldId: "c1", key: "label", label: "Label", type: "string", required: true }] });
  });
  it("update a component", () => {
    const d = componentDraftOf(CTA);
    d.instruction = "A button.";
    d.fields.push(newField("url", d.fields, {}, "Link"));
    const body = updateComponentPayload(CTA, d);
    expect(body.instruction).toBe("A button.");
    expect(body.fields?.map((f) => f.key)).toEqual(["label", "link"]);
    expect(updateComponentPayload(CTA, componentDraftOf(CTA))).toEqual({ clearFields: [] });
  });
});

describe("Core's issues", () => {
  it("land on the right field", () => {
    expect(issueTarget("fields.title.key")).toEqual({ field: "title", rest: "key" });
    expect(issueTarget("fields.blocks.constraints.of.variants[0].type")).toEqual({ field: "blocks", rest: "constraints.of.variants[0].type" });
    expect(issueTarget("fields[2].type")).toEqual({ field: "#2", rest: "type" });
    expect(issueTarget("displayField")).toEqual({ field: null, rest: "displayField" });
    const g = groupIssues([
      { field: "fields.tone.constraints.options", message: "select field must define at least one option unless allowCustom is true" },
      { field: "slug", message: "post type slug \"media\" is reserved and cannot be used" },
      { message: "Validation failed" },
    ]);
    expect(Object.keys(g.fields)).toEqual(["tone"]);
    expect(g.model).toEqual({ slug: 'post type slug "media" is reserved and cannot be used', form: "Validation failed" });
  });
  it("are caught early for keys", () => {
    const probs = localProblems([
      { key: "id", label: "ID", type: "string" },
      { key: "Title", label: "Title", type: "string" },
      { key: "a", label: "A", type: "string" },
      { key: "a", label: "A again", type: "string" },
      { key: "ref", label: "Ref", type: "reference", constraints: { targets: [] } },
    ]);
    expect(Object.keys(probs)).toEqual(["id", "Title", "a", "ref"]);
  });
});
