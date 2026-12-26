/**
 * The site model is inferred from Core's schema alone (plus an optional canvas manifest). These
 * tests exercise self-contained fixtures for three distinct site architectures: Dock (pages of
 * blocks and a dock), Ledger (pages and tabular rows), and a headless blog (posts and series,
 * no pages at all).
 */
import { describe, expect, it } from "vitest";
import { buildSiteModel, fillPath, groupOf, matchPath, orderedFields, publishOrder, textKind } from "../src/lib/model";
import type { Field, Schema } from "../src/lib/types";

const dockSchema: Schema = {
  components: [],
  postTypes: [
    {
      slug: "pages",
      singularName: "Page",
      pluralName: "Pages",
      kind: "collection",
      fields: [
        { key: "title", label: "Title", type: "string", required: true },
        { key: "slug", label: "Slug", type: "slug", required: true },
        { key: "hidden", label: "Hidden", type: "boolean" },
        {
          key: "blocks",
          label: "Blocks",
          type: "list",
          constraints: {
            of: {
              variants: [{ type: "hero", label: "Hero", fields: [{ key: "heading", label: "Heading", type: "string" }] }],
            },
          },
        },
      ],
    },
    {
      slug: "categories",
      singularName: "Category",
      pluralName: "Categories",
      kind: "collection",
      fields: [{ key: "name", label: "Name", type: "string", required: true }],
    },
    {
      slug: "experiences",
      singularName: "Experience",
      pluralName: "Experiences",
      kind: "collection",
      fields: [
        { key: "role", label: "Role", type: "string", required: true },
        { key: "category", label: "Category", type: "reference", constraints: { targets: ["categories"] } },
      ],
    },
    {
      slug: "photos",
      singularName: "Photo",
      pluralName: "Photos",
      kind: "collection",
      fields: [
        { key: "caption", label: "Caption", type: "string", required: true },
        { key: "order", label: "Order", type: "number" },
      ],
    },
    {
      slug: "posts",
      singularName: "Post",
      pluralName: "Posts",
      kind: "collection",
      fields: [
        { key: "title", label: "Title", type: "string", required: true },
        { key: "body_markdown", label: "Body", type: "text", required: true },
      ],
    },
    {
      slug: "social_links",
      singularName: "Social link",
      pluralName: "Social links",
      kind: "collection",
      fields: [
        { key: "label", label: "Label", type: "string", required: true },
        { key: "url", label: "URL", type: "url" },
      ],
    },
    {
      slug: "settings",
      singularName: "Settings",
      pluralName: "Settings",
      kind: "singleton",
      fields: [
        { key: "site_title", label: "Site title", type: "string" },
        { key: "home_page", label: "Home page", type: "reference", constraints: { targets: ["pages"] } },
        {
          key: "dock",
          label: "Dock",
          type: "list",
          constraints: {
            of: {
              variants: [{ type: "dock_link", label: "Link", fields: [{ key: "label", label: "Label", type: "string" }] }],
            },
          },
        },
        { key: "social", label: "Social links", type: "reference", constraints: { targets: ["social_links"] } },
      ],
    },
  ],
};

const ledgerSchema: Schema = {
  components: [],
  postTypes: [
    {
      slug: "pages",
      singularName: "Page",
      pluralName: "Pages",
      kind: "collection",
      fields: [
        { key: "title", label: "Title", type: "string", required: true },
        { key: "slug", label: "Slug", type: "slug", required: true },
        {
          key: "blocks",
          label: "Blocks",
          type: "list",
          constraints: {
            of: {
              variants: [{ type: "section", label: "Section", fields: [{ key: "heading", label: "Heading", type: "string" }] }],
            },
          },
        },
      ],
    },
    {
      slug: "categories",
      singularName: "Category",
      pluralName: "Categories",
      kind: "collection",
      fields: [{ key: "name", label: "Name", type: "string", required: true }],
    },
    {
      slug: "rows",
      singularName: "Row",
      pluralName: "Rows",
      kind: "collection",
      fields: [
        { key: "label", label: "Label", type: "string", required: true },
        { key: "amount", label: "Amount", type: "number" },
        { key: "category", label: "Category", type: "reference", constraints: { targets: ["categories"] } },
      ],
    },
    {
      slug: "posts",
      singularName: "Post",
      pluralName: "Posts",
      kind: "collection",
      fields: [
        { key: "title", label: "Title", type: "string", required: true },
        { key: "body_markdown", label: "Body", type: "text", required: true },
      ],
    },
    {
      slug: "settings",
      singularName: "Settings",
      pluralName: "Settings",
      kind: "singleton",
      fields: [
        { key: "title", label: "Title", type: "string" },
        {
          key: "navigation",
          label: "Navigation",
          type: "list",
          constraints: {
            of: {
              variants: [{ type: "nav_item", label: "Item", fields: [{ key: "label", label: "Label", type: "string" }] }],
            },
          },
        },
      ],
    },
  ],
};

const headlessBlogSchema: Schema = {
  components: [],
  postTypes: [
    {
      slug: "series",
      singularName: "Series",
      pluralName: "Series",
      kind: "collection",
      fields: [{ key: "title", label: "Title", type: "string", required: true }],
    },
    {
      slug: "posts",
      singularName: "Post",
      pluralName: "Posts",
      kind: "collection",
      fields: [
        { key: "title", label: "Title", type: "string", required: true },
        { key: "series", label: "Series", type: "reference", constraints: { targets: ["series"] } },
        { key: "body_markdown", label: "Body", type: "text", required: true },
      ],
    },
    {
      slug: "site",
      singularName: "Site",
      pluralName: "Site",
      kind: "singleton",
      fields: [
        { key: "title", label: "Title", type: "string" },
        { key: "tagline", label: "Tagline", type: "text" },
      ],
    },
  ],
};

describe("site architecture invariants", () => {
  it.each([
    ["dock", dockSchema],
    ["ledger", ledgerSchema],
    ["headless blog", headlessBlogSchema],
  ])("%s builds a consistent model", (_name, schema) => {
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
  it("finds pages, home, navigation, order and long-form", () => {
    const m = buildSiteModel(dockSchema);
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
  it("finds pages and a navigation list", () => {
    const m = buildSiteModel(ledgerSchema);
    expect(m.pages?.postType).toBe("pages");
    expect(m.navigation?.field).toBe("navigation");
    expect(m.collections).toEqual(expect.arrayContaining(["rows", "posts", "categories"]));
  });
});

describe("headless blog", () => {
  it("has no pages: Content and Settings only", () => {
    const m = buildSiteModel(headlessBlogSchema);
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
