import { describe, expect, it } from "vitest";
import { orderUpdates } from "../src/lib/order";
import { references, withoutReference } from "../src/lib/refs";

const PAGE = "page-uses";

describe("withoutReference", () => {
  it("drops ids from reference lists and clears single references", () => {
    const block = { type: "projects", categories: ["cat-a", PAGE, "cat-b"], link_page: PAGE };
    expect(withoutReference(block, PAGE)).toEqual({ type: "projects", categories: ["cat-a", "cat-b"] });
  });
  it("drops dock buttons and links that only pointed at the entry", () => {
    const settings = {
      home_page: "home",
      dock: [
        { type: "page", page: "home", icon: "home" },
        { type: "page", page: PAGE, icon: "file" },
        { type: "divider" },
        { type: "link", label: "Book a call", url: "https://cal.example.org" },
      ],
    };
    const out = withoutReference(settings, PAGE)!;
    expect(out.dock).toEqual([settings.dock[0], settings.dock[2], settings.dock[3]]);
    const links = { links: [{ label: "Uses", entry: PAGE }, { label: "Blog", entry: PAGE, url: "/blog" }] };
    expect(withoutReference(links, PAGE)).toEqual({ links: [{ label: "Blog", url: "/blog" }] });
  });
  it("returns undefined when nothing pointed at the entry", () => {
    expect(withoutReference({ blocks: [{ type: "text", heading: "x" }] }, PAGE)).toBeUndefined();
  });
  it("finds references anywhere", () => {
    expect(references({ blocks: [{ items: ["a", PAGE] }] }, PAGE)).toBe(true);
    expect(references({ blocks: [{ items: ["a"] }] }, PAGE)).toBe(false);
  });
});

describe("collection order", () => {
  const items = ["a", "b", "c", "d"].map((id, i) => ({ id, data: { title: id, order: (i + 1) * 10 } }));
  it("rewrites order as 10, 20, 30… in the new order, writing only what changed", () => {
    const updates = orderUpdates(items, 3, 1);
    expect(updates.map((u) => [u.id, u.data.order])).toEqual([
      ["d", 20],
      ["b", 30],
      ["c", 40],
    ]);
    expect(updates[0]!.data.title).toBe("d");
  });
  it("numbers items that had no order", () => {
    const loose = [{ id: "x", data: {} }, { id: "y", data: { order: 5 } }];
    expect(orderUpdates(loose, 1, 0).map((u) => [u.id, u.data.order])).toEqual([
      ["y", 10],
      ["x", 20],
    ]);
  });
  it("does nothing for a drop in place", () => {
    expect(orderUpdates(items, 2, 2)).toEqual([]);
  });
});
