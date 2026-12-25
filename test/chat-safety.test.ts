/** What a chat keeps, gives back and asks: storage on this computer, rewinding, CLI snapshots, and the composer's text. */
import { existsSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ desktop: false }));
vi.mock("../src/desktop/desktop", async (orig) => ({ ...(await orig<object>()), isDesktop: () => app.desktop }));

import { approvalForAsk } from "../src/ai/agentAsks";
import { ChatRuntime, messageIndexOf, type LoopDeps } from "../src/ai/runtime";
import { argsOf } from "../src/ai/tools/browser";
import type { AssistantTurn, ProviderConfig, Thread, TranscriptItem } from "../src/ai/types";
import { heldSendState, historyIndex, joinDraft, splice, triggerAt } from "../src/ai/ui/composerText";
import { Store } from "../src/lib/store";
import { positionTooltip } from "../src/ui/Tooltip";

const memory = (): Storage => {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k) => map.get(k) ?? null,
    key: (i) => [...map.keys()][i] ?? null,
    removeItem: (k) => void map.delete(k),
    setItem: (k, v) => void map.set(k, String(v)),
  };
};
let local: Storage;
beforeEach(() => {
  app.desktop = false;
  local = memory();
  vi.stubGlobal("localStorage", local);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const thread = (over: Partial<Thread> = {}): Thread => ({ id: "t1", site: "demo", title: "Hero", createdAt: 1, updatedAt: 10, messages: [], items: [], tabs: [], activeTab: null, ...over });
const user = (id: string, text: string, over: object = {}): TranscriptItem => ({ kind: "user", id, text, ...over }) as TranscriptItem;
const reply = (id: string, text: string): TranscriptItem => ({ kind: "assistant", id, text }) as TranscriptItem;

function runtime(t: Thread, stream: LoopDeps["stream"], cfg: ProviderConfig = { provider: "openai", model: "m", key: "k" }) {
  const s = new Store();
  s.slug = t.site;
  s.user = { id: "u1", email: "owner@example.com", role: "owner" };
  return new ChatRuntime(t, {
    stream,
    config: () => cfg,
    env: (compensate) => ({ store: s, api: {} as never, listSites: async () => [], compensate }),
    system: () => "system",
    schemaTier: () => "auto",
    user: () => s.user,
    ready: async () => true,
    beginGroup: () => undefined,
    endGroup: () => undefined,
    hasStep: () => false,
    undoStep: () => false,
    save: () => undefined,
  });
}
const done = (text: string): AssistantTurn => ({ text, toolCalls: [], stop: "end_turn" });

describe("a chat as it is stored", () => {
  it("keeps the address of a picture saved to a file and drops raw pixels", async () => {
    const { loadThread, saveThread } = await import("../src/ai/threads");
    const file = { url: "/desktop-api/v1/attachments/t1/a.png", label: "Saved", mediaType: "image/png" };
    const raw = { url: "data:image/png;base64,AAAA", label: "Raw", mediaType: "image/png" };
    saveThread(thread({ items: [user("u1", "Look", { images: [file, raw] }), user("u2", "And", { images: [raw] })] }));
    const [first, second] = loadThread("t1")!.items as Array<{ images?: unknown[] }>;
    expect(first!.images).toEqual([file]);
    expect(second!.images).toBeUndefined();
    expect(JSON.stringify([...Array(local.length)].map((_, i) => local.getItem(local.key(i)!)))).not.toContain("base64");
  });
});

describe("chats kept in the app's database", () => {
  /** The local server, with its answers held until the test lets them go. */
  async function app_(chats: Thread[], deleted: string[] = []) {
    app.desktop = true;
    vi.resetModules();
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const calls: Array<{ method: string; url: string; body: Record<string, any> | null }> = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? "GET";
      calls.push({ method, url, body: init.body ? JSON.parse(String(init.body)) : null });
      if (method === "GET") await gate;
      return new Response(JSON.stringify(method === "GET" ? { chats, deleted } : { ok: true }), { status: 200 });
    });
    return { open, calls, writes: () => calls.filter((c) => c.method !== "GET"), threads: await import("../src/ai/threads") };
  }

  it("says nothing is missing until they were read", async () => {
    const { open, threads } = await app_([thread()]);
    expect(threads.loadThread("t1")).toBeNull();
    expect(threads.chatsReady()).toBe(false);
    open();
    await vi.waitFor(() => expect(threads.chatsReady()).toBe(true));
    expect(threads.loadThread("t1")?.title).toBe("Hero");
  });

  it("a chat saved before the list arrived keeps its newer words and the name and pin it had", async () => {
    const { open, threads, writes } = await app_([thread({ title: "My name", renamed: true, pinned: true, items: [user("u1", "Old")] })]);
    threads.saveThread(thread({ updatedAt: 20, items: [user("u1", "Old"), user("u2", "New")] }));
    open();
    await vi.waitFor(() => expect(writes().length).toBeGreaterThan(0));
    expect(threads.loadThread("t1")).toMatchObject({ title: "My name", pinned: true, items: [{ text: "Old" }, { text: "New" }] });
    expect(writes().at(-1)!.body!.chat).toMatchObject({ title: "My name", pinned: true });
  });

  it("a new title asked for replaces a name given by hand; one given after that stays", async () => {
    const { open, threads, writes } = await app_([thread({ title: "My name", renamed: true })]);
    open();
    await threads.hydrateDesktopChats();
    expect(threads.autoTitleThread("t1", "Automatic")).toBe(false);
    expect(threads.autoTitleThread("t1", "Asked for", undefined, true)).toBe(true);
    threads.saveThread(thread({ title: "Asked for", updatedAt: 20 }));
    expect(threads.loadThread("t1")?.title).toBe("Asked for");
    await vi.waitFor(() => expect(writes().find((c) => c.method === "PATCH")?.body).toEqual({ title: "Asked for", renamed: false }));
    threads.renameThread("t1", "Mine again");
    threads.saveThread(thread({ title: "Asked for", updatedAt: 30 }));
    expect(threads.loadThread("t1")).toMatchObject({ title: "Mine again", renamed: true });
  });

  it("a deleted chat stays deleted, whatever is still on its way", async () => {
    const { open, threads, writes } = await app_([thread(), thread({ id: "gone", title: "Gone" })], ["gone"]);
    open();
    await threads.hydrateDesktopChats();
    expect(threads.loadThread("gone")).toBeNull();
    threads.deleteThread("t1");
    threads.saveThread(thread({ updatedAt: 99 }));
    await vi.waitFor(() => expect(writes().some((c) => c.method === "DELETE")).toBe(true));
    await new Promise((r) => setTimeout(r, 20));
    expect(threads.loadThread("t1")).toBeNull();
    expect(writes().map((c) => c.method)).toEqual(["DELETE"]);
  });
});

