import { describe, expect, it } from "vitest";
import { nextBase, planSync, resolve, summarize, type FileInfo, type Manifest } from "../src/lib/sync/plan";

const f = (path: string, sha: string, extra: Partial<FileInfo> = {}): FileInfo => ({ path, sha256: sha, bytes: 10, binary: false, ...extra });
const m = (...files: FileInfo[]): Manifest => Object.fromEntries(files.map((x) => [x.path, x]));

describe("planSync", () => {
  it("is in sync when both sides match the base", () => {
    const here = m(f("src/pages/index.astro", "a"));
    const plan = planSync(here, here, { "src/pages/index.astro": "a" });
    expect(plan.push).toEqual([]);
    expect(plan.pull).toEqual([]);
    expect(plan.unchanged).toBe(1);
    expect(summarize(plan).state).toBe("in-sync");
  });

  it("sends what changed only here and brings what changed only on Cloud", () => {
    const base = { "src/a.astro": "1", "src/b.astro": "1", "src/gone.astro": "1" };
    const here = m(f("src/a.astro", "2"), f("src/b.astro", "1"), f("src/new.astro", "n"));
    const cloud = m(f("src/a.astro", "1"), f("src/b.astro", "3"), f("src/gone.astro", "1"));
    const plan = planSync(here, cloud, base);
    expect(plan.push.map((i) => [i.path, i.change])).toEqual([
      ["src/a.astro", "changed"],
      ["src/gone.astro", "removed"],
      ["src/new.astro", "added"],
    ]);
    expect(plan.pull.map((i) => [i.path, i.change])).toEqual([["src/b.astro", "changed"]]);
    expect(summarize(plan).state).toBe("diverged");
  });

  it("asks when both sides changed a file differently, and not when they made the same change", () => {
    const base = { "src/a.astro": "1", "src/b.astro": "1" };
    const here = m(f("src/a.astro", "2"), f("src/b.astro", "same"));
    const cloud = m(f("src/a.astro", "3"), f("src/b.astro", "same"));
    const plan = planSync(here, cloud, base);
    expect(plan.conflicts).toEqual([{ path: "src/a.astro", here: "changed", cloud: "changed" }]);
    expect(plan.unchanged).toBe(1);
  });

  it("treats removed on one side and changed on the other as a conflict", () => {
    const plan = planSync(m(), m(f("src/a.astro", "2")), { "src/a.astro": "1" });
    expect(plan.conflicts).toEqual([{ path: "src/a.astro", here: "removed", cloud: "changed" }]);
  });

  it("on a first sync going live from here, this computer wins and Cloud's extra files go", () => {
    const here = m(f("src/pages/index.astro", "mine"), f("src/styles/site.css", "css"));
    const cloud = m(f("src/pages/index.astro", "starter"), f("src/pages/about.astro", "starter"));
    const plan = planSync(here, cloud, null, { prefer: "here" });
    expect(plan.firstSync).toBe(true);
    expect(plan.conflicts).toEqual([]);
    expect(plan.push.map((i) => [i.path, i.change]).sort()).toEqual([
      ["src/pages/about.astro", "removed"],
      ["src/pages/index.astro", "changed"],
      ["src/styles/site.css", "added"],
    ]);
  });

  it("on a first sync with no preference, files on one side only move and differing ones are asked", () => {
    const plan = planSync(m(f("src/a.astro", "1"), f("src/c.astro", "x")), m(f("src/b.astro", "1"), f("src/c.astro", "y")), {});
    expect(plan.push.map((i) => i.path)).toEqual(["src/a.astro"]);
    expect(plan.pull.map((i) => i.path)).toEqual(["src/b.astro"]);
    expect(plan.conflicts.map((c) => c.path)).toEqual(["src/c.astro"]);
  });

  it("never syncs configuration, and says so without calling it a conflict", () => {
    const plan = planSync(
      m(f("package.json", "a"), f("astro.config.mjs", "a"), f("public/_headers", "a")),
      m(f("package.json", "b"), f("astro.config.mjs", "b")),
      { "package.json": "z", "astro.config.mjs": "z" },
    );
    expect(plan.conflicts).toEqual([]);
    expect(plan.blocked.map((b) => [b.path, b.config])).toEqual([
      ["public/_headers", true],
      ["astro.config.mjs", true],
      ["package.json", true],
    ]);
  });

  it("holds binary files until Cloud takes them, and large text files always", () => {
    const here = m(f("public/logo.png", "p", { binary: true }), f("src/big.json", "b", { bytes: 300 * 1024 }), f("src/a.exe", "e"));
    const plan = planSync(here, m(), {}, { prefer: "here" });
    expect(plan.push).toEqual([]);
    expect(plan.blocked.map((b) => b.path).sort()).toEqual(["public/logo.png", "src/a.exe", "src/big.json"]);
    const withUpload = planSync(here, m(), {}, { prefer: "here", binaryUpload: true });
    expect(withUpload.push.map((i) => i.path)).toEqual(["public/logo.png"]);
  });

  it("warns when the site would pass Cloud's file count", () => {
    const here = m(...Array.from({ length: 301 }, (_, i) => f(`src/p${i}.md`, String(i))));
    expect(planSync(here, m(), {}, { prefer: "here" }).warnings[0]).toMatch(/300 files/);
  });
});

