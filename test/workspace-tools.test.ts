import { afterEach, describe, expect, it, vi } from "vitest";
import { runTool, toolsFor, type ToolEnv } from "../src/ai/tools";
import { Store, store } from "../src/lib/store";
import { workspacePreviewState } from "../src/lib/workspace";
import type { User } from "../src/lib/types";

const owner: User = { id: "u-owner", email: "owner@example.com", role: "owner" };

afterEach(() => {
  store.config = {};
  vi.restoreAllMocks();
});

describe("workspace code, build & web_fetch tools", () => {
  it("exposes all 9 workspace/web tools when workspaceEnabled is true", () => {
    store.config = { workspaceEnabled: true };
    const names = toolsFor(owner, store).map((t) => t.name);
    for (const n of ["list_files", "read_file", "search_files", "get_build_status", "web_fetch", "write_file", "edit_file", "delete_file", "build_preview"]) {
      expect(names).toContain(n);
    }
  });

  it("edits a file with Undo compensation and refreshes preview revision on build_preview", async () => {
    store.config = { workspaceEnabled: true };
    const undoFns: Array<() => Promise<void>> = [];
    const env: ToolEnv = {
      store: new Store(),
      api: {} as ToolEnv["api"],
      listSites: async () => [],
      compensate: (_label, fn) => undoFns.push(fn),
    };

    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/workspace-api/v1/file" && init?.method === "PATCH") {
        return new Response(JSON.stringify({ path: "src/site.config.ts", bytes: 420, replacements: 1, commit: "abcdef2", prevCommit: "abcdef1" }), { status: 200 });
      }
      if (url === "/workspace-api/v1/build" && init?.method === "POST") {
        return new Response(JSON.stringify({ ok: true, mode: "preview", previewUrl: "http://localhost:4321", durationMs: 1200 }), { status: 200 });
      }
      if (url === "/workspace-api/v1/revert" && init?.method === "POST") {
        return new Response(JSON.stringify({ initialized: true, hasPreview: true }), { status: 200 });
      }
      if (url === "/workspace-api/v1/web-fetch" && init?.method === "POST") {
        return new Response(JSON.stringify({ url: "https://example.com", status: 200, contentType: "text/html", title: "Example", description: "", text: "Hello world", truncated: false }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    });

    const editRes = await runTool("edit_file", { path: "src/site.config.ts", target: "Benji Taylor", replacement: "" }, env, {
      schemaTier: "confirm",
      user: owner,
      approve: async () => true,
    });
    expect(editRes.ok).toBe(true);
    expect(undoFns).toHaveLength(1);

    const beforeRev = workspacePreviewState().revision;
    const buildRes = await runTool("build_preview", {}, env, {
      schemaTier: "confirm",
      user: owner,
      approve: async () => true,
    });
    expect(buildRes.ok).toBe(true);
    expect(workspacePreviewState().revision).toBe(beforeRev + 1);
    expect(workspacePreviewState().previewUrl).toBe("http://localhost:4321");

    const webRes = await runTool("web_fetch", { url: "https://example.com" }, env, {
      schemaTier: "confirm",
      user: owner,
      approve: async () => true,
    });
    expect(webRes.ok).toBe(true);

    // Running compensation sends both prevCommit and afterCommit so later user edits are preserved (B2)
    await undoFns[0]!();
    expect(fetchMock).toHaveBeenCalledWith(
      "/workspace-api/v1/revert",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ commit: "abcdef1", afterCommit: "abcdef2" }) }),
    );
  });

  it("notes the chat on every file change and its undo, on this computer", async () => {
    store.config = { workspaceEnabled: true };
    const undoFns: Array<() => Promise<void>> = [];
    const env: ToolEnv = { store: new Store(), api: {} as ToolEnv["api"], listSites: async () => [], compensate: (_label, fn) => undoFns.push(fn), chatId: "chat-1" };
    const sent: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (/\/(file|revert)\b/.test(String(input))) sent.push(`${init?.method} ${(init?.headers as Record<string, string>)["X-OvertCMS-Chat"]}`);
      return new Response(JSON.stringify({ path: "src/a.astro", bytes: 1, commit: "abcdef2", prevCommit: "abcdef1" }), { status: 200 });
    });
    const how = { schemaTier: "confirm" as const, user: owner, approve: async () => true };
    await runTool("write_file", { path: "src/a.astro", content: "a" }, env, how);
    await runTool("edit_file", { path: "src/a.astro", target: "a", replacement: "b" }, env, how);
    await runTool("edit_file", { path: "src/a.astro", edits: [{ target: "a", replacement: "b" }] }, env, how);
    await runTool("delete_file", { path: "src/a.astro" }, env, how);
    for (const undo of undoFns) await undo();
    expect(sent).toEqual(["PUT", "PATCH", "PATCH", "DELETE", "POST", "POST", "POST", "POST"].map((m) => `${m} chat-1`));
  });
});
