/** Desktop local AI agent streaming adapter and Cloud static publish capabilities. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { modelLabel } from "../src/ai/keys";
import { streamLocalAgent } from "../src/ai/providers/agent";
import { ProviderError, type StreamEvent } from "../src/ai/types";
import { resetWorkspacePreview, workspacePreviewState } from "../src/lib/workspace";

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
});
