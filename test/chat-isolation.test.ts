/** What an AI turn may not do: lose the person's work, mix with another chat's, or act where it was not let. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ desktop: false, busy: [] as boolean[], project: null as string | null }));
vi.mock("../src/desktop/desktop", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/desktop/desktop")>();
  return { ...real, isDesktop: () => app.desktop, desktop: { ...real.desktop, setBusy: async (b: boolean) => void app.busy.push(b) } };
});
vi.mock("../src/lib/cloud", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/cloud")>()),
  isCloudMode: () => app.project !== null,
  activeCloudProject: () => (app.project ? { id: app.project } : null),
}));

import { approvalForAsk } from "../src/ai/agentAsks";
import { KEYS_KEY, redact } from "../src/ai/keys";
import { streamLocalAgent } from "../src/ai/providers/agent";
import { readSse } from "../src/ai/providers/sse";
import { retryDelay } from "../src/ai/recover";
import { ChatRuntime, evictRuntime, newThread, runtimeFor, stopRuntimesElsewhere, type LoopDeps } from "../src/ai/runtime";
import { loadThread } from "../src/ai/threads";
import { runTool, toolNamed, type ToolEnv } from "../src/ai/tools";
import { ProviderError, type AssistantTurn, type Attachment, type ChatMessage, type ProviderConfig, type ProviderRequest } from "../src/ai/types";
import { Store, store as appStore, type Entry } from "../src/lib/store";
import { workspaceApi } from "../src/lib/workspace";
import * as workspace from "../src/lib/workspace";

function memory(): Storage {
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
}
beforeEach(() => {
  app.desktop = false;
  app.busy = [];
  vi.stubGlobal("localStorage", memory());
  vi.stubGlobal("sessionStorage", memory());
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const owner = { id: "u1", email: "owner@example.com", role: "owner" as const };
const entry = (id: string, data: Record<string, unknown>): Entry => ({ id, postType: "posts", singleton: false, slug: id, status: "draft", version: 1, data, synced: data, syncedSlug: id, published: null, createdAt: "", updatedAt: "", rev: 0, removed: false });

// The editor's store ----------------------------------------------------------------------------------

/** A Core with one collection, whose entries a test changes as an agent would. */
function core() {
  const rows = new Map<string, { version: number; data: Record<string, unknown> }>([
    ["a", { version: 1, data: { title: "A", body: "Body" } }],
    ["b", { version: 1, data: { title: "B" } }],
  ]);
  const state = { rows, patches: [] as { id: string; expectedVersion: number; data: unknown }[], refuse: false, hold: null as Promise<void> | null, holdList: null as Promise<void> | null };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const row = (id: string) => ({ id, postTypeSlug: "posts", status: "draft", slug: id, version: rows.get(id)!.version, draftData: structuredClone(rows.get(id)!.data), createdAt: `2026-01-01T00:00:0${id === "a" ? 1 : 2}Z`, updatedAt: "2026-01-01T00:00:00Z" });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const id = /\/entries\/([^/?]+)/.exec(url)?.[1];
      if (url.startsWith("/delivery/")) return json({});
      if (url.endsWith("/schema")) return json({ components: [], postTypes: [{ slug: "posts", singularName: "Post", pluralName: "Posts", kind: "collection", fields: [{ key: "title", label: "Title", type: "string" }] }] });
      if (/\/sites\/[^/]+$/.test(url)) return json({ site: { slug: "alpha", name: "Alpha" } });
      if (url.includes("/media")) return json({ assets: [], hasMore: false });
      if (init?.method === "PATCH" && id) {
        const body = JSON.parse(String(init.body)) as { expectedVersion: number; data: Record<string, unknown> };
        state.patches.push({ id, ...body });
        if (state.refuse) return json({ error: { code: "validation_failed", message: "Too long." } }, 422);
        const r = rows.get(id)!;
        if (body.expectedVersion !== r.version) return json({ error: { code: "version_conflict", message: "Changed." } }, 409);
        rows.set(id, { version: r.version + 1, data: { ...r.data, ...body.data } });
        const answer = json({ changed: true, entry: row(id) });
        if (state.hold) await state.hold;
        return answer;
      }
      if (id) return json({ entry: row(id) });
      if (url.includes("/entries")) {
        const list = json({ entries: [...rows.keys()].map(row), hasMore: false });
        if (state.holdList) await state.holdList;
        return list;
      }
      return json({}, 404);
    }),
  );
  /** Somebody else's save. */
  const elsewhere = (id: string, data: Record<string, unknown>) => rows.set(id, { version: rows.get(id)!.version + 1, data: { ...rows.get(id)!.data, ...data } });
  return Object.assign(state, { elsewhere });
}
async function open() {
  const s = new Store();
  s.user = owner;
  await s.openSite("alpha");
  return s;
}
const set = (s: Store, id: string, data: Record<string, unknown>) => s.update(id, (d) => ({ ...d, ...data }), "Edit");

