/** Local AI accounts ask first where API-key models do: the card's words, the click, and its way back. */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { approvalForAsk } from "../src/ai/agentAsks";
import { ChatRuntime, newThread } from "../src/ai/runtime";
import { PermissionOptions, PermissionPill } from "../src/ai/ui/Composer";
import type { StreamEvent, TranscriptItem } from "../src/ai/types";
import { Store, type Entry } from "../src/lib/store";

const entry = (id: string, title: string): Entry => ({ id, postType: "posts", singleton: false, slug: `${id}-slug`, status: "draft", version: 1, data: { title }, synced: { title }, syncedSlug: id, published: null, createdAt: "", updatedAt: "", rev: 0, removed: false });
const store = () => {
  const s = new Store();
  s.entries.set("a", entry("a", "Hello"));
  s.order.set("posts", ["a"]);
  s.schema = { components: [], postTypes: [{ slug: "posts", singularName: "Post", pluralName: "Posts", kind: "collection", displayField: "title", fields: [{ key: "title", label: "Title", type: "string" }] }] } as never;
  return s;
};

afterEach(() => vi.restoreAllMocks());

describe("the card of a local agent's call", () => {
  it("names the entries, by id or slug, and what would happen", () => {
    const publish = approvalForAsk(store(), "Codex", "cms_transition_entry", { postType: "posts", idOrSlug: "a", action: "publish" });
    expect(publish).toMatchObject({ title: "Publish 1 entry", action: "Publish" });
    expect(publish.rows[0]!.label).toBe("Hello");
    expect(approvalForAsk(store(), "Codex", "cms_transition_entry", { postType: "posts", idOrSlug: "a-slug", action: "trash" })).toMatchObject({ danger: true, rows: [{ label: "Hello" }] });
    const batch = approvalForAsk(store(), "Codex", "cms_batch_entries", { postType: "posts", items: [{ op: "create", status: "published", data: { title: "New" } }, { op: "trash", id: "a" }] });
    expect(batch).toMatchObject({ title: "Run 2 changes at once", danger: true });
    expect(batch.rows.map((r) => r.label)).toEqual(["New", "Hello"]);
  });

  it("deletes are dangerous; an unknown tool shows its arguments", () => {
    expect(approvalForAsk(store(), "Codex", "cms_manage_forms", { action: "delete", slug: "contact" })).toMatchObject({ action: "Delete form", danger: true, rows: [{ label: "contact" }, {}] });
    expect(approvalForAsk(store(), "Codex", "cms_manage_schema", { action: "delete_post_type", slug: "posts" }).rows).toEqual([expect.objectContaining({ mono: "posts" }), { label: "1 entry uses it", tone: "danger" }]);
    expect(approvalForAsk(store(), "Codex", "cms_purge_everything", { all: true }).rows[0]!.mono).toBe('{"all":true}');
    expect(approvalForAsk(store(), "OpenCode", "opencode_permission", { permission: "external_directory", patterns: ["/etc/*"] })).toMatchObject({ title: "Let OpenCode work outside the site folder", rows: [{ mono: "/etc/*" }] });
  });

  it("extracts Windows folder and file paths cleanly in approvalForAsk", () => {
    expect(approvalForAsk(store(), "Claude Code", "read_local_file", { path: "C:\\Users\\dev\\brief.md" })).toMatchObject({
      title: "Let Claude Code read a local file",
      rows: [
        { label: "File", mono: "C:\\Users\\dev\\brief.md" },
        { label: "Folder", mono: "C:\\Users\\dev" },
      ],
      sessionKey: "folder:C:\\Users\\dev",
    });

    expect(approvalForAsk(store(), "Claude Code", "read_local_file", { path: "C:\\brief.md" })).toMatchObject({
      rows: [
        { label: "File", mono: "C:\\brief.md" },
        { label: "Folder", mono: "C:\\" },
      ],
      sessionKey: "folder:C:\\",
    });

    expect(approvalForAsk(store(), "Claude Code", "list_local_dir", { path: "C:\\Users\\dev\\" })).toMatchObject({
      title: "Let Claude Code list a local folder",
      rows: [{ label: "Folder", mono: "C:\\Users\\dev" }],
      sessionKey: "folder:C:\\Users\\dev",
    });
  });
});

describe("in the chat", () => {
  const start = (during: (on: (e: StreamEvent) => void, rt: () => ChatRuntime) => Promise<void>) => {
    const s = store();
    const rt: ChatRuntime = new ChatRuntime(newThread("default"), {
      stream: async (_c, _r, on) => {
        await during(on, () => rt);
        return { text: "Done.", toolCalls: [], stop: "end_turn" };
      },
      config: () => ({ provider: "agent", agentId: "codex", model: "codex" }),
      env: () => ({ store: s, api: {} as never, listSites: async () => [], compensate: () => undefined }),
      system: () => "",
      schemaTier: () => "confirm",
      user: () => null,
      ready: async () => true,
      beginGroup: () => undefined,
      endGroup: () => undefined,
      hasStep: () => false,
      undoStep: () => false,
      save: () => undefined,
    });
    return { rt, sent: rt.send("go") };
  };
  const card = (rt: ChatRuntime) => rt.thread.items.find((i): i is Extract<TranscriptItem, { kind: "tool" }> => i.kind === "tool")!;
  const ask = (answer: (yes: boolean, r?: string) => void): StreamEvent => ({ type: "ask", tool: "cms_manage_forms", input: { action: "delete", slug: "contact" }, answer });

  it.each([true, false])("waits for the click and sends it back (%s)", async (yes) => {
    const answer = vi.fn();
    const { rt, sent } = start(async (on, get) => {
      on(ask(answer));
      expect(card(get())).toMatchObject({ status: "awaiting", approval: { title: "Delete a form" } });
      expect(answer).not.toHaveBeenCalled();
      if (yes) get().approve(card(get()).id);
      else get().decline(card(get()).id);
      await vi.waitFor(() => expect(answer).toHaveBeenCalledWith(yes));
    });
    await sent;
    expect(card(rt).status).toBe(yes ? "done" : "cancelled");
  });

  it("an agent that ends or is stopped leaves no card waiting", async () => {
    const answer = vi.fn();
    const { rt, sent } = start(async (on) => on(ask(answer)));
    await sent;
    await vi.waitFor(() => expect(card(rt).status).toBe("cancelled"));
    expect(answer).toHaveBeenCalledWith(false);
  });
});

describe("permission mode copy", () => {
  it("concisely and accurately describes Ask vs Full access runtime gating", () => {
    const pillHtml = renderToStaticMarkup(createElement(PermissionPill));
    expect(pillHtml).toContain("Asks before commands or live changes.");

    const optionsHtml = renderToStaticMarkup(createElement(PermissionOptions, { mode: "ask", onPick: () => {} }));
    expect(optionsHtml).toContain("Asks before commands or live changes.");
    expect(optionsHtml).toContain("Runs locally without asking. Still asks to publish.");
    expect(optionsHtml).not.toContain("runs without approval prompts");
    expect(optionsHtml).not.toContain("Auto-approve actions");
  });
});
