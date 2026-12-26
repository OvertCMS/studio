import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error: a zero-dependency .mjs script without type declarations.
import { collisions } from "../scripts/css-classes.mjs";

const scope = vi.hoisted(() => ({
  connection: null as { id: string; kind: string; builtin?: boolean } | null,
  project: null as string | null,
}));

vi.mock("../src/desktop/desktop", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/desktop/desktop")>()),
  desktopInfo: () => (scope.connection ? { connection: scope.connection } : null),
}));

vi.mock("../src/lib/cloud", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/cloud")>()),
  isCloudMode: () => scope.project !== null,
  activeCloudProject: () => (scope.project ? { id: scope.project } : null),
}));

import { clearDraft, createDraftSaver, loadDraft, saveDraft } from "../src/ai/drafts";
import { syncSplitSite } from "../src/ai/ui/ChatPane";

const DRAFTS_KEY = "overtcms.studio.drafts.v1";

function makeMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (i: number) => [...map.keys()][i] ?? null,
    removeItem: (k: string) => void map.delete(k),
    setItem: (k: string, v: string) => void map.set(k, String(v)),
  };
}

beforeEach(() => {
  scope.connection = null;
  scope.project = null;
  vi.stubGlobal("localStorage", makeMemoryStorage());
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("draft scoping across Core connections and Cloud projects", () => {
  it("isolates drafts by activeScopeId even when site slug and thread id match", () => {
    saveDraft("marketing", "t1", "Local draft", []);

    scope.connection = { id: "core-a", kind: "core" };
    saveDraft("marketing", "t1", "Core A draft", []);

    scope.connection = { id: "core-b", kind: "core" };
    saveDraft("marketing", "t1", "Core B draft", []);

    scope.connection = { id: "cloud", kind: "cloud" };
    scope.project = "proj-1";
    saveDraft("marketing", "t1", "Cloud P1 draft", []);

    scope.project = null;
    scope.connection = null;
    expect(loadDraft("marketing", "t1").text).toBe("Local draft");

    scope.connection = { id: "core-a", kind: "core" };
    expect(loadDraft("marketing", "t1").text).toBe("Core A draft");

    scope.connection = { id: "core-b", kind: "core" };
    expect(loadDraft("marketing", "t1").text).toBe("Core B draft");

    scope.connection = { id: "cloud", kind: "cloud" };
    scope.project = "proj-1";
    expect(loadDraft("marketing", "t1").text).toBe("Cloud P1 draft");

    // Clearing one scope leaves the others intact.
    clearDraft("marketing", "t1");
    expect(loadDraft("marketing", "t1").text).toBe("");

    scope.project = null;
    scope.connection = { id: "core-a", kind: "core" };
    expect(loadDraft("marketing", "t1").text).toBe("Core A draft");
  });
});

describe("writeMap eviction pruning", () => {
  it("prunes evicted keys from the in-memory attachment cache as well as storage", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);

    const largeImage = { mediaType: "image/png" as const, data: "A".repeat(200_000) };
    saveDraft("site-evict", "old", "Old draft", [{ kind: "media", id: "m0", label: "shot.png", reference: true, image: largeImage }]);

    const beforeEviction = JSON.parse(localStorage.getItem(DRAFTS_KEY)!) as Record<string, { updatedAt: number; text: string; attachments: unknown[] }>;
    const evictedEntryKey = Object.keys(beforeEviction)[0]!;
    const evictedSnapshot = structuredClone(beforeEviction[evictedEntryKey]!);
    expect(loadDraft("site-evict", "old").attachments[0]!.image).toEqual(largeImage);

    // Save 40 newer drafts so MAX_DRAFTS (40) evicts the oldest entry.
    for (let i = 1; i <= 40; i++) {
      vi.setSystemTime(2_000 + i);
      saveDraft("site-evict", `t-${i}`, `Draft ${i}`, []);
    }

    const afterEviction = JSON.parse(localStorage.getItem(DRAFTS_KEY)!) as Record<string, unknown>;
    expect(Object.keys(afterEviction)).toHaveLength(40);
    expect(afterEviction[evictedEntryKey]).toBeUndefined();

    // Re-inserting the slimmed storage snapshot with the same updatedAt must NOT recover the large image from `whole`.
    afterEviction[evictedEntryKey] = evictedSnapshot;
    localStorage.setItem(DRAFTS_KEY, JSON.stringify(afterEviction));
    expect(loadDraft("site-evict", "old").attachments[0]!.image).toBeUndefined();
  });
});

