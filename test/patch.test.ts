import { describe, expect, it } from "vitest";
import { applyPatch, deepEqual, diffPatch, getPath, looseEqual, merge3, move, setPath } from "../src/lib/patch";

describe("equality", () => {
  it("treats missing, null and undefined as the same", () => {
    expect(deepEqual({ a: 1, b: null }, { a: 1 })).toBe(true);
    expect(deepEqual({ a: [1, { b: 2 }] }, { a: [1, { b: 3 }] })).toBe(false);
  });
  it("ignores whitespace Core trims and empty strings", () => {
    expect(looseEqual({ title: "Hello " }, { title: "Hello" })).toBe(true);
    expect(looseEqual({ note: "" }, {})).toBe(true);
    expect(looseEqual({ list: ["a "] }, { list: ["a"] })).toBe(true);
    expect(looseEqual({ title: "Hello" }, { title: "Hallo" })).toBe(false);
  });
});

describe("diffPatch", () => {
  it("returns undefined when nothing changed", () => {
    expect(diffPatch({ a: 1, b: { c: "x" } }, { a: 1, b: { c: "x " } })).toBeUndefined();
  });
  it("sends removed and emptied keys as null so Core clears them", () => {
    expect(diffPatch({ a: 1, b: "text", c: 3 }, { a: 1, b: "" })).toEqual({ b: null, c: null });
  });
  it("recurses into objects and sends arrays whole", () => {
    const from = { seo: { title: "A", description: "B" }, blocks: [{ type: "hero" }, { type: "text" }] };
    const to = { seo: { title: "A", description: "C" }, blocks: [{ type: "text" }, { type: "hero" }] };
    expect(diffPatch(from, to)).toEqual({ seo: { description: "C" }, blocks: [{ type: "text" }, { type: "hero" }] });
  });
  it("round-trips: applying the patch gives the target", () => {
    const from = { title: "Old", seo: { title: "x", noindex: true }, blocks: [1, 2], gone: "y" };
    const to = { title: "New", seo: { title: "x" }, blocks: [2, 1], added: { deep: [1] } };
    expect(looseEqual(applyPatch(from, diffPatch(from, to)!), to)).toBe(true);
  });
});

describe("merge3 after a version conflict", () => {
  const base = { title: "Base", headline: "Old headline", location: "Rotterdam", seo: { title: "t", description: "d" } };
  it("keeps their change and ours when they touch different fields", () => {
    const theirs = { ...base, location: "Utrecht" };
    const ours = { ...base, headline: "New headline" };
    expect(merge3(base, ours, theirs)).toEqual({ ...base, location: "Utrecht", headline: "New headline" });
  });
  it("lets ours win on the same field, so no edit made here is lost", () => {
    expect(merge3(base, { ...base, title: "Ours" }, { ...base, title: "Theirs" }).title).toBe("Ours");
  });
  it("merges nested objects field by field", () => {
    const theirs = { ...base, seo: { title: "their title", description: "d" } };
    const ours = { ...base, seo: { title: "t", description: "our description" } };
    expect(merge3(base, ours, theirs).seo).toEqual({ title: "their title", description: "our description" });
  });
  it("keeps their deletions of fields we did not touch, and applies ours", () => {
    const { location: _gone, ...theirs } = base;
    const { headline: _removed, ...ours } = base;
    const merged = merge3(base, ours, theirs);
    expect(merged.location).toBeUndefined();
    expect(merged.headline).toBeUndefined();
    expect(merged.title).toBe("Base");
  });
  it("returns theirs untouched when we changed nothing", () => {
    const theirs = { ...base, title: "Theirs" };
    expect(merge3(base, { ...base }, theirs)).toEqual(theirs);
  });
});

describe("paths and moves", () => {
  const data = { blocks: [{ type: "hero", heading: "hi" }, { type: "text" }] };
  it("reads and writes block paths without touching the original", () => {
    expect(getPath(data, ["blocks", 0, "heading"])).toBe("hi");
    const next = setPath(data, ["blocks", 1, "heading"], "About");
    expect(getPath(next, ["blocks", 1, "heading"])).toBe("About");
    expect(getPath(data, ["blocks", 1, "heading"])).toBeUndefined();
    expect(next.blocks[0]).toBe(data.blocks[0]);
  });
  it("removes a key when set to undefined", () => {
    expect(setPath({ a: 1, b: 2 }, ["b"], undefined)).toEqual({ a: 1 });
  });
  it("moves one item", () => {
    expect(move(["a", "b", "c", "d"], 1, 3)).toEqual(["a", "c", "d", "b"]);
    expect(move(["a", "b", "c"], 2, 0)).toEqual(["c", "a", "b"]);
    expect(move(["a"], 5, 0)).toEqual(["a"]);
  });
});
