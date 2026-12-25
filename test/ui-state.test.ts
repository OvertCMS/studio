/** What the interface shows and keeps: lists that failed to load, words typed and not sent, what goes with a site. */
import { describe, expect, it, vi } from "vitest";
const where = vi.hoisted(() => ({ localCore: false }));
vi.mock("../src/desktop/desktop", async (orig) => ({ ...(await orig<object>()), isLocalCore: () => where.localCore, isDesktop: () => where.localCore }));
import { fillPlaceholder, replaceSecretWithPlaceholder } from "../src/ai/secretDetect";
import { withLabel } from "../src/ai/ui/ImageAnnotatorModal";
import { statuses } from "../src/ai/ui/Lifecycle";
import { ApiError, noneIfRefused } from "../src/lib/api";
import { Store, type Entry } from "../src/lib/store";
import { settingsWithoutSite } from "../src/lib/surfaces";
import { canCreateSites, leavesWithSite } from "../src/shell/site";

describe("a pasted secret", () => {
  const raw = "not-a-real-secret";

  it("goes back where it was pasted, or takes the name it was saved under", () => {
    const inText = replaceSecretWithPlaceholder(`KEY=${raw} and more`, raw, "API_KEY");
    expect(inText).toBe("KEY=$API_KEY and more");
    expect(fillPlaceholder(inText, "API_KEY", raw)).toBe(`KEY=${raw} and more`);
    expect(fillPlaceholder(inText, "API_KEY", "$MAIL_KEY")).toBe("KEY=$MAIL_KEY and more");
  });

  it("is not put into a longer name, nor back into text its place is gone from", () => {
    expect(fillPlaceholder("Use $API_KEY_2", "API_KEY", raw)).toBeNull();
    expect(fillPlaceholder("Something else", "API_KEY", raw)).toBeNull();
    // `$&` and the like in a secret are only text.
    expect(fillPlaceholder("$API_KEY", "API_KEY", "a$&b")).toBe("a$&b");
  });
});

describe("an annotation", () => {
  it("keeps the label still being typed", () => {
    expect(withLabel([], { x: 1, y: 2, value: " Bigger " }, "#f00")).toEqual([{ kind: "text", color: "#f00", x: 1, y: 2, text: "Bigger" }]);
    expect(withLabel([], { x: 1, y: 2, value: "  " }, "#f00")).toEqual([]);
    expect(withLabel([], null, "#f00")).toEqual([]);
  });
});

describe("Trash and Scheduled", () => {
  it("are not shown empty when they could not load", () => {
    expect(noneIfRefused(new ApiError("No", 403))).toEqual([]);
    expect(noneIfRefused(new ApiError("Gone", 404))).toEqual([]);
    for (const err of [new ApiError("Down", 500), new TypeError("Failed to fetch")]) expect(() => noneIfRefused(err)).toThrow(err);
  });

  it("load again when an entry goes, comes back or changes status, not on every edit", () => {
    const at = (...list: Partial<Entry>[]) => statuses({ entries: new Map(list.map((e) => [e.id!, e as Entry])) });
    const before = at({ id: "a", status: "draft", rev: 1 }, { id: "b", status: "published", rev: 1 });
    expect(at({ id: "a", status: "draft", rev: 7 }, { id: "b", status: "published", rev: 2 })).toBe(before);
    expect(at({ id: "b", status: "published", rev: 1 })).not.toBe(before);
    expect(at({ id: "a", status: "scheduled", rev: 1 }, { id: "b", status: "published", rev: 1 })).not.toBe(before);
  });
});

describe("what goes with a site", () => {
  it("is its chats and its forms; the other pages stay", () => {
    expect(leavesWithSite("/chat/t1")).toBe("/");
    expect(leavesWithSite("/forms/contact")).toBe("/forms");
    for (const p of ["/", "/forms", "/media", "/sites", "/settings/site"]) expect(leavesWithSite(p), p).toBeNull();
  });

  it("with none left, Settings still opens Trash, and only Trash", () => {
    expect(settingsWithoutSite().map((t) => t.id)).toEqual(["trash"]);
  });

  it("can be made in Cloud or on this computer, not on a Core of one's own", () => {
    expect(canCreateSites()).toBe(false);
    where.localCore = true;
    expect(canCreateSites()).toBe(true);
    where.localCore = false;
  });
});

describe("the store", () => {
  it("starts over for another account: the site, the list and unsaved edits go, and nothing is sent", async () => {
    const sent = vi.fn(() => Promise.reject(new Error("nothing may be sent")));
    vi.stubGlobal("fetch", sent);
    vi.useFakeTimers();
    try {
      const s = new Store();
      Object.assign(s, { slug: "shop", ready: true, sitesLoaded: true, sites: [{ slug: "shop" }] });
      s.entries.set("a", { id: "a", dirty: true, rev: 2 } as unknown as Entry);
      s.startOver();
      await vi.advanceTimersByTimeAsync(10_000);
      expect({ slug: s.slug, ready: s.ready, loaded: s.sitesLoaded, sites: s.sites, entries: s.entries.size }).toEqual({ slug: null, ready: false, loaded: false, sites: [], entries: 0 });
      expect(sent).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("shows one message once, however often it is said", () => {
    vi.useFakeTimers();
    const s = new Store();
    for (let i = 0; i < 3; i++) s.toast("Could not save.", "error");
    s.toast("Saved.", "success");
    expect(s.toasts.map((t) => t.text)).toEqual(["Could not save.", "Saved."]);
    vi.useRealTimers();
  });
});