describe("debounced draft flush and send/clear cancellation", () => {
  it("flushes pending drafts synchronously before the debounce timer fires", () => {
    vi.useFakeTimers();
    const saver = createDraftSaver(200);
    saver.schedule("site-a", "t1", "Edited just before switch", []);
    vi.advanceTimersByTime(50);

    // Not flushed by timer yet, but synchronous flush persists it immediately.
    expect(localStorage.getItem(DRAFTS_KEY)).toBeNull();
    saver.flush();
    expect(loadDraft("site-a", "t1").text).toBe("Edited just before switch");
  });

  it("flushes pending draft into the scope active when edited even if scope already changed", () => {
    vi.useFakeTimers();
    scope.connection = { id: "core-a", kind: "core" };
    const saver = createDraftSaver(200);
    saver.schedule("site-a", "t1", "Core A pending edit", []);

    scope.connection = { id: "core-b", kind: "core" };
    saver.flush();

    expect(loadDraft("site-a", "t1").text).toBe("");
    scope.connection = { id: "core-a", kind: "core" };
    expect(loadDraft("site-a", "t1").text).toBe("Core A pending edit");
  });

  it("flushes pending draft when loadDraft reads the same key during a view transition", () => {
    vi.useFakeTimers();
    const saver = createDraftSaver(200);
    saver.schedule("site-a", "new", "Typed right before opening canvas", []);
    expect(loadDraft("site-a", "new").text).toBe("Typed right before opening canvas");
    // Unmount flush afterward is a harmless no-op.
    saver.flush();
    expect(loadDraft("site-a", "new").text).toBe("Typed right before opening canvas");
  });

  it("never resurrects sent or cleared text on unmount flush or timer expiry", () => {
    vi.useFakeTimers();
    const saver = createDraftSaver(200);
    saver.schedule("site-a", "t1", "Send me now", []);
    saver.cancel();
    clearDraft("site-a", "t1");
    saver.flush();
    vi.advanceTimersByTime(500);
    expect(loadDraft("site-a", "t1").text).toBe("");

    // Even if only clearDraft is called while a timer is pending, the pending timer is cancelled.
    saver.schedule("site-a", "t2", "Cleared directly", []);
    clearDraft("site-a", "t2");
    saver.flush();
    vi.advanceTimersByTime(500);
    expect(loadDraft("site-a", "t2").text).toBe("");
  });

  it("wires synchronous flush on unmount/key-switch and cancel on send in ChatPane and WorkspaceView", () => {
    const chatPane = readFileSync("src/ai/ui/ChatPane.tsx", "utf8");
    expect(chatPane).toContain("createDraftSaver()");
    expect(chatPane).toContain("useEffect(() => () => saver.current?.flush(), [site, threadKey])");
    expect(chatPane).toContain("saver.current?.cancel()");

    const workspaceView = readFileSync("src/ai/ui/WorkspaceView.tsx", "utf8");
    expect(workspaceView).toContain("createDraftSaver()");
    expect(workspaceView).toContain("useEffect(() => () => saver.current?.flush(), [site])");
    expect(workspaceView).toContain("saver.current?.cancel()");
  });
});

describe("SplitView trashed-site cleanup and narrow CSS overflow guards", () => {
  it("waits until sitesLoaded before treating a missing site as trashed, then navigates home", () => {
    const toast = vi.fn();
    const navigate = vi.fn();
    const switchSite = vi.fn(async () => true);
    const actions = { navigate: navigate as never, switchSite };

    // Before sites finish loading, do not falsely treat the site as trashed.
    const loadingResult = syncSplitSite(
      { sitesLoaded: false, sites: [], slug: "", ready: false, loadError: null, toast },
      "alpha",
      actions,
    );
    expect(loadingResult).toBe("switch");
    expect(navigate).not.toHaveBeenCalled();
    expect(switchSite).toHaveBeenCalledWith("alpha", { keepRoute: true });

    // Once sitesLoaded flips true and the site is absent, toast and navigate home without switching.
    switchSite.mockClear();
    const trashedResult = syncSplitSite(
      { sitesLoaded: true, sites: [{ slug: "beta" } as never], slug: "", ready: false, loadError: null, toast },
      "alpha",
      actions,
    );
    expect(trashedResult).toBe("trashed");
    expect(toast).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith("/", { replace: true });
    expect(switchSite).not.toHaveBeenCalled();

    // When present and already active + ready, no action is needed.
    toast.mockClear();
    navigate.mockClear();
    const okResult = syncSplitSite(
      { sitesLoaded: true, sites: [{ slug: "alpha" } as never], slug: "alpha", ready: true, loadError: null, toast },
      "alpha",
      actions,
    );
    expect(okResult).toBe("ok");
    expect(navigate).not.toHaveBeenCalled();
    expect(switchSite).not.toHaveBeenCalled();

    // SplitView effect must include s.sitesLoaded in its dependency array.
    const chatPane = readFileSync("src/ai/ui/ChatPane.tsx", "utf8");
    expect(chatPane).toMatch(/syncSplitSite\(s,\s*site\);\s*\/\/ eslint-disable-next-line react-hooks\/exhaustive-deps\s*\},\s*\[site,\s*s\.sitesLoaded\]\)/);
  });

  it("keeps narrow SplitView grid tracks bounded and composer footer single-row without stylesheet collisions", () => {
    const css = readFileSync("src/styles/chat.css", "utf8");
    for (const selector of [".composer-wrap", ".chat-lines", ".turn", ".approval"]) {
      const rule = new RegExp(`\\${selector}\\s*\\{[^}]*grid-template-columns:\\s*minmax\\(0,\\s*1fr\\)`, "s");
      expect(css, selector).toMatch(rule);
    }
    for (const selector of [".composer-bar", ".approval-actions"]) {
      const rule = new RegExp(`\\${selector}\\s*\\{[^}]*flex-wrap:\\s*wrap`, "s");
      expect(css, selector).toMatch(rule);
    }
    expect(css).toMatch(/\.composer-foot\s*\{[^}]*flex-wrap:\s*nowrap/s);
    expect(css).toMatch(/\.composer-foot\s*\{[^}]*container-type:\s*inline-size/s);
    expect(css).toMatch(/@container\s*\(max-width:\s*390px\)\s*\{[\s\S]*?\.permission-pill-label[\s\S]*?display:\s*none/);
    expect(collisions()).toEqual([]);
  });
});