describe.each(["load", "refreshInPlace"] as const)("reading Core again (%s)", (reload) => {
  it("keeps what is not saved yet, and takes over the rest", async () => {
    const c = core();
    const s = await open();
    set(s, "a", { title: "Mine" });
    c.elsewhere("a", { body: "Agent's body" });
    c.elsewhere("b", { title: "Agent's B" });
    await s[reload]();
    expect(s.get("a")!.data).toEqual({ title: "Mine", body: "Agent's body" });
    expect(s.get("b")!.data).toEqual({ title: "Agent's B" });
    expect(s.unsaved.map((e) => e.id)).toEqual(["a"]);
    expect(await s.flush()).toBe(true);
    // Only the person's own change goes back, on top of the newest version.
    expect(c.patches).toEqual([{ id: "a", expectedVersion: 2, data: { title: "Mine" } }]);
    expect(c.rows.get("a")!.data).toEqual({ title: "Mine", body: "Agent's body" });
  });

  it("keeps a change Core refused, with its message", async () => {
    const c = core();
    const s = await open();
    c.refuse = true;
    set(s, "a", { title: "Far too long" });
    expect(await s.flush()).toBe(false);
    await s[reload]();
    expect(s.get("a")!.data.title).toBe("Far too long");
    expect(s.errors.get("a")?.message).toBe("Too long.");
  });

  it("a save on its way when the lists were read does not come back as old text", async () => {
    const c = core();
    const s = await open();
    let sendList = () => {};
    c.holdList = new Promise<void>((r) => (sendList = r));
    const reading = s[reload]();
    // The list is made before the save, and arrives after it.
    await vi.waitFor(() => expect(vi.mocked(fetch).mock.calls.filter(([u]) => String(u).includes("/posts/entries")).length).toBe(2));
    set(s, "a", { title: "Saved meanwhile" });
    await s.flush();
    sendList();
    await reading;
    expect(s.get("a")).toMatchObject({ version: 2, data: { title: "Saved meanwhile" } });
    expect(s.unsaved).toEqual([]);
  });

  it("a save answered after a newer read does not take the entry back", async () => {
    const c = core();
    const s = await open();
    let answer = () => {};
    c.hold = new Promise<void>((r) => (answer = r));
    set(s, "a", { title: "Mine" });
    const saving = s.flush();
    await vi.waitFor(() => expect(c.rows.get("a")!.version).toBe(2));
    c.elsewhere("a", { body: "Agent's body" });
    await s[reload]();
    answer();
    await saving;
    expect(s.get("a")).toMatchObject({ version: 3, data: { title: "Mine", body: "Agent's body" } });
    expect(s.unsaved).toEqual([]);
  });

  it("says so when an entry with unsaved changes was deleted elsewhere", async () => {
    const c = core();
    const s = await open();
    set(s, "b", { title: "Mine" });
    c.rows.delete("b");
    await s[reload]();
    expect(s.get("b")).toBeUndefined();
    expect(s.toasts.at(-1)?.text).toContain("deleted somewhere else");
    expect(await s.flush()).toBe(true);
  });
});

