/** The sidebar's chats: kept per site in this browser, grouped by day, renamed and deleted. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deleteThread, groupOf, groupThreads, listThreads, loadThread, newThread, pinThread, renameThread, saveThread, subscribeThreads, THREADS_PREFIX } from "../src/ai/threads";
import { chooseSite } from "../src/shell/site";

class MemoryStorage implements Storage {
  private m = new Map<string, string>();
  get length() {
    return this.m.size;
  }
  clear() {
    this.m.clear();
  }
  getItem(k: string) {
    return this.m.has(k) ? this.m.get(k)! : null;
  }
  key(i: number) {
    return [...this.m.keys()][i] ?? null;
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
  setItem(k: string, v: string) {
    this.m.set(k, String(v));
  }
}

let local: MemoryStorage;
beforeEach(() => {
  local = new MemoryStorage();
  vi.stubGlobal("localStorage", local);
});
afterEach(() => vi.unstubAllGlobals());

describe("chat groups", () => {
  // Noon on a Wednesday, local time.
  const now = new Date(2026, 11, 16, 12, 0).getTime();
  const at = (days: number, hour = 9) => new Date(2026, 11, 16 - days, hour, 0).getTime();

  it("go by the calendar day of the last change", () => {
    expect(groupOf(at(0, 0), now)).toBe("Today");
    expect(groupOf(at(1, 23), now)).toBe("Yesterday");
    expect(groupOf(at(2), now)).toBe("Previous 7 days");
    expect(groupOf(at(7), now)).toBe("Previous 7 days");
    expect(groupOf(at(8), now)).toBe("Older");
    // A clock a little ahead of the browser's: still today.
    expect(groupOf(now + 60_000, now)).toBe("Today");
  });

  it("come in order, newest first within each, empty ones left out", () => {
    const list = [
      { id: "a", updatedAt: at(9) },
      { id: "b", updatedAt: at(0, 8) },
      { id: "c", updatedAt: at(0, 11) },
      { id: "d", updatedAt: at(3) },
    ];
    expect(groupThreads(list, now).map((g) => [g.group, g.threads.map((t) => t.id)])).toEqual([
      ["Today", ["c", "b"]],
      ["Previous 7 days", ["d"]],
      ["Older", ["a"]],
    ]);
  });

  it("put pinned chats first, whatever their day", () => {
    const list = [
      { id: "a", updatedAt: at(9), pinned: true },
      { id: "b", updatedAt: at(0, 8) },
    ];
    expect(groupThreads(list, now).map((g) => [g.group, g.threads.map((t) => t.id)])).toEqual([
      ["Pinned", ["a"]],
      ["Today", ["b"]],
    ]);
  });
});

describe("a pin and a hand-given name", () => {
  it("survive the chat saving its own copy", () => {
    const t = { ...newThread("dock"), title: "Hero copy", updatedAt: 1 };
    saveThread(t);
    pinThread(t.id, true);
    renameThread(t.id, "Launch hero");
    saveThread({ ...t, updatedAt: 2 });
    expect(listThreads("dock")).toEqual([{ id: t.id, site: "dock", title: "Launch hero", updatedAt: 2, pinned: true }]);
    pinThread(t.id, false);
    expect(listThreads("dock")[0]!.pinned).toBeUndefined();
  });
});

describe("chats in storage", () => {
  it("are listed per site, newest first, and tell the sidebar when they change", () => {
    const seen: number[] = [];
    const off = subscribeThreads(() => seen.push(1));
    const a = { ...newThread("dock"), title: "Hero copy", updatedAt: 1 };
    const b = { ...newThread("dock"), title: "Pricing page", updatedAt: 2 };
    const c = { ...newThread("ledger"), title: "Elsewhere", updatedAt: 3 };
    for (const t of [a, b, c]) saveThread(t);
    off();
    expect(seen.length).toBe(3);
    expect(listThreads("dock").map((t) => t.title)).toEqual(["Pricing page", "Hero copy"]);
    expect(listThreads().map((t) => t.title)).toEqual(["Elsewhere", "Pricing page", "Hero copy"]);
    expect(local.getItem(`${THREADS_PREFIX}ledger`)).toContain("Elsewhere");
  });

  it("are renamed in place, on one line, never to nothing", () => {
    const t = { ...newThread("dock"), title: "New chat", updatedAt: 5 };
    const u = { ...newThread("dock"), title: "Other", updatedAt: 9 };
    saveThread(t);
    saveThread(u);
    renameThread(t.id, "  Launch\n  checklist  ");
    expect(loadThread(t.id)?.title).toBe("Launch checklist");
    // Renaming does not make it the newest.
    expect(listThreads("dock").map((x) => x.id)).toEqual([u.id, t.id]);
    renameThread(t.id, "   ");
    expect(loadThread(t.id)?.title).toBe("Launch checklist");
  });

  it("are deleted from this browser, and the site's key goes with its last chat", () => {
    const t = newThread("dock");
    saveThread(t);
    deleteThread(t.id);
    expect(loadThread(t.id)).toBeNull();
    expect(local.getItem(`${THREADS_PREFIX}dock`)).toBeNull();
  });

  it("from older versions open without crashing: missing lists are empty, unknown tabs and lines are dropped", () => {
    const legacy = [
      { id: "old-1", site: "dock", title: "Before the browser", createdAt: 1, updatedAt: 2, messages: [], items: [{ kind: "user", id: "u1", text: "hi" }, { kind: "canvas-op", id: "x" }, null, { kind: "tool", id: "t1", name: "get_entry", summary: "Read Home", status: "pinned" }], tabs: [{ id: "preview:page:p1", kind: "preview", title: "Preview: Home", view: { kind: "page", id: "p1" } }, { id: "forms", kind: "forms", title: "Forms" }, { id: "diff", kind: "diff", title: "Changes" }, { id: "visibility", kind: "visibility", title: "llms.txt", artifact: "llms.txt" }], activeTab: "forms" },
      { id: "old-2", title: 5, messages: "nope" },
    ];
    local.setItem(`${THREADS_PREFIX}dock`, JSON.stringify(legacy));
    const a = loadThread("old-1")!;
    expect(a.items.map((i) => i.id)).toEqual(["u1", "t1"]);
    expect(a.items[1]).toMatchObject({ kind: "tool", label: "Read Home", status: "done", tier: "read" });
    expect(a.tabs.map((t) => t.id)).toEqual(["preview:page:p1", "visibility"]);
    expect(a.activeTab).toBeNull();
    const b = loadThread("old-2")!;
    expect(b).toMatchObject({ site: "dock", title: "Chat", messages: [], items: [], tabs: [], activeTab: null });
  });
});

describe("the active site", () => {
  const sites = [{ slug: "default" }, { slug: "dock" }, { slug: "ledger" }];

  it("is the one asked for when it exists (an old address, the last one used)", () => {
    expect(chooseSite(sites, ["ledger", "dock"], "default")).toBe("ledger");
    expect(chooseSite(sites, ["gone", "dock"], "default")).toBe("dock");
  });

  it("is Core's default site otherwise, else the first", () => {
    expect(chooseSite(sites, [null, undefined, "gone"], "dock")).toBe("dock");
    expect(chooseSite(sites, [], "gone")).toBe("default");
    expect(chooseSite([], ["dock"], "dock")).toBeNull();
  });
});
