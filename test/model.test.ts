/**
 * The site model is inferred from Core's schema alone (plus an optional canvas manifest). These
 * tests run it over every client template's schema in this repository, and check what it finds
 * for three very different ones: Dock (pages of blocks, a dock), Ledger (pages, rows) and devlog
 * (posts and series, no pages at all).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildSiteModel, fillPath, groupOf, matchPath, orderedFields, publishOrder, textKind } from "../src/lib/model";
import type { Field, Schema } from "../src/lib/types";

const CLIENTS = join(__dirname, "../../../clients");
const schemaOf = (name: string): Schema | null => {
  const file = join(CLIENTS, name, "schema/schema.json");
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Schema) : null;
};
const all = existsSync(CLIENTS) ? readdirSync(CLIENTS).filter((n) => existsSync(join(CLIENTS, n, "schema/schema.json"))) : [];

describe("every client schema", () => {
  it.each(all.length ? all : ["(none)"])("%s builds a model", (name) => {
    const schema = schemaOf(name);
    if (!schema) return;
    const m = buildSiteModel(schema);
    expect(m.publishOrder.length).toBe(schema.postTypes.length);
    // Singletons publish last.
    const firstSingleton = m.publishOrder.findIndex((p) => schema.postTypes.find((x) => x.slug === p)?.kind === "singleton");
    if (firstSingleton >= 0) expect(m.publishOrder.slice(firstSingleton).every((p) => schema.postTypes.find((x) => x.slug === p)?.kind === "singleton")).toBe(true);
    for (const c of m.collections) expect(m.collection(c).postType).toBe(c);
    for (const sec of m.settings) expect(schema.postTypes.find((p) => p.slug === sec.singleton)?.kind).toBe("singleton");
    expect(m.reserved.has("studio-canvas")).toBe(true);
  });
});

describe("Dock", () => {
  const schema = schemaOf("dock");
  it.skipIf(!schema)("finds pages, home, navigation, order and long-form", () => {
    const m = buildSiteModel(schema!);
    expect(m.pages).toMatchObject({ postType: "pages", blocksField: "blocks", slugField: "slug", hiddenField: "hidden" });
    expect(m.home).toEqual({ singleton: "settings", field: "home_page" });
    expect(m.navigation).toMatchObject({ singleton: "settings", field: "dock" });
    expect(m.collections).not.toContain("pages");
    expect(m.collection("photos").orderField).toBe("order");
    expect(m.collection("posts").longForm).toMatchObject({ body: "body_markdown", kind: "markdown" });
    // Categories and social links publish before what points at them.
    expect(m.publishOrder.indexOf("categories")).toBeLessThan(m.publishOrder.indexOf("experiences"));
    expect(m.publishOrder.indexOf("social_links")).toBeLessThan(m.publishOrder.indexOf("settings"));
    expect(m.settings.find((s) => s.widget === "navigation")?.fields).toEqual(["home_page", "dock"]);
  });
});

describe("Ledger", () => {
  const schema = schemaOf("ledger");
  it.skipIf(!schema)("finds pages and a navigation list", () => {
    const m = buildSiteModel(schema!);
    expect(m.pages?.postType).toBe("pages");
    expect(m.navigation?.field).toBe("navigation");
    expect(m.collections).toEqual(expect.arrayContaining(["rows", "posts", "categories"]));
  });
});

describe("devlog", () => {
  const schema = schemaOf("devlog");
  it.skipIf(!schema)("has no pages: Content and Settings only", () => {
    const m = buildSiteModel(schema!);
    expect(m.pages).toBeNull();
    expect(m.home).toBeNull();
    expect(m.collections).toEqual(expect.arrayContaining(["posts", "series"]));
    expect(m.collection("posts").longForm?.body).toBeDefined();
    expect(m.settings.length).toBeGreaterThan(0);
  });
});

describe("the canvas manifest", () => {
  const schema: Schema = {
    components: [],
    postTypes: [
      { slug: "site", kind: "singleton", singularName: "Site", pluralName: "Site", fields: [{ key: "title", label: "Title", type: "string" }] },
      { slug: "notes", kind: "collection", singularName: "Note", pluralName: "Notes", urlTemplate: "/notes/{{slug}}", fields: [{ key: "title", label: "Title", type: "string", required: true }] },
    ],
  } as unknown as Schema;
  it("routes items by urlTemplate when the manifest is silent", () => {
    expect(buildSiteModel(schema).itemRoutes).toEqual([{ postType: "notes", path: "/notes/{slug}", label: "Note" }]);
  });
  it("lets field hints match with * and **", () => {
    const m = buildSiteModel(schema, { fields: { "notes.title": { label: "Headline" }, "site.**": { group: "advanced" }, "*.title": { order: 1 } } });
    expect(m.field("notes", ["title"]).label).toBe("Headline");
    expect(m.field("site", ["title"]).group).toBe("advanced");
    expect(m.field("site", ["a", 0, "b"]).group).toBe("advanced");
  });
  it("adds reserved slugs", () => {
    expect([...buildSiteModel(schema, { routes: { reserved: ["blog"] } }).reserved]).toEqual(["studio-canvas", "blog"]);
  });
});

describe("helpers", () => {
  it("fills and matches URL patterns", () => {
    expect(fillPath("/blog/{slug}", "hello world", {})).toBe("/blog/hello%20world");
    expect(matchPath("/blog/{slug}", "/blog/a-post/")).toEqual({ slug: "a-post" });
    expect(matchPath("/blog/{slug}", "/notes/a")).toBeNull();
  });
  it("orders fields by hint, ui.order, then schema order", () => {
    const f = (key: string, order?: number): Field => ({ key, label: key, type: "string", ui: order === undefined ? undefined : { order } }) as Field;
    expect(orderedFields([f("a"), f("b", 1), f("c")], (x) => (x.key === "c" ? { order: 0 } : {})).map((x) => x.key)).toEqual(["c", "b", "a"]);
  });
  it("groups fields", () => {
    expect(groupOf({ key: "anchor", label: "", type: "string" } as Field, {})).toBe("advanced");
    expect(groupOf({ key: "x", label: "", type: "string", ui: { group: "display" } } as Field, {})).toBe("display");
    expect(groupOf({ key: "x", label: "", type: "string" } as Field, { group: "advanced" })).toBe("advanced");
  });
  it("knows Markdown from rich text", () => {
    expect(textKind({ key: "body_markdown", label: "", type: "text" } as Field)).toBe("markdown");
    expect(textKind({ key: "body", label: "", type: "rich_html" } as Field)).toBe("rich");
    expect(textKind({ key: "summary", label: "", type: "text" } as Field)).toBe("plain");
  });
  it("publishes referenced types first, even through components", () => {
    const schema = {
      components: [{ slug: "card", fields: [{ key: "author", type: "reference", constraints: { targets: ["people"] } }] }],
      postTypes: [
        { slug: "posts", kind: "collection", fields: [{ key: "card", type: "object", constraints: { componentRef: "card" } }] },
        { slug: "people", kind: "collection", fields: [] },
      ],
    } as unknown as Schema;
    expect(publishOrder(schema)).toEqual(["people", "posts"]);
  });
});