describe("the undo step of a turn", () => {
  const withEntries = () => {
    const s = new Store();
    s.user = owner;
    s.entries.set("a", entry("a", { title: "A", body: "Body" }));
    s.entries.set("b", entry("b", { title: "B" }));
    vi.useFakeTimers();
    return s;
  };
  afterEach(() => void vi.useRealTimers());

  it("leaves out what the person changes while it runs, in the same entry too", () => {
    const s = withEntries();
    const ai = s.writer();
    ai.beginGroup("AI: rewrite", "t1");
    set(ai, "a", { title: "AI" });
    set(s, "b", { title: "Mine" });
    set(s, "a", { body: "Mine too" });
    set(ai, "a", { title: "AI, better" });
    expect(ai.endGroup()).toBe("t1");
    expect(ai.groupChanges()).toEqual([]);
    expect(s.undoStep("t1")).toBe(true);
    expect([s.get("a")!.data, s.get("b")!.data]).toEqual([{ title: "A", body: "Mine too" }, { title: "Mine" }]);
    s.redo();
    expect(s.get("a")!.data).toEqual({ title: "AI, better", body: "Mine too" });
    s.undo();
    // The person's own edits are steps of their own.
    s.undo();
    s.undo();
    expect([s.get("a")!.data, s.get("b")!.data]).toEqual([{ title: "A", body: "Body" }, { title: "B" }]);
    expect(s.canUndo).toBe(false);
  });

  it("two chats at once have a step each", () => {
    const s = withEntries();
    const [one, two] = [s.writer(), s.writer()];
    one.beginGroup("AI: one", "t1");
    two.beginGroup("AI: two", "t2");
    set(one, "a", { title: "One" });
    set(two, "b", { title: "Two" });
    expect(one.groupChanges().map((c) => c.id)).toEqual(["a"]);
    expect([one.endGroup(), two.endGroup()]).toEqual(["t1", "t2"]);
    expect(s.undoStep("t1")).toBe(true);
    expect([s.get("a")!.data.title, s.get("b")!.data.title]).toEqual(["A", "Two"]);
    expect(s.undoStep("t2")).toBe(true);
    expect(s.get("b")!.data.title).toBe("B");
  });

  it("is refused once a later step changed the same entry, or when nothing of it is left", () => {
    const s = withEntries();
    const ai = s.writer();
    ai.beginGroup("AI", "t1");
    set(ai, "a", { title: "AI" });
    ai.endGroup();
    set(s, "a", { title: "Mine" });
    expect(s.undoStep("t1")).toBe(false);
    expect(s.get("a")!.data.title).toBe("Mine");
  });

  it("a turn that outlives its site can send nothing to the next one", async () => {
    core();
    const s = await open();
    const ai = s.writer();
    ai.beginGroup("AI", "t1");
    expect(await s.resetProject()).toBe(true);
    vi.mocked(fetch).mockClear();
    await expect(ai.create("posts", { title: "Lost" })).rejects.toThrow("closed");
    expect(fetch).not.toHaveBeenCalled();
    expect(ai.endGroup()).toBeUndefined();
  });
});

// The chat --------------------------------------------------------------------------------------------

