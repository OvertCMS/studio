import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Store, type Entry } from "../src/lib/store";

const entry = (id: string, title: string): Entry => ({
  id,
  postType: "posts",
  singleton: false,
  slug: id,
  status: "draft",
  version: 1,
  data: { title },
  synced: { title },
  syncedSlug: id,
  published: null,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  rev: 0,
  removed: false,
});

function storeWith(...entries: Entry[]) {
  const s = new Store();
  s.user = { id: "u1", email: "owner@example.com", role: "owner" };
  for (const e of entries) s.entries.set(e.id, e);
  return s;
}
const title = (s: Store, id: string) => s.get(id)!.data.title;

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("undo groups", () => {
  it("undoes every change of a group in one step, and redoes it", () => {
    const s = storeWith(entry("a", "A"), entry("b", "B"));
    s.group("AI: rewrite titles", () => {
      s.update("a", (d) => ({ ...d, title: "A1" }), "Edit A");
      s.update("b", (d) => ({ ...d, title: "B1" }), "Edit B");
      s.update("a", (d) => ({ ...d, title: "A2" }), "Edit A again");
    });
    expect(s.undoLabel).toBe("AI: rewrite titles");
    s.undo();
    expect([title(s, "a"), title(s, "b")]).toEqual(["A", "B"]);
    expect(s.canUndo).toBe(false);
    s.redo();
    expect([title(s, "a"), title(s, "b")]).toEqual(["A2", "B1"]);
  });

  it("folds nested groups into the outermost", () => {
    const s = storeWith(entry("a", "A"), entry("b", "B"));
    s.beginGroup("Outer");
    s.update("a", (d) => ({ ...d, title: "A1" }), "Edit A");
    s.group("Inner", () => s.update("b", (d) => ({ ...d, title: "B1" }), "Edit B"));
    expect(s.canUndo).toBe(false);
    s.endGroup();
    expect(s.undoLabel).toBe("Outer");
    s.undo();
    expect([title(s, "a"), title(s, "b")]).toEqual(["A", "B"]);
  });

  it("adds no step when nothing changed in the end", () => {
    const s = storeWith(entry("a", "A"));
    s.group("Back and forth", () => {
      s.update("a", (d) => ({ ...d, title: "A1" }), "Edit");
      s.update("a", (d) => ({ ...d, title: "A" }), "Edit back");
    });
    expect(s.canUndo).toBe(false);
    const t = storeWith(entry("a", "A"));
    t.group("Nothing", () => undefined);
    expect(t.canUndo).toBe(false);
  });

  it("ends an async group when it settles, even when it fails", async () => {
    const s = storeWith(entry("a", "A"));
    await expect(
      s.group("Failing turn", async () => {
        s.update("a", (d) => ({ ...d, title: "A1" }), "Edit");
        await Promise.resolve();
        throw new Error("model error");
      }),
    ).rejects.toThrow("model error");
    expect(s.inGroup).toBe(false);
    expect(s.undoLabel).toBe("Failing turn");
    s.undo();
    expect(title(s, "a")).toBe("A");
  });

  it("keeps merging typing outside groups", () => {
    const s = storeWith(entry("a", "A"));
    s.update("a", (d) => ({ ...d, title: "A1" }), "Type", "title:a");
    s.update("a", (d) => ({ ...d, title: "A12" }), "Type", "title:a");
    s.undo();
    expect(title(s, "a")).toBe("A");
    expect(s.canUndo).toBe(false);
  });
});

describe("switching sites", () => {
  /** A tiny Core: two sites with one post each. */
  function fakeCore(calls: string[]) {
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    const post = (site: string) => ({ id: `${site}-1`, postTypeSlug: "posts", status: "draft", slug: "hello", version: 1, draftData: { title: `Hello ${site}` }, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", createdBy: { kind: "user", id: "u1", name: "Owner" } });
    return vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      calls.push(`${method} ${url}`);
      const site = /\/sites\/([^/?]+)/.exec(url)?.[1] ?? "";
      if (url.startsWith("/delivery/")) return json({});
      if (url.endsWith("/schema")) return json({ components: [], postTypes: [{ slug: "posts", singularName: "Post", pluralName: "Posts", kind: "collection", fields: [{ key: "title", label: "Title", type: "string" }] }] });
      if (/\/sites\/[^/]+$/.test(url)) return json({ site: { slug: site, name: site.toUpperCase() } });
      if (url.includes("/media")) return json({ assets: [], hasMore: false });
      if (method === "PATCH") return json({ changed: true, entry: { ...post(site), version: 2, draftData: JSON.parse(String(init!.body)).data } });
      if (url.includes("/entries")) return json({ entries: [post(site)], hasMore: false });
      return new Response("{}", { status: 404 });
    });
  }

  it("saves the open site's changes to that site, then forgets them", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", fakeCore(calls));
    const s = new Store();
    s.user = { id: "u1", email: "owner@example.com", role: "owner" };
    await s.openSite("alpha");
    expect(s.site?.name).toBe("ALPHA");
    s.update("alpha-1", (d) => ({ ...d, title: "Changed in alpha" }), "Edit");
    expect(s.unsaved.length).toBe(1);

    expect(await s.openSite("beta")).toBe(true);
    const patch = calls.find((c) => c.startsWith("PATCH"));
    expect(patch).toMatch(/^PATCH \/admin-api\/v1\/sites\/alpha\/collections\/posts\/entries\/alpha-1/);
    expect(s.slug).toBe("beta");
    expect(s.site?.name).toBe("BETA");
    expect(s.get("alpha-1")).toBeUndefined();
    expect(title(s, "beta-1")).toBe("Hello beta");
    expect(s.canUndo).toBe(false);
    expect(s.unsaved.length).toBe(0);
    expect(calls.filter((c) => c.includes("/sites/") && calls.indexOf(c) > calls.indexOf(patch!)).every((c) => c.includes("/sites/beta"))).toBe(true);
  });
});
