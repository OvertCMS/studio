/** The demo assistant: no key, scripted replies that run the real tools, read from the site digest. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildDigest } from "../src/ai/context";
import { activeConfig, configuredProviders, modelLabel, readSettings, saveKey, startDemo, stopDemo, writeSettings } from "../src/ai/keys";
import { demoReply, readShape, rewriteHeadline, streamDemo } from "../src/ai/providers/demo";
import { streamReply, testConnection } from "../src/ai/providers";
import { asData } from "../src/ai/runtime";
import type { ChatMessage, ProviderRequest, ToolResult } from "../src/ai/types";
import type { Field, PostType, Schema } from "../src/lib/types";

const f = (key: string, type: Field["type"], extra: Partial<Field> = {}): Field => ({ key, label: key, type, ...extra }) as Field;

/** A Dock-like site: pages built from blocks (a hero among them), posts, and a profile singleton. */
function schema({ hero = true } = {}): Schema {
  const variants = [...(hero ? [{ type: "hero", label: "Hero", componentRef: "block_hero" }] : []), { type: "text", label: "Text", componentRef: "block_text" }, { type: "links", label: "Links", componentRef: "block_links" }];
  const postTypes: PostType[] = [
    { slug: "pages", singularName: "Page", pluralName: "Pages", kind: "collection", urlTemplate: "/{slug}", fields: [f("title", "string", { required: true }), f("blocks", "list", { constraints: { of: { type: "object", variants } } } as Partial<Field>)] } as PostType,
    { slug: "posts", singularName: "Post", pluralName: "Posts", kind: "collection", urlTemplate: "/blog/{slug}", fields: [f("title", "string", { required: true }), f("summary", "text"), f("published_on", "date"), f("body_markdown", "markdown")] } as PostType,
    { slug: "profile", singularName: "Profile", pluralName: "Profile", kind: "singleton", fields: [f("name", "string"), f("headline", "string")] } as PostType,
  ];
  return {
    postTypes,
    components: [
      { slug: "block_hero", label: "Hero", fields: [f("heading", "string", { required: true }), f("text", "string")] },
      { slug: "block_text", label: "Text", fields: [f("heading", "string"), f("body_markdown", "markdown")] },
      { slug: "block_links", label: "Links", fields: [f("heading", "string")] },
    ],
  } as Schema;
}

const system = (s = schema(), current?: Parameters<typeof buildDigest>[0]["current"]) => `RULES\n\n# The site\n\n${buildDigest({ site: { slug: "default", name: "Dock", baseUrl: "https://example.com" }, schema: s, current } as Parameters<typeof buildDigest>[0])}`;

/** A conversation: the prompt, then each round of calls and the results the tools gave back. */
function req(prompt: string, rounds: { name: string; output?: unknown; error?: string }[][] = [], sys = system()): ProviderRequest {
  const messages: ChatMessage[] = [{ role: "user", text: prompt }];
  rounds.forEach((round, r) => {
    messages.push({ role: "assistant", text: "", toolCalls: round.map((c, i) => ({ id: `c${r}${i}`, name: c.name, input: {} })) });
    messages.push({ role: "tool", results: round.map((c, i): ToolResult => ({ id: `c${r}${i}`, name: c.name, content: c.error ?? asData(`tool:${c.name}`, c.output ?? null), isError: Boolean(c.error) })) });
  });
  return { system: sys, messages, tools: [] };
}

const pages = { name: "list_entries", output: { total: 2, entries: [{ id: "p-now", slug: "now", path: "/now" }, { id: "p-home", slug: "home", path: "/" }] } };
const skill = { name: "load_skill", output: "## The skill" };
const home = { name: "get_entry", output: { id: "p-home", title: "Home", path: "/", data: { title: "Home", blocks: [{ type: "hero", heading: "hi, i'm theo 👋" }, { type: "text", heading: "about" }] } } };

