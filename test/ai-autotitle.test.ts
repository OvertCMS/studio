import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { autoTitleThread, cleanAutoTitle, loadThread, newThread, renameThread, saveThread } from "../src/ai/threads";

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

beforeEach(() => {
  vi.stubGlobal("localStorage", new MemoryStorage());
});
afterEach(() => vi.unstubAllGlobals());

describe("AI chat auto-titling", () => {
  it("cleans quotes, markdown, prefixes, and trailing punctuation", () => {
    expect(cleanAutoTitle('"Remove footer credit."')).toBe("Remove footer credit");
    expect(cleanAutoTitle("Title: **Update hero layout**\nExtra line")).toBe("Update hero layout");
    expect(cleanAutoTitle("Update **hero** in `Home`")).toBe("Update hero in Home");
    expect(cleanAutoTitle("`Fix navbar spacing!`")).toBe("Fix navbar spacing");
    expect(cleanAutoTitle("   ")).toBe("");
  });

  it("auto-titles an unrenamed thread without blocking future manual renames", () => {
    const t = newThread("site-title-test");
    t.title = "okay let's remove the design credit";
    saveThread(t);

    expect(autoTitleThread(t.id, '"Remove footer design credit."')).toBe(true);
    const afterAuto = loadThread(t.id);
    expect(afterAuto?.title).toBe("Remove footer design credit");
    expect(afterAuto?.renamed).toBeUndefined();

    renameThread(t.id, "My custom title");
    expect(autoTitleThread(t.id, "Should not overwrite")).toBe(false);
    expect(loadThread(t.id)?.title).toBe("My custom title");
  });
});