describe("resolve and nextBase", () => {
  it("turns choices into sends and fetches, and keeps the rest asked", () => {
    const here = m(f("src/a.astro", "h"), f("src/b.astro", "h"), f("src/c.astro", "h"));
    const cloud = m(f("src/a.astro", "c"), f("src/b.astro", "c"), f("src/c.astro", "c"));
    const plan = planSync(here, cloud, { "src/a.astro": "0", "src/b.astro": "0", "src/c.astro": "0" });
    const next = resolve(plan, { "src/a.astro": "here", "src/b.astro": "cloud" }, here, cloud);
    expect(next.push.map((i) => i.path)).toEqual(["src/a.astro"]);
    expect(next.pull.map((i) => i.path)).toEqual(["src/b.astro"]);
    expect(next.conflicts.map((c) => c.path)).toEqual(["src/c.astro"]);
  });

  it("records what both sides agree on, keeps the old base for what failed, and drops what both removed", () => {
    const here = m(f("src/a.astro", "new"), f("src/b.astro", "1"), f("src/fail.astro", "x"));
    const cloud = m(f("src/a.astro", "1"), f("src/b.astro", "cloud"), f("src/fail.astro", "1"), f("src/same.astro", "s"));
    const prev = { "src/a.astro": "1", "src/b.astro": "1", "src/fail.astro": "1", "src/gone.astro": "g" };
    const base = nextBase(prev, { ...here, "src/same.astro": f("src/same.astro", "s") }, cloud, ["src/a.astro"], ["src/b.astro"]);
    // Gone from both sides: nothing left to agree on.
    expect(base).toEqual({ "src/a.astro": "new", "src/b.astro": "cloud", "src/fail.astro": "1", "src/same.astro": "s" });
  });
});

describe("case-colliding paths", () => {
  it("flags intra-side case collisions in blocked and warnings without syncing them", () => {
    const cloud = m(f("src/Header.astro", "1"), f("src/header.astro", "2"));
    const plan = planSync(m(f("src/Header.astro", "1")), cloud, { "src/Header.astro": "1" });
    expect(plan.push).toEqual([]);
    expect(plan.pull).toEqual([]);
    expect(plan.conflicts).toEqual([]);
    expect(plan.blocked.map((b) => b.path).sort()).toEqual(["src/Header.astro", "src/header.astro"]);
    expect(plan.warnings.some((w) => /letter case/i.test(w))).toBe(true);

    const hereDup = planSync(m(f("src/A.astro", "1"), f("src/a.astro", "2")), m(), null);
    expect(hereDup.push).toEqual([]);
    expect(hereDup.blocked.map((b) => b.path).sort()).toEqual(["src/A.astro", "src/a.astro"]);
  });

  it("plans single-side case renames as delete+create pairs", () => {
    const cloudRenamed = planSync(
      m(f("src/Header.astro", "1")),
      m(f("src/header.astro", "2")),
      { "src/Header.astro": "1" },
    );
    expect(cloudRenamed.conflicts).toEqual([]);
    expect(cloudRenamed.pull.map((i) => [i.path, i.change])).toEqual([
      ["src/header.astro", "added"],
      ["src/Header.astro", "removed"],
    ]);

    const localRenamed = planSync(
      m(f("src/Header.astro", "2")),
      m(f("src/header.astro", "1")),
      { "src/header.astro": "1" },
    );
    expect(localRenamed.conflicts).toEqual([]);
    expect(localRenamed.push.map((i) => [i.path, i.change])).toEqual([
      ["src/Header.astro", "added"],
      ["src/header.astro", "removed"],
    ]);
  });

  it("pairs opposite-casing conflicts in resolve() for pull respell and local push, rejecting contradictory choices", () => {
    const here = m(f("src/Header.astro", "h"));
    const cloud = m(f("src/header.astro", "c"));
    const plan = planSync(here, cloud, { "src/Header.astro": "0" });
    expect(plan.conflicts).toEqual([
      { path: "src/Header.astro", here: "changed", cloud: "removed" },
      { path: "src/header.astro", here: "removed", cloud: "added" },
    ]);

    const pulled = resolve(plan, { "src/Header.astro": "cloud", "src/header.astro": "cloud" }, here, cloud);
    expect(pulled.conflicts).toEqual([]);
    expect(pulled.pull.map((i) => [i.path, i.change])).toEqual([
      ["src/header.astro", "added"],
      ["src/Header.astro", "removed"],
    ]);

    const pushed = resolve(plan, { "src/Header.astro": "here" }, here, cloud);
    expect(pushed.conflicts).toEqual([]);
    expect(pushed.push.map((i) => [i.path, i.change])).toEqual([
      ["src/Header.astro", "changed"],
      ["src/header.astro", "removed"],
    ]);

    const contradictory = resolve(plan, { "src/Header.astro": "here", "src/header.astro": "cloud" }, here, cloud);
    expect(contradictory.conflicts).toHaveLength(2);
    expect(contradictory.push).toEqual([]);
    expect(contradictory.pull).toEqual([]);
  });

  it("normalizes stale opposite-casing keys out of nextBase", () => {
    const base = nextBase(
      { "src/Header.astro": "old", "src/header.astro": "stale" },
      m(f("src/Header.astro", "old")),
      m(f("src/header.astro", "new")),
      [],
      ["src/header.astro", "src/Header.astro"],
    );
    expect(base).toEqual({ "src/header.astro": "new" });
  });
});
