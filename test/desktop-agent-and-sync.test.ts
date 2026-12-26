/** Desktop local AI agent streaming adapter and Cloud static publish capabilities. */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const desktopMock = vi.hoisted(() => ({ cloud: null as { apiUrl: string; appUrl: string } | null }));
vi.mock("../src/desktop/desktop", async (orig) => ({
  ...(await orig<object>()),
  desktopInfo: () => (desktopMock.cloud ? { cloud: desktopMock.cloud } : null),
}));
vi.mock("react", async (orig) => ({
  ...(await orig<object>()),
  useSyncExternalStore: (_sub: unknown, get: () => unknown) => get(),
}));
vi.mock("react-dom", async (orig) => ({
  ...(await orig<object>()),
  createPortal: (node: unknown) => node,
}));
import { executeCloudSyncRun, ReviewStep } from "../src/desktop/CloudSync";
import { CloudApiError } from "../src/lib/cloud";
import { getSyncStatus, type SyncCheck } from "../src/lib/sync/engine";
import { parsePortableNDJSON, planContentSync } from "../src/lib/sync/contentPlan";
import { planSync } from "../src/lib/sync/plan";
import { modelLabel, thinkingLevelsForModel } from "../src/ai/keys";
import { cleanProviderError } from "../src/ai/providers";
import { streamLocalAgent } from "../src/ai/providers/agent";
import { buildAnthropicRequest } from "../src/ai/providers/anthropic";
import { buildGeminiRequest } from "../src/ai/providers/gemini";
import { buildOpenAiRequest } from "../src/ai/providers/openai";
import { ProviderError, type StreamEvent, type Thread } from "../src/ai/types";
import { ChatRuntime, type LoopDeps } from "../src/ai/runtime";
import { markWorkspaceCodeDirty, resetWorkspacePreview, workspacePreviewState } from "../src/lib/workspace";
import { store, type Entry } from "../src/lib/store";
import { isLocalDocPath } from "../src/lib/workspaceRules";

function sseResponse(events: unknown[], status = 200): Response {
  const payload = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(payload));
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { "Content-Type": "text/event-stream" },
  });
}