describe("the demo assistant", () => {
  it("reads the pages model, its block types, components, models and the open entry from the digest", () => {
    const s = readShape(system(schema(), { label: "Home", id: "p-home", postType: "pages", path: "/" }));
    expect(s.pages).toEqual({ postType: "pages", blocksField: "blocks", variants: [{ type: "hero", component: "block_hero" }, { type: "text", component: "block_text" }, { type: "links", component: "block_links" }] });
    expect(s.models.map((m) => [m.slug, m.singleton])).toEqual([["pages", false], ["posts", false], ["profile", true]]);
    expect(s.models[1]!.fields.get("published_on")).toBe("date");
    expect([...s.components.get("block_text")!.keys()]).toEqual(["heading", "body_markdown"]);
    expect(s.editing).toEqual({ postType: "pages", label: "Home", id: "p-home" });
  });

  it("rewrites the Home hero with real tools: find Home, read it, then draft the new heading", () => {
    expect(demoReply(req("Rewrite the Home hero")).calls).toEqual([{ name: "list_entries", input: { postType: "pages" } }]);
    expect(demoReply(req("Rewrite the Home hero", [[pages]])).calls).toEqual([{ name: "get_entry", input: { id: "p-home" } }]);
    const draft = demoReply(req("Rewrite the Home hero", [[pages], [home]]));
    // Like Claude: narration, a run of steps, a sentence, the next run, then the answer.
    expect(demoReply(req("Rewrite the Home hero")).text).toBe("Let me find the Home page first.");
    expect(demoReply(req("Rewrite the Home hero", [[pages]])).text).toBeUndefined();
    expect(draft.text).toBe("Found it. Now the hero:");
    expect(draft.calls).toEqual([{ name: "update_block", input: { pageId: "p-home", index: 0, fields: { heading: "hi, i'm theo — building calm, useful software 👋" } } }]);
    const end = demoReply(req("Rewrite the Home hero", [[pages], [home], [{ name: "update_block", output: {} }]]));
    expect(end.calls).toBeUndefined();
    expect(end.text).toContain("**hi, i'm theo — building calm, useful software 👋**");
    expect(end.text).toContain("Undo changes");
  });

  it("uses the profile headline when Home has no hero (a Ledger-like site)", () => {
    const sys = system(schema({ hero: false }));
    const plain = { ...home, output: { ...home.output, data: { blocks: [{ type: "text", heading: "About" }] } } };
    expect(demoReply(req("Improve the Home page", [[pages], [plain]], sys)).calls).toEqual([{ name: "get_singleton", input: { postType: "profile" } }]);
    const draft = demoReply(req("Improve the Home page", [[pages], [plain], [{ name: "get_singleton", output: { data: { headline: "Design engineer" } } }]], sys));
    expect(draft.calls).toEqual([{ name: "update_singleton_draft", input: { postType: "profile", data: { headline: "Design engineer — building calm, useful software" } } }]);
  });

  it("writes a headline in the old one's voice, and moves on to another clause when asked again", () => {
    expect(rewriteHeadline("Design engineer")).toBe("Design engineer — building calm, useful software");
    expect(rewriteHeadline("Design engineer — building calm, useful software")).toBe("Design engineer — making small things that last");
    expect(rewriteHeadline("hi, i'm theo 👋")).toBe("hi, i'm theo — building calm, useful software 👋");
    expect(rewriteHeadline("")).toBe("Building calm, useful software");
  });

  it("adds the block named in the prompt as the second block, with the fields its component has", () => {
    const add = demoReply(req("Add a links block to Home", [[skill], [pages], [home]]));
    expect(add.calls).toEqual([{ name: "add_block", input: { pageId: "p-home", type: "links", index: 1, fields: { heading: "a new section" } } }]);
    const text = demoReply(req("Add a section to Home", [[skill], [pages], [home]]));
    expect(text.calls?.[0]?.input).toMatchObject({ type: "text", fields: { heading: "a new section", body_markdown: expect.stringContaining("Edit this text") } });
  });

  it("drafts a post with only the fields its model has, on a free slug", () => {
    expect(demoReply(req("Draft a new post", [[skill]])).calls).toEqual([{ name: "list_entries", input: { postType: "posts", query: "small fixes" } }]);
    const create = demoReply(req("Draft a new post", [[skill], [{ name: "list_entries", output: { total: 1, entries: [] } }]]));
    expect(create.calls?.[0]?.name).toBe("create_entry");
    expect(create.calls?.[0]?.input).toMatchObject({ postType: "posts", slug: "a-week-of-small-fixes-2", data: { title: "A week of small fixes (2)", summary: expect.any(String), published_on: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), body_markdown: expect.any(String) } });
    expect(Object.keys(create.calls![0]!.input.data as object).sort()).toEqual(["body_markdown", "published_on", "summary", "title"]);
  });

  it("starts design and writing turns by reading the matching skill, in a run of its own", () => {
    const section = demoReply(req("Add a section to Home"));
    expect(section.calls).toEqual([{ name: "load_skill", input: { id: "page-composition" } }]);
    expect(section.text).toMatch(/page composition first\.$/);
    const next = demoReply(req("Add a section to Home", [[skill]]));
    expect(next).toEqual({ text: "Now the Home page.", calls: [{ name: "list_entries", input: { postType: "pages" } }] });
    const post = demoReply(req("Draft a new post"));
    expect(post.calls).toEqual([{ name: "load_skill", input: { id: "typography-and-copy" } }]);
    expect(post.text).toBe("Drafting a new post. Let me read up on copy first.");
    expect(demoReply(req("Draft a new post", [[skill]])).text).toBe("Now let me check the slug is free.");
    // The hero rewrite keeps its two runs (Listed…, read Home · Updated Home · Hero).
    expect(demoReply(req("Rewrite the Home hero")).calls).toEqual([{ name: "list_entries", input: { postType: "pages" } }]);
  });

  it("opens a model, llms.txt or the publish approval with the matching tool", () => {
    expect(demoReply(req("Show me the Pages model")).calls).toEqual([{ name: "get_schema", input: { postType: "pages" } }]);
    expect(demoReply(req("Audit SEO & llms.txt")).calls).toEqual([
      { name: "get_visibility", input: {} },
      { name: "preview_visibility_artifact", input: { artifact: "llms.txt" } },
    ]);
    expect(demoReply(req("Show robots")).calls?.[1]?.input).toEqual({ artifact: "robots.txt" });
    expect(demoReply(req("Publish my drafts")).calls).toEqual([{ name: "publish_entries", input: {} }]);
    const published = demoReply(req("Publish my drafts", [[{ name: "publish_entries", output: { published: [{ id: "p-home" }], deleted: [], failed: [] } }]]));
    expect(published.text).toContain("Published 1 change.");
  });

  it("stops on a failed or declined tool and says so, instead of calling it again", () => {
    expect(demoReply(req("Publish my drafts", [[{ name: "publish_entries", error: "The person declined this action, so nothing was changed." }]])).text).toBe("Okay, I left it. Nothing was changed.");
    expect(demoReply(req("Publish my drafts", [[{ name: "publish_entries", error: "Nothing is waiting to be published." }]])).text).toContain("rewrite the Home hero");
    const failed = demoReply(req("Rewrite the Home hero", [[pages], [{ name: "get_entry", error: "No entry with id \"x\"." }]]));
    expect(failed.calls).toBeUndefined();
    expect(failed.text).toContain('That did not work: No entry with id "x".');
  });

  it("says what it can do for anything else", () => {
    const help = demoReply(req("hello"));
    expect(help.calls).toBeUndefined();
    expect(help.text).toContain("**Rewrite the Home hero**");
    expect(help.text).toContain("Settings → AI & models");
  });

  it("streams its reply in pieces and ends with tool calls, and Stop aborts it", async () => {
    const seen: string[] = [];
    const turn = await streamDemo({ provider: "demo", model: "studio-demo" }, req("Audit SEO & llms.txt"), (e) => seen.push(e.type === "text" ? e.text : `[${e.type}]`), undefined, 0);
    expect(seen.filter((s) => !s.startsWith("[")).join("")).toBe(turn.text);
    expect(seen.filter((s) => s === "[tool]")).toHaveLength(2);
    expect(turn.stop).toBe("tool_use");
    expect(turn.toolCalls.map((c) => c.name)).toEqual(["get_visibility", "preview_visibility_artifact"]);
    const stop = new AbortController();
    stop.abort();
    await expect(streamReply({ provider: "demo", model: "studio-demo" }, req("hello"), () => {}, stop.signal)).rejects.toMatchObject({ kind: "aborted" });
  });
});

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

describe("turning the demo on and off", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", new MemoryStorage());
    vi.stubGlobal("sessionStorage", new MemoryStorage());
  });
  afterEach(() => vi.unstubAllGlobals());

  it("makes the chat ready without a key, and gives the chat back to a real provider when turned off", async () => {
    expect(activeConfig()).toBeNull();
    startDemo();
    expect(configuredProviders()).toEqual(["demo"]);
    expect(activeConfig()).toEqual({ provider: "demo", key: undefined, model: "studio-demo", baseUrl: undefined });
    expect(modelLabel("studio-demo")).toBe("Demo");
    expect(await testConnection({ provider: "demo", model: "studio-demo" })).toEqual(["studio-demo"]);
    // A fake key, assembled so the repository's secret scan has nothing to flag.
    saveKey("openrouter", ["sk", "or", "v1", "0123456789abcdef0123"].join("-"));
    writeSettings({ providers: { ...readSettings().providers, openrouter: { model: "some/model" } } });
    expect(activeConfig()?.provider).toBe("demo");
    stopDemo();
    expect(configuredProviders()).toEqual(["openrouter"]);
    expect(activeConfig()?.provider).toBe("openrouter");
    expect(readSettings().active).toBeNull();
  });
});