describe("going back to a message", () => {
  const before = [user("u1", "First"), reply("a1", "One"), { kind: "divider", id: "d", label: "Fresh context" } as TranscriptItem, user("u2", "Second"), reply("a2", "Two"), user("u3", "Third"), reply("a3", "Three")];
  const messages = (ids: boolean): Thread["messages"] => [
    { role: "user", text: "Second", ...(ids ? { itemId: "u2" } : {}) },
    { role: "assistant", text: "Two", toolCalls: [] },
    { role: "user", text: "Third", ...(ids ? { itemId: "u3" } : {}) },
    { role: "assistant", text: "Three", toolCalls: [] },
  ];

  it("cuts the model's memory at the same message after a fresh start, in old chats too", async () => {
    for (const ids of [true, false]) {
      const t = thread({ items: before, messages: messages(ids) });
      expect(messageIndexOf(t, 5)).toBe(2);
      // Before the fresh start, the model remembers nothing.
      expect(messageIndexOf(t, 0)).toBe(0);
      const rt = runtime(t, async () => done("ok"));
      expect(await rt.rewindToTurn("u3", false)).toMatchObject({ text: "Third" });
      expect(rt.thread.items.at(-1)!.id).toBe("a2");
      expect(rt.thread.messages.map((m) => (m as { text: string }).text)).toEqual(["Second", "Two"]);
    }
  });

  it("gives back what the message had attached", async () => {
    const rt = runtime(thread(), async () => done("ok"));
    const page = { kind: "entry" as const, id: "e1", label: "Home", path: "/" };
    await rt.send("Shorten this", [page]);
    const sent = rt.thread.items.find((i) => i.kind === "user")!;
    expect(await rt.rewindToTurn(sent.id, false)).toEqual({ text: "Shorten this", attachments: [page] });
  });

  it("knows the files' snapshot from before a turn a local agent ran", async () => {
    const rt = runtime(thread(), async () => ({ ...done("Edited"), agentMeta: { sessionId: "s1", workspaceChanged: true, prevCommit: "abc123", commit: "def456" } }), { provider: "agent", agentId: "codex", model: "codex" });
    await rt.send("Change the hero");
    const sent = rt.thread.items.find((i) => i.kind === "user")!;
    expect(sent).toMatchObject({ checkpointSha: "abc123" });
    expect(rt.checkpointAt(sent.id)).toBe("abc123");
  });
});