const API: ProviderConfig = { provider: "openai", model: "m", key: "k" };
const agent = (agentId: string): ProviderConfig => ({ provider: "agent", agentId, model: agentId });
const done = (text: string, over: Partial<AssistantTurn> = {}): AssistantTurn => ({ text, toolCalls: [], stop: "end_turn", ...over });
const untilStopped = (signal?: AbortSignal) => new Promise<never>((_, no) => signal?.addEventListener("abort", () => no(new ProviderError("Stopped.", 0, "aborted"))));
function chat(stream: LoopDeps["stream"], over: Partial<LoopDeps> = {}) {
  const s = new Store();
  s.slug = "demo";
  s.user = owner;
  return new ChatRuntime(newThread("demo"), {
    stream,
    config: () => API,
    env: (compensate) => ({ store: s, api: {} as never, listSites: async () => [], compensate }),
    system: () => "system",
    schemaTier: () => "confirm",
    user: () => s.user,
    ready: async () => true,
    beginGroup: () => undefined,
    endGroup: () => undefined,
    hasStep: () => false,
    undoStep: () => false,
    save: () => undefined,
    ...over,
  });
}
const lastText = (req: ProviderRequest) => (req.messages.findLast((m) => m.role === "user") as Extract<ChatMessage, { role: "user" }>).text;

describe("instructions sent while the AI works", () => {
  it("several Steer now in a row all run, in order, once, before what was queued", async () => {
    const seen: string[] = [];
    const rt = chat(async (_c, req, _on, signal) => {
      seen.push(lastText(req));
      return seen.length === 1 ? untilStopped(signal) : done("ok");
    });
    const first = rt.send("Slow");
    await vi.waitFor(() => expect(seen).toEqual(["Slow"]));
    rt.queuePrompt("Queued");
    rt.steerNow("One");
    rt.steerNow("Two");
    rt.steerNow("Three");
    await first;
    await vi.waitFor(() => expect(seen).toEqual(["Slow", "One", "Two", "Three", "Queued"]));
    await vi.waitFor(() => expect(rt.status).toBe("idle"));
    expect(rt.queuedPrompts).toEqual([]);
  });

  it("Stop holds them back without losing any", async () => {
    let calls = 0;
    const rt = chat(async (_c, _r, _on, signal) => (calls++, untilStopped(signal)));
    const first = rt.send("Slow");
    await vi.waitFor(() => expect(calls).toBe(1));
    rt.steerNow("One");
    rt.stop();
    await first;
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toBe(1);
    expect(rt.queuedPrompts.map((q) => q.text)).toEqual(["One"]);
  });

  it("a prompt stopped while its pictures are saved stays in the chat and is known to the next turn", async () => {
    app.desktop = true;
    let saved = () => {};
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((r) => (saved = () => r(new Response(JSON.stringify({ url: "/desktop-api/v1/attachments/t/a.png" })))))));
    const requests: ProviderRequest[] = [];
    const rt = chat(async (_c, req) => (requests.push(structuredClone(req)), done("ok")));
    const picture: Attachment = { kind: "media", id: "ref:1", label: "Shot", reference: true, image: { mediaType: "image/png", data: "AAAA" } };
    const sending = rt.send("Like this picture", [picture]);
    rt.stop();
    saved();
    await sending;
    expect(rt.thread.items.map((i) => (i.kind === "user" || i.kind === "notice" ? i.text : i.kind))).toEqual(["Like this picture", "Stopped."]);
    expect(requests).toEqual([]);
    await rt.send("Go on");
    expect(requests[0]!.messages.map((m) => (m.role === "user" ? m.text : ""))).toEqual([expect.stringContaining("Like this picture"), "Go on"]);
  });

  it("no approval card appears after Stop, and nothing runs", async () => {
    const def = toolNamed("publish_entries")!;
    let prepared = () => {};
    vi.spyOn(def, "prepare").mockImplementation(() => new Promise((r) => (prepared = () => r({ approval: { title: "Publish 1 change", rows: [], action: "Publish" }, scope: { site: "demo" } }))));
    vi.spyOn(def, "allowed").mockReturnValue(true);
    const run = vi.spyOn(def, "run").mockResolvedValue({ output: {}, summary: "Published" });
    const input = Object.fromEntries((def.input_schema.required ?? []).map((k) => [k, ["a"]]));
    const rt = chat(async () => ({ text: "", toolCalls: [{ id: "1", name: "publish_entries", input }], stop: "tool_use" }));
    const sending = rt.send("Publish");
    await vi.waitFor(() => expect(def.prepare).toHaveBeenCalled());
    rt.stop();
    prepared();
    await sending;
    expect(run).not.toHaveBeenCalled();
    expect(rt.pendingApprovals).toEqual([]);
    expect(rt.thread.items.some((i) => i.kind === "tool" && i.approval)).toBe(false);
  });
});