describe("Desktop local AI agent adapter", () => {
  beforeEach(() => {
    resetWorkspacePreview();
  });

  afterEach(() => {
    store.config.workspaceEnabled = undefined;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("maps local agent ids to friendly model labels", () => {
    expect(modelLabel("claude")).toBe("Claude Code");
    expect(modelLabel("codex")).toBe("Codex");
    expect(modelLabel("gemini")).toBe("Gemini CLI");
    expect(modelLabel("opencode")).toBe("OpenCode");
  });

  it("streams text and tool events and marks workspace dirty on edits", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      sseResponse([
        { type: "tool", id: "t1", name: "Edit" },
        { type: "text", text: "Updated " },
        { type: "text", text: "the hero." },
        { type: "done", workspaceChanged: true },
      ]),
    );
    vi.stubGlobal("fetch", fetchMock);
    // The app says so when the site's code is on this computer, as it is for an agent that edits it.
    store.config.workspaceEnabled = true;

    const seen: StreamEvent[] = [];
    const turn = await streamLocalAgent(
      { provider: "agent", model: "claude" },
      { system: "Site context", messages: [{ role: "user", text: "Update hero" }], tools: [] },
      (e) => seen.push(e),
    );

    expect(fetchMock.mock.calls[0]?.[0]).toBe("/desktop-api/v1/agents/claude/chat");
    expect(fetchMock.mock.calls[1]?.[0]).toBe("/workspace-api/v1/build");
    expect(turn.text).toBe("Updated the hero.");
    expect(turn.stop).toBe("end_turn");
    expect(seen).toEqual([
      { type: "tool", id: "t1", name: "Edit" },
      { type: "text", text: "Updated " },
      { type: "text", text: "the hero." },
    ]);
    expect(workspacePreviewState().hasUnpublishedCode).toBe(true);
  });

  it("throws ProviderError when the agent emits an error event without text", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(sseResponse([{ type: "error", message: "Not signed in" }])));
    await expect(
      streamLocalAgent(
        { provider: "agent", model: "codex" },
        { system: "", messages: [{ role: "user", text: "Hi" }], tools: [] },
        () => undefined,
      ),
    ).rejects.toBeInstanceOf(ProviderError);
  });

  it("forwards selected model and thinkingLevel to local CLI chat endpoint", async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse([{ type: "text", text: "Done." }, { type: "done", workspaceChanged: false }]));
    vi.stubGlobal("fetch", fetchMock);

    await streamLocalAgent(
      { provider: "agent", agentId: "opencode", model: "opencode/claude-sonnet-5-5", thinkingLevel: "high" },
      { system: "Rules", messages: [{ role: "user", text: "Refine copy" }], tools: [] },
      () => undefined,
    );

    expect(fetchMock.mock.calls[0]?.[0]).toBe("/desktop-api/v1/agents/opencode/chat");
    const sent = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body ?? "{}"));
    expect(sent.model).toBe("opencode/claude-sonnet-5-5");
    expect(sent.thinkingLevel).toBe("high");
    expect(Array.isArray(sent.skills)).toBe(true);
    const skillIds = (sent.skills as Array<{ id: string }>).map((s) => s.id);
    expect(skillIds).toContain("seo-and-aeo");
    expect(skillIds).toContain("web-performance");
    expect(skillIds).toContain("headless-forms");
    expect(skillIds).toContain("motion-and-interaction");
    expect(skillIds).toContain("overtcms-core-architecture");
  });

  it("infers thinking levels and attaches provider thinking parameters when configured", () => {
    expect(thinkingLevelsForModel("anthropic", "claude-sonnet-5-5")).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(thinkingLevelsForModel("openai", "gpt-5.3-codex")).toEqual(["low", "medium", "high", "xhigh"]);
    expect(thinkingLevelsForModel("gemini", "gemini-3.1-pro")).toEqual(["low", "medium", "high"]);
    expect(thinkingLevelsForModel("demo", "studio-demo")).toEqual([]);

    const ant = JSON.parse(
      String(
        buildAnthropicRequest(
          { provider: "anthropic", key: "sk-ant-test", model: "claude-sonnet-5-5", thinkingLevel: "high" },
          { system: "sys", messages: [{ role: "user", text: "hi" }], tools: [] },
        ).init.body,
      ),
    );
    expect(ant.thinking).toEqual({ type: "adaptive" });
    expect(ant.output_config).toEqual({ effort: "high" });

    const antLegacy = JSON.parse(
      String(
        buildAnthropicRequest(
          { provider: "anthropic", key: "sk-ant-test", model: "claude-sonnet-4-5", thinkingLevel: "high" },
          { system: "sys", messages: [{ role: "user", text: "hi" }], tools: [] },
        ).init.body,
      ),
    );
    expect(antLegacy.thinking).toEqual({ type: "enabled", budget_tokens: 24000 });
    expect(antLegacy.max_tokens).toBeGreaterThan(24000);

    const oai = JSON.parse(
      String(
        buildOpenAiRequest(
          { provider: "openai", key: "sk-test", model: "gpt-5.4", thinkingLevel: "medium" },
          { system: "sys", messages: [{ role: "user", text: "hi" }], tools: [] },
        ).init.body,
      ),
    );
    expect(oai.reasoning_effort).toBe("medium");

    const gem = JSON.parse(
      String(
        buildGeminiRequest(
          { provider: "gemini", key: "AIza-test", model: "gemini-3.1-pro", thinkingLevel: "low" },
          { system: "sys", messages: [{ role: "user", text: "hi" }], tools: [] },
        ).init.body,
      ),
    );
    expect(gem.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "low" });
  });

  it("keeps the newest user message whole when long history is trimmed for CLI agents", async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse([{ type: "text", text: "ok" }, { type: "done", workspaceChanged: false }]));
    vi.stubGlobal("fetch", fetchMock);

    const oldMessage = "OLD_CONTEXT ".repeat(4000);
    const newestMessage = "FINAL_LATEST_REQUEST_KEEP_ME";
    await streamLocalAgent(
      { provider: "agent", agentId: "antigravity", model: "antigravity" },
      {
        system: "sys",
        messages: [
          { role: "user", text: oldMessage },
          { role: "assistant", text: "Old reply", toolCalls: [] },
          { role: "user", text: newestMessage },
        ],
        tools: [],
      },
      () => undefined,
    );

    const sent = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body ?? "{}"));
    expect(sent.prompt).toContain(newestMessage);
    expect(sent.prompt).toContain("Earlier messages in this conversation were trimmed");
    expect(sent.prompt).not.toContain("OLD_CONTEXT");
  });

  it("surfaces a visible error notice even when partial text arrived before an error event", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        sseResponse([
          { type: "text", text: "Working on it..." },
          { type: "error", message: "Timed out waiting for response" },
        ]),
      ),
    );
    const events: string[] = [];
    const turn = await streamLocalAgent(
      { provider: "agent", agentId: "claude", model: "claude" },
      { system: "sys", messages: [{ role: "user", text: "hi" }], tools: [] },
      (e: StreamEvent) => {
        if (e.type === "text") events.push(e.text);
      },
    );
    expect(turn.text).toContain("Working on it...");
    expect(turn.text).toContain("Timed out waiting for response");
    expect(events.join("")).toContain("Timed out waiting for response");
  });

  it("preserves agentMeta through cleanProviderError on failed and stopped CLI turns", () => {
    const raw = new ProviderError("CLI crashed", 502, "bad") as ProviderError & { agentMeta?: unknown };
    raw.agentMeta = { workspaceChanged: true, prevCommit: "aaa111", commit: "bbb222" };
    const cleaned = cleanProviderError(raw, { provider: "agent", agentId: "claude", model: "claude" }) as ProviderError & { agentMeta?: unknown };
    expect(cleaned.agentMeta).toEqual({ workspaceChanged: true, prevCommit: "aaa111", commit: "bbb222" });

    const ac = new AbortController();
    ac.abort();
    const aborted = cleanProviderError(raw, { provider: "agent", agentId: "claude", model: "claude" }, ac.signal) as ProviderError & { agentMeta?: unknown };
    expect(aborted.kind).toBe("aborted");
    expect(aborted.agentMeta).toEqual({ workspaceChanged: true, prevCommit: "aaa111", commit: "bbb222" });
  });

  it("does not mark unpublished site design changes when a CLI or tool only writes local Markdown docs", async () => {
    expect(isLocalDocPath("site-ideas.md")).toBe(true);
    expect(isLocalDocPath("docs/site-ideas.md")).toBe(true);
    expect(isLocalDocPath("src/docs/calendar.md")).toBe(true);
    expect(isLocalDocPath("src/pages/index.astro")).toBe(false);

    markWorkspaceCodeDirty({ add: "docs/site-ideas.md" });
    expect(workspacePreviewState().hasUnpublishedCode).toBe(false);
    expect(workspacePreviewState().files).toContain("docs/site-ideas.md");

    const fetchMock = vi.fn().mockResolvedValue(
      sseResponse([
        { type: "tool", id: "c1", name: "write", input: { path: "docs/site-ideas.md" } },
        { type: "tool_done", id: "c1", isError: false },
        { type: "text", text: "Created docs/site-ideas.md." },
        { type: "done", workspaceChanged: true, siteCodeChanged: false, changedDocs: ["docs/site-ideas.md"], prevCommit: "aaa111", commit: "bbb222" },
      ]),
    );
    vi.stubGlobal("fetch", fetchMock);

    const turn = await streamLocalAgent(
      { provider: "agent", agentId: "opencode", model: "opencode/claude-sonnet-5-5" },
      { system: "Rules", messages: [{ role: "user", text: "Create site ideas doc" }], tools: [] },
      () => undefined,
    );
    expect(turn.agentMeta?.siteCodeChanged).toBe(false);
    expect(turn.agentMeta?.changedDocs).toEqual(["docs/site-ideas.md"]);
    expect(workspacePreviewState().hasUnpublishedCode).toBe(false);
    // Should NOT trigger a static site build when only a local .md doc changed.
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Editing actual Astro site code DOES flip hasUnpublishedCode.
    markWorkspaceCodeDirty({ edited: "src/pages/index.astro" });
    expect(workspacePreviewState().hasUnpublishedCode).toBe(true);
  });

  it("splits CLI assistant prose cleanly around tool calls and updates tool input + completion", async () => {
    const thread: Thread = {
      id: "t-cli-stream",
      site: "default",
      title: "New chat",
      createdAt: 1,
      updatedAt: 1,
      messages: [],
      items: [],
      tabs: [],
      activeTab: null,
    };
    const deps: LoopDeps = {
      config: () => ({ provider: "agent", agentId: "claude", model: "claude" }),
      stream: async (_cfg, _req, onEvent) => {
        onEvent({ type: "text", text: "Let me write that plan." });
        onEvent({ type: "tool", id: "tu1", name: "Write" });
        onEvent({ type: "tool", id: "tu1", name: "Write", input: { path: "docs/site-ideas.md" } });
        onEvent({ type: "toolDone", id: "tu1", isError: false });
        onEvent({ type: "text", text: "Saved to docs/site-ideas.md." });
        return {
          text: "Let me write that plan.Saved to docs/site-ideas.md.",
          toolCalls: [],
          stop: "end_turn",
          agentMeta: { workspaceChanged: true, siteCodeChanged: false, changedDocs: ["docs/site-ideas.md"] },
        };
      },
      env: () => ({ store: { groupChanges: () => [] } }) as unknown as ReturnType<LoopDeps["env"]>,
      system: () => "sys",
      schemaTier: () => "confirm",
      user: () => null,
      ready: async () => true,
      beginGroup: () => undefined,
      endGroup: () => undefined,
      hasStep: () => false,
      undoStep: () => false,
      save: () => undefined,
    };

    const rt = new ChatRuntime(thread, deps);
    await rt.send("Create site ideas doc");
    const kinds = rt.thread.items.map((i) => i.kind);
    expect(kinds).toEqual(["user", "assistant", "tool", "assistant"]);
    const first = rt.thread.items[1]!;
    const tool = rt.thread.items[2]!;
    const second = rt.thread.items[3]!;
    expect(first.kind === "assistant" && first.text).toBe("Let me write that plan.");
    expect(tool.kind === "tool" && tool.status).toBe("done");
    expect(tool.kind === "tool" && tool.input).toEqual({ path: "docs/site-ideas.md" });
    expect(second.kind === "assistant" && second.text).toBe("Saved to docs/site-ideas.md.");
    expect(rt.thread.tabs.some((t) => t.kind === "document" && t.path === "docs/site-ideas.md")).toBe(true);
  });
});