describe("an agent's own permission card", () => {
  const card = (input: Record<string, unknown>) => approvalForAsk(new Store(), "Codex", "agent_permission", input);

  it("shows the command, its folder and reason, and allows only that for the chat", () => {
    const run = card({ kind: "execute", command: ["npm", "install"], cwd: "/site", reason: "Needs the network" });
    expect(run.rows).toEqual([{ label: "Command", mono: "npm install" }]);
    expect(run.facts).toEqual([["Folder", "/site"], ["Reason", "Needs the network"]]);
    expect(run).toMatchObject({ action: "Allow once", allowSession: true });
    expect(card({ kind: "execute", command: "rm -rf /", cwd: "/site" }).sessionKey).not.toBe(run.sessionKey);
    expect(card({ kind: "execute", command: ["npm", "install"], cwd: "/other" }).sessionKey).not.toBe(run.sessionKey);
  });

  it("names the files of an edit, and marks a deletion", () => {
    expect(card({ kind: "edit", files: ["src/a.ts", "src/a.ts", "src/b.ts"] }).rows).toEqual([{ label: "File", mono: "src/a.ts" }, { label: "File", mono: "src/b.ts" }]);
    expect(card({ kind: "delete", files: ["src/a.ts"] }).danger).toBe(true);
    // Nothing to show: nothing to allow for longer.
    expect(card({}).allowSession).toBeUndefined();
  });
});

