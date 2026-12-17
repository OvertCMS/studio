import { describe, expect, it } from "vitest";
import { entryDiff, itemNames } from "../src/lib/diff";
import { buildSiteModel } from "../src/lib/model";
import { Store, type Entry } from "../src/lib/store";
import type { Schema } from "../src/lib/types";

const schema: Schema = {
  components: [{ slug: "block_text", label: "Text", fields: [{ key: "heading", label: "Heading", type: "string" }, { key: "body", label: "Body", type: "markdown" }] }],
  postTypes: [
    {
      slug: "pages",
      label: "Pages",
      singularName: "Page",
      pluralName: "Pages",
      kind: "collection",
      fields: [
        { key: "title", label: "Title", type: "string" },
        {
          key: "blocks",
          label: "Blocks",
          type: "list",
          constraints: {
            of: {
              variants: [
                { type: "hero", label: "Hero", fields: [{ key: "heading", label: "Heading", type: "string" }, { key: "link_label", label: "Button text", type: "string" }] },
                { type: "text", label: "Text", componentRef: "block_text" },
              ],
            },
          },
        },
        { key: "links", label: "Links", type: "list", constraints: { of: { type: "object", fields: [{ key: "label", label: "Label", type: "string" }, { key: "href", label: "Address", type: "url" }] } } },
      ],
    },
  ],
} as unknown as Schema;

function storeWith(): Store {
  const s = new Store();
  s.schema = schema;
  s.model = buildSiteModel(schema);
  return s;
}

const page = (published: Record<string, unknown>, data: Record<string, unknown>): Entry => ({
  id: "p1",
  postType: "pages",
  singleton: false,
  slug: "home",
  publishedSlug: "home",
  status: "published",
  version: 2,
  data,
  synced: data,
  syncedSlug: "home",
  published,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  rev: 0,
  removed: false,
});

const live = {
  title: "Home",
  blocks: [
    { type: "hero", heading: "hi, i'm theo", link_label: "Projects" },
    { type: "text", heading: "About", body: "I build small apps." },
    { type: "text", heading: "Now", body: "Writing." },
  ],
  links: [
    { label: "Blog", href: "/blog" },
    { label: "Blog", href: "/writing" },
  ],
};

describe("change labels in the site's words", () => {
  it("names a block by its type, then the field's label", () => {
    const s = storeWith();
    const draft = { ...live, blocks: [{ ...live.blocks[0], heading: "calm sites, shipped" }, live.blocks[1], live.blocks[2]] };
    const [c] = entryDiff(page(live, draft), s);
    expect(c).toMatchObject({ label: "Hero · Heading", before: "hi, i'm theo", after: "calm sites, shipped" });
  });

  it("names blocks that share a type by their own (live) title, and fields of a component by their labels", () => {
    const s = storeWith();
    const draft = { ...live, blocks: [live.blocks[0], { ...live.blocks[1], heading: "About me", body: "I build calm apps." }, live.blocks[2]] };
    expect(entryDiff(page(live, draft), s).map((c) => c.label)).toEqual(["About · Heading", "About · Body"]);
  });

  it("adds the 1-based position only when two items still share a name", () => {
    const s = storeWith();
    const draft = { ...live, links: [live.links[0], { label: "Blog", href: "/notes" }] };
    expect(entryDiff(page(live, draft), s).map((c) => c.label)).toEqual(["Blog 2 · Address"]);
    const blocks = [{ type: "text", body: "a" }, { type: "text", body: "b" }];
    expect(itemNames(s, "pages", undefined, "blocks", blocks, blocks)).toEqual(["Text 1", "Text 2"]);
  });

  it("uses a label for keys the schema does not name, and never the list's key", () => {
    const s = storeWith();
    const draft = { ...live, blocks: [{ ...live.blocks[0], link_label: "Work", extra_note: "x" }, live.blocks[1], live.blocks[2]] };
    const labels = entryDiff(page(live, draft), s).map((c) => c.label);
    expect(labels).toEqual(["Hero · Button text", "Hero · Extra note"]);
    expect(labels.join(" ")).not.toMatch(/Blocks|blocks|\d · /);
  });

  it("keeps top-level fields as they are, and an address change as Address", () => {
    const s = storeWith();
    const e = { ...page(live, { ...live, title: "Start" }), slug: "start" };
    expect(entryDiff(e, s).map((c) => c.label)).toEqual(["Address", "Title"]);
  });
});