describe("CloudSync offline and store-flush handling", () => {
  const mkSyncCheck = (): SyncCheck => {
    const empty = parsePortableNDJSON("");
    return {
      site: "shop",
      link: { version: 1, projectId: "p1", projectName: "Mine", siteSlug: "live", siteName: "Live", linkedAt: "", base: {} },
      here: {},
      cloud: {},
      snapshot: "s".repeat(16),
      plan: planSync({}, {}, {}),
      caps: { workspaceRawUpload: true, mediaSync: false, staticPublish: true, siteEnvVars: false },
      localContent: empty,
      cloudContent: empty,
      localContentRaw: "",
      contentPlan: planContentSync(empty, empty, {}),
    };
  };

  const mkEntry = (overrides: Partial<Entry> = {}): Entry => ({
    id: "e1",
    postType: "pages",
    singleton: false,
    slug: "home",
    status: "published",
    version: 1,
    data: { title: "Edited" },
    synced: { title: "Hi" },
    syncedSlug: "home",
    published: { title: "Hi" },
    createdAt: "",
    updatedAt: "",
    rev: 1,
    removed: false,
    ...overrides,
  });

  beforeEach(() => {
    desktopMock.cloud = { apiUrl: "https://cloud.example", appUrl: "https://app.example" };
    vi.stubGlobal("HTMLElement", class {});
    vi.stubGlobal("document", { activeElement: null, querySelector: () => null });
  });

  afterEach(() => {
    desktopMock.cloud = null;
    store.entries.clear();
    store.errors.clear();
    store.slug = null;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("marks sync status offline when onRun catches an offline error", async () => {
    const outcome = await executeCloudSyncRun(mkSyncCheck(), async () => {
      throw new CloudApiError("Can't reach OvertCMS Cloud right now.", 502, "upstream_unreachable");
    });
    expect(outcome).toEqual({ ok: false, error: "You're offline. Check your connection and try again." });
    expect(getSyncStatus().phase).toBe("offline");
  });

  it("flushes store before running sync and blocks cleanly on unsaved errors or deferred deletions", async () => {
    store.slug = "shop";
    store.entries.set("e1", mkEntry());
    store.errors.set("e1", { message: "Title is required." });
    const flushSpy = vi.spyOn(store, "flush").mockResolvedValue(false);
    const runSpy = vi.fn();

    const unsavedOutcome = await executeCloudSyncRun(mkSyncCheck(), runSpy);
    expect(flushSpy).toHaveBeenCalledTimes(1);
    expect(runSpy).not.toHaveBeenCalled();
    expect(unsavedOutcome.ok).toBe(false);
    if (!unsavedOutcome.ok) expect(unsavedOutcome.error).toMatch(/Title is required/);

    const reviewHtmlUnsaved = renderToStaticMarkup(
      createElement(ReviewStep, {
        check: mkSyncCheck(),
        onClose: () => undefined,
        onUnlink: async () => undefined,
        onRun: async () => undefined,
      }),
    );
    expect(reviewHtmlUnsaved).toContain("data-cloud-sync-blocked");
    expect(reviewHtmlUnsaved).toContain("Title is required.");

    store.errors.clear();
    store.entries.set("e1", mkEntry({ data: { title: "Hi" }, synced: { title: "Hi" }, removed: true }));
    flushSpy.mockResolvedValue(true);
    const removedOutcome = await executeCloudSyncRun(mkSyncCheck(), runSpy);
    expect(runSpy).not.toHaveBeenCalled();
    expect(removedOutcome.ok).toBe(false);
    if (!removedOutcome.ok) expect(removedOutcome.error).toMatch(/waiting to be trashed/i);

    const reviewHtmlRemoved = renderToStaticMarkup(
      createElement(ReviewStep, {
        check: mkSyncCheck(),
        onClose: () => undefined,
        onUnlink: async () => undefined,
        onRun: async () => undefined,
      }),
    );
    expect(reviewHtmlRemoved).toContain("data-cloud-sync-blocked");
    expect(reviewHtmlRemoved).toContain("waiting to be trashed");
  });
});