describe("the composer's text", () => {
  it("telling the chat about a held send again changes nothing, so the chat does not render without end", () => {
    const cancel = () => undefined;
    const first = heldSendState({ count: 0, cancel: () => undefined }, 0, cancel);
    expect(heldSendState(first, 0, cancel)).toBe(first);
    expect(heldSendState(first, 2, cancel)).toEqual({ count: 2, cancel });
    // The composer's effect depends on the callback: one made anew on each render would run it each time.
    const pane = readFileSync("src/ai/ui/ChatPane.tsx", "utf8");
    expect(pane).toContain("onHeldSendChange={onHeldSendChange}");
    expect(pane).toMatch(/const onHeldSendChange = useCallback\(/);
    expect(readFileSync("src/ai/ui/Composer.tsx", "utf8")).toMatch(/const cancelHeld = useCallback\(/);
  });

  it("finds a mention at the caret and leaves the words after it", () => {
    const text = "Make @pri shorter please";
    const t = triggerAt(text, 9)!;
    expect(t).toEqual({ kind: "mention", query: "pri", start: 5, end: 9 });
    expect(splice(text, t.start, t.end, "").text).toBe("Make  shorter please");
    expect(triggerAt(text, text.length)).toBeNull();
    expect(triggerAt("mail me@example.com", 19)).toBeNull();
    expect(triggerAt("/se", 3)).toMatchObject({ kind: "slash", query: "se" });
    expect(triggerAt("/se more words", 3)).toBeNull();
  });

  it("adds to a draft, never over it, and recalls prompts only while they are unchanged", () => {
    expect(joinDraft("My draft", "Added")).toBe("My draft\n\nAdded");
    expect(joinDraft("  ", "Added")).toBe("Added");
    expect(joinDraft("Mine", " ")).toBe("Mine");
    expect(historyIndex("two", ["one", "two"], 0)).toBe(0);
    expect(historyIndex("two, edited", ["one", "two"], 0)).toBe(-1);
  });
});

describe("the banners above the composer", () => {
  it("wear only classes the stylesheets define, and tokens that exist", () => {
    const css = ["chat", "shell", "tokens", "base", "pages", "browser"].filter((f) => existsSync(`src/styles/${f}.css`)).map((f) => readFileSync(`src/styles/${f}.css`, "utf8")).join("\n");
    const banners = readFileSync("src/ai/ui/ComposerBanners.tsx", "utf8");
    const used = new Set([...banners.matchAll(/className="([^"]+)"/g)].flatMap((m) => m[1]!.split(/\s+/)));
    expect(used.has("queued-tray")).toBe(true);
    expect([...used].filter((c) => !new RegExp(`\\.${c}(?![\\w-])`).test(css))).toEqual([]);
    const defined = new Set([...css.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]));
    const inline = [...css.matchAll(/var\((--[\w-]+)\)/g)].map((m) => m[1]).filter((v) => !defined.has(v) && !v!.startsWith("--site-")); // the site's own colors are set as it runs
    expect([...new Set(inline)]).toEqual([]);
  });

  it("the turn's list of messages opens beside itself, inside the chat", () => {
    const rule = /\.chat-minimap-pop \{([^}]*)\}/.exec(readFileSync("src/styles/chat.css", "utf8"))![1]!;
    expect(rule).toContain("position: absolute");
  });
});

describe("what the page's helpers are given", () => {
  it("a list is one argument each", () => {
    expect(argsOf([0, "error"])).toBe('0,"error"');
    expect(argsOf({ text: "a" })).toBe('{"text":"a"}');
    expect(argsOf(undefined)).toBe("");
  });
});

describe("voice and rapid stop safety", () => {
  it("an empty recording encodes to zero bytes instead of sending silence", async () => {
    const { encodeWav16k } = await import("../src/ai/speech");
    expect(encodeWav16k([], 48000).length).toBe(0);
    expect(encodeWav16k([new Float32Array(1600)], 16000).length).toBe(44 + 3200);
  });

  it("stopping during image attachment persistence exits cleanly without calling the model", async () => {
    let streamed = false;
    const rt = runtime(thread(), async (): Promise<AssistantTurn> => {
      streamed = true;
      return done("ok");
    });
    const statuses: string[] = [];
    rt.subscribe(() => statuses.push(rt.status));
    const sendPromise = rt.send("Look at this", [{ kind: "media", id: "ref:1", label: "shot.png", reference: true, image: { data: "AAAA", mediaType: "image/png" } }]);
    expect(statuses[0]).toBe("running");
    rt.stop();
    await sendPromise;
    expect(streamed).toBe(false);
    expect(rt.status).toBe("idle");
  });
});

describe("tooltip positioning around native Canvas", () => {
  it("slides a tall top-bar tooltip left instead of hiding behind the native Canvas", () => {
    const viewport = { width: 1280, height: 800 };
    const canvas = [{ left: 420, right: 1280, top: 74, bottom: 800 }];
    const pill = { left: 1180, right: 1268, top: 8, bottom: 36 };
    const placed = positionTooltip(pill, 260, 52, viewport, canvas);
    expect(placed.top + 52).toBeLessThanOrEqual(74);
    expect(placed.left + 260).toBeLessThanOrEqual(pill.left);
    expect(placed.left).toBeGreaterThanOrEqual(6);
    expect(placed.top).toBeGreaterThanOrEqual(6);
  });

  it("flips a Row 2 toolbar tooltip above the button when the Canvas sits right underneath", () => {
    const viewport = { width: 1280, height: 800 };
    const canvas = [{ left: 420, right: 1280, top: 74, bottom: 800 }];
    const reloadBtn = { left: 500, right: 528, top: 42, bottom: 70 };
    const placed = positionTooltip(reloadBtn, 80, 28, viewport, canvas);
    expect(placed.top + 28).toBeLessThanOrEqual(reloadBtn.top);
    expect(placed.top).toBeGreaterThanOrEqual(6);
  });
});