describe("changing the agent in one chat", () => {
  it("the one resumed is told what it missed; its own turns are not repeated", async () => {
    const prompts: [string, string | undefined, string][] = [];
    let n = 0;
    let cfg = agent("claude");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as { prompt: string; resumeSessionId?: string };
        const who = /agents\/(\w+)/.exec(url)![1]!;
        prompts.push([who, body.resumeSessionId, body.prompt]);
        return new Response(`data: ${JSON.stringify({ type: "text", text: `${who} reply ${++n}` })}\n\ndata: ${JSON.stringify({ type: "done", sessionId: `s-${who}` })}\n\n`);
      }),
    );
    const rt = chat(streamLocalAgent, { config: () => cfg });
    await rt.send("First");
    await rt.send("Second");
    expect(prompts[1]).toEqual(["claude", "s-claude", "Second"]);
    cfg = agent("opencode");
    await rt.send("Third");
    expect(prompts[2]![1]).toBeUndefined();
    expect(prompts[2]![2]).toContain("claude reply 2");
    cfg = agent("claude");
    await rt.send("Fourth");
    const [, resumed, told] = prompts[3]!;
    expect(resumed).toBe("s-claude");
    expect(["Third", "opencode reply 3", "Fourth"].every((t) => told.includes(t))).toBe(true);
    expect(told).not.toContain("Second");
  });
});

describe("chats of two projects", () => {
  afterEach(() => {
    app.project = null;
    appStore.slug = null;
    appStore.ready = false;
  });

  it("a running chat stops when the project changes, though the site has the same name, and is saved where it began", async () => {
    app.project = "one";
    appStore.slug = "default";
    appStore.ready = true;
    appStore.user = owner;
    const t = newThread("default");
    const rt = runtimeFor(t);
    let env: ToolEnv | null = null;
    let asked = 0;
    const deps = (rt as unknown as { deps: LoopDeps }).deps;
    const realEnv = deps.env;
    Object.assign(deps, {
      config: () => API,
      system: () => "",
      generateTitle: undefined,
      env: (c: ToolEnv["compensate"]) => (env = realEnv(c)),
      stream: async (_c: unknown, _r: unknown, _on: unknown, signal?: AbortSignal) => (asked++, untilStopped(signal)),
    });
    const sending = rt.send("Rewrite the home page");
    await vi.waitFor(() => expect(asked).toBe(1));
    rt.steerNow("Faster");
    expect(env!.api.content).toBeDefined();

    // The same site name in another project is another site.
    app.project = "two";
    stopRuntimesElsewhere("default");
    expect(() => env!.api.content).toThrow("no longer open");
    await sending;
    await new Promise((r) => setTimeout(r, 10));
    expect(asked).toBe(1);
    expect(rt.status).toBe("idle");
    expect(loadThread(t.id)).toBeNull();
    // Sent again from a leftover view, it never opens its site in the wrong project.
    expect(await deps.ready("default")).toBe(false);
    app.project = "one";
    expect(loadThread(t.id)?.items[0]).toMatchObject({ kind: "user", text: "Rewrite the home page" });
    evictRuntime(t.id);
  });

  it("a chat on the open site goes on; switching sites stops the others", async () => {
    appStore.slug = "default";
    appStore.ready = true;
    const make = (site: string) => {
      const rt = runtimeFor(newThread(site));
      Object.assign((rt as unknown as { deps: LoopDeps }).deps, { config: () => API, system: () => "", ready: async () => true, stream: async (_c: unknown, _r: unknown, _on: unknown, signal?: AbortSignal) => untilStopped(signal) });
      return { rt, sending: rt.send("Go") };
    };
    const here = make("default");
    const there = make("other");
    stopRuntimesElsewhere("default");
    await there.sending;
    expect([here.rt.status, there.rt.status]).toEqual(["running", "idle"]);
    stopRuntimesElsewhere(null);
    await here.sending;
    for (const { rt } of [here, there]) evictRuntime(rt.thread.id);
  });

  it("quitting warns until the last chat is done", async () => {
    app.desktop = true;
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}")));
    const finish: (() => void)[] = [];
    const make = () => chat(() => new Promise((r) => finish.push(() => r(done("ok")))));
    const both = [make().send("One"), make().send("Two")];
    await vi.waitFor(() => expect(finish.length).toBe(2));
    finish[0]!();
    await both[0];
    await vi.waitFor(() => expect(app.busy).toEqual([true, true, true]));
    finish[1]!();
    await both[1];
    await vi.waitFor(() => expect(app.busy).toEqual([true, true, true, false]));
  });
});

// Rewinding -------------------------------------------------------------------------------------------

describe("Rewind chat & files", () => {
  it("leaves chat and files alone when files were edited since, and never forces it", async () => {
    vi.spyOn(workspace, "isWorkspaceAvailable").mockReturnValue(true);
    const revert = vi.spyOn(workspaceApi, "revert").mockRejectedValue(Object.assign(new Error("Edited since: src/pages/index.astro"), { code: "revert_conflict" }));
    const rt = chat(async () => done("Edited", { agentMeta: { sessionId: "s", workspaceChanged: true, prevCommit: "abc", commit: "def" } }), { config: () => agent("claude") });
    await rt.send("Change the hero");
    const sent = rt.thread.items.find((i) => i.kind === "user")!;
    const before = rt.thread.messages.length;
    expect(await rt.rewindToTurn(sent.id, true)).toBeNull();
    expect(revert).toHaveBeenCalledWith("abc", null, false, [], rt.thread.id);
    expect(rt.thread.messages.length).toBe(before);
    expect(rt.thread.items.at(-1)).toMatchObject({ kind: "notice", tone: "error", text: expect.stringMatching(/Files were changed outside this chat after that message.*src\/pages\/index\.astro/) });
  });

  it("tells a CLI agent's turn which chat it is part of", async () => {
    const chats: (string | undefined)[] = [];
    const rt = chat(async (_c, req) => (chats.push(req.agentOptions?.chatId), done("ok")), { config: () => agent("claude") });
    await rt.send("Change the hero");
    expect(chats).toEqual([rt.thread.id]);
  });
});

// Files outside the site ------------------------------------------------------------------------------

describe("files of this computer", () => {
  it("an attached file is allowed alone, not its folder", async () => {
    const options: ProviderRequest["agentOptions"][] = [];
    const rt = chat(async (_c, req) => (options.push(req.agentOptions), done("ok")), { config: () => agent("claude") });
    await rt.send("Read it", [{ kind: "file", id: "f", label: "brief.md", localPath: "/Users/me/Documents/brief.md" }]);
    await rt.send("And this", [{ kind: "file", id: "d", label: "refs", localPath: "/Users/me/refs", mimeType: "inode/directory" }]);
    expect(options[0]!.extraDirs).toEqual(["/Users/me/Documents/brief.md"]);
    expect(options[1]!.extraDirs).toEqual(["/Users/me/Documents/brief.md", "/Users/me/refs"]);
  });

  /** Studio's server: it alone knows where a path leads. */
  const server = (real: string) => {
    const bodies: { path: string; approved: string[]; fullAccess?: boolean }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as (typeof bodies)[number];
        bodies.push(body);
        if (!body.fullAccess && !body.approved.includes(real)) return new Response(JSON.stringify({ error: { code: "approval_required", message: "Outside.", path: real } }), { status: 403 });
        return new Response(JSON.stringify({ path: real, content: "1: text" }));
      }),
    );
    return bodies;
  };
  const read = (path: string, over: Partial<ToolEnv>) => {
    app.desktop = true;
    const s = new Store();
    s.user = owner;
    return runTool("read_local_file", { path }, { store: s, api: {} as never, listSites: async () => [], compensate: () => undefined, ...over }, { schemaTier: "confirm", user: owner, approve: async () => false });
  };

  it("the card names the real path of one that climbs out of the site folder", async () => {
    const bodies = server("/Users/me/private/plan.md");
    const approveAction = vi.fn(async () => true);
    const out = await read("/Users/me/site/../private/plan.md", { approveAction, approvedPaths: () => [] });
    expect(out.ok).toBe(true);
    expect(approveAction).toHaveBeenCalledWith(expect.objectContaining({ rows: [{ label: "File", mono: "/Users/me/private/plan.md" }, { label: "Folder", mono: "/Users/me/private" }], sessionKey: "folder:/Users/me/private" }));
    expect(bodies.map((b) => b.approved)).toEqual([[], ["/Users/me/private/plan.md"]]);
  });

  it("declined, nothing is read; with full access nobody is asked", async () => {
    const bodies = server("/Users/me/plan.md");
    expect((await read("/Users/me/plan.md", { approveAction: async () => false })).ok).toBe(false);
    expect(bodies).toHaveLength(1);
    const approveAction = vi.fn();
    expect((await read("/Users/me/plan.md", { permissionMode: "full", approveAction })).ok).toBe(true);
    expect(approveAction).not.toHaveBeenCalled();
  });

  it("OpenCode's Allow for this chat covers exactly what its card shows", () => {
    const card = (patterns: string[], permission = "bash") => approvalForAsk(new Store(), "OpenCode", "opencode_permission", { permission, patterns });
    const status = card(["git status"]);
    expect(status).toMatchObject({ allowSession: true, rows: [{ mono: "git status" }] });
    expect(card(["git status"]).sessionKey).toBe(status.sessionKey);
    expect(card(["git push --force"]).sessionKey).not.toBe(status.sessionKey);
    expect(card(["/a/*"], "external_directory").sessionKey).not.toBe(card(["/b/*"], "external_directory").sessionKey);
    expect(card([]).allowSession).toBeUndefined();
  });
});

// Words -----------------------------------------------------------------------------------------------

describe("what is shown and saved", () => {
  it("a short saved key does not black out ordinary words; a real one is always hidden", () => {
    const real = ["sk", "local", "0123456789abcdef"].join("-");
    localStorage.setItem(KEYS_KEY, JSON.stringify({ custom: "ollama", openai: real }));
    expect(redact(`Run ollama with ${real}`, [], { patterns: false })).toBe("Run ollama with [redacted]");
  });

  it("a connection lost in the middle of a reply is a network failure, in plain words", async () => {
    const body = () =>
      new ReadableStream<Uint8Array>({
        start: (c) => c.enqueue(new TextEncoder().encode("data: one\n\n")),
        pull: (c) => c.error(new TypeError("network error")),
      });
    const got: string[] = [];
    const err = (await readSse(new Response(body()), (e) => got.push(e.data)).catch((e: unknown) => e)) as ProviderError;
    expect(got).toEqual(["one"]);
    expect(err).toMatchObject({ kind: "network", message: expect.stringContaining("connection dropped") });
    expect(retryDelay(err, 0, [2000])).toBe(2000);
    const stopped = new AbortController();
    const reading = readSse(new Response(body()), () => stopped.abort(), stopped.signal).catch((e: unknown) => e);
    expect(await reading).toMatchObject({ kind: "aborted" });
  });
});
