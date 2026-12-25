/**
 * The AI chat's prompts, providers and agents, and the blank starter:
 * - JSON-LD escaping prevents </script> injection in built HTML.
 * - Starter getCollection() follows hasMore + nextCursor past 20 items.
 * - Publish build throws when Core is unreachable; dev fallback sets allowIndexing: false.
 * - Canonical URL normalization matches trailingSlash: "never".
 * - CLI agent prompt reflects MCP vs non-MCP capabilities and preserves Core status on trim.
 * - Auto-title never spawns a second CLI agent.
 * - User reference images reach Anthropic, OpenAI, and Gemini message payloads.
 * - Anthropic adapts max_tokens by model and runtime auto-continues once on max_tokens.
 * - System prompt stays frozen across tool loop steps with prompt caching.
 * - Core status sits before Models in digest, never includes submissions, and Studio load_skill uses <skill source="studio">.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildDigest } from "../src/ai/context";
import { buildAnthropicRequest, toAnthropicMessages } from "../src/ai/providers/anthropic";
import { buildAgentSystem, fitAgentSystem } from "../src/ai/providers/agent";
import { toGeminiContents } from "../src/ai/providers/gemini";
import { toOpenAiMessages } from "../src/ai/providers/openai";
import { appDeps, asStudioSkill, ChatRuntime, MAX_TURNS, newThread } from "../src/ai/runtime";
import { skillTools } from "../src/ai/skills/tool";
import type { ChatMessage, ProviderConfig, ToolImage } from "../src/ai/types";
import type { Schema } from "../src/lib/types";
import { Store } from "../src/lib/store";

const SAMPLE_IMG: ToolImage = { mediaType: "image/jpeg", data: "AAAA" };

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.OVERTCMS_BUILD_MODE;
  delete process.env.OVERTCMS_DELIVERY_URL;
});

describe("Blank starter template cms.ts", () => {
  it("safeJsonLd escapes </script> and angle brackets so descriptions cannot execute code", async () => {
    const mod = await import("../templates/blank/src/lib/cms");
    const serialized = mod.safeJsonLd({
      "@context": "https://schema.org",
      "@type": "WebPage",
      description: 'Hello </script><script>alert("xss")</script>',
    });
    expect(serialized).not.toContain("</script>");
    expect(serialized).toContain("\\u003c/script\\u003e");
    expect(JSON.parse(serialized).description).toBe('Hello </script><script>alert("xss")</script>');
  });

  it("getCollection follows hasMore + nextCursor past 20 items (45 entries across 3 pages)", async () => {
    const pages = [
      { items: Array.from({ length: 20 }, (_, i) => ({ id: `p${i + 1}`, postType: "posts", slug: `post-${i + 1}`, data: { title: `Post ${i + 1}` } })), hasMore: true, nextCursor: "cur_2" },
      { items: Array.from({ length: 20 }, (_, i) => ({ id: `p${i + 21}`, postType: "posts", slug: `post-${i + 21}`, data: { title: `Post ${i + 21}` } })), hasMore: true, nextCursor: "cur_3" },
      { items: Array.from({ length: 5 }, (_, i) => ({ id: `p${i + 41}`, postType: "posts", slug: `post-${i + 41}`, data: { title: `Post ${i + 41}` } })), hasMore: false },
    ];
    let calls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      const u = String(url);
      const idx = u.includes("cursor=cur_3") ? 2 : u.includes("cursor=cur_2") ? 1 : 0;
      calls++;
      return new Response(JSON.stringify(pages[idx]), { status: 200, headers: { "Content-Type": "application/json" } });
    });

    const mod = await import("../templates/blank/src/lib/cms");
    const all = await mod.getCollection("posts");
    expect(calls).toBe(3);
    expect(all).toHaveLength(45);
    expect(all[0]?.slug).toBe("post-1");
    expect(all[44]?.slug).toBe("post-45");
  });

  it("publish build fails loudly when Core is unreachable; dev fallback marks allowIndexing false", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("ECONNREFUSED"));
    vi.resetModules();
    process.env.OVERTCMS_BUILD_MODE = "publish";
    const pubMod = await import("../templates/blank/src/lib/cms");
    await expect(pubMod.getVisibility()).rejects.toThrow(/unreachable during publish build/i);

    vi.resetModules();
    process.env.OVERTCMS_BUILD_MODE = "dev";
    const devMod = await import("../templates/blank/src/lib/cms");
    const fallback = await devMod.getVisibility();
    expect(fallback._fallback).toBe(true);
    expect(fallback.seo?.allowIndexing).toBe(false);
  });

  it("resolveCanonical normalizes root and inner trailing slashes consistently", async () => {
    const mod = await import("../templates/blank/src/lib/cms");
    expect(mod.resolveCanonical("https://acme.com/", "/")).toBe("https://acme.com/");
    expect(mod.resolveCanonical("https://acme.com/", "/blog/post-1/")).toBe("https://acme.com/blog/post-1");
    expect(mod.resolveCanonical("https://acme.com", "pricing/")).toBe("https://acme.com/pricing");
  });
});

describe("Vision attachments, caching, and output budgets", () => {
  const msgs: ChatMessage[] = [{ role: "user", text: "Match this screenshot", images: [SAMPLE_IMG] }];

  it("sends user reference images to Anthropic, OpenAI, and Gemini", () => {
    const aMsgs = toAnthropicMessages(msgs, true);
    expect(Array.isArray(aMsgs[0]?.content)).toBe(true);
    const aBlocks = aMsgs[0]!.content as { type: string; cache_control?: { type: string } }[];
    expect(aBlocks.some((b) => b.type === "image")).toBe(true);
    // Second ephemeral cache breakpoint on the latest user turn.
    expect(aBlocks.at(-1)?.cache_control).toEqual({ type: "ephemeral" });

    const oMsgs = toOpenAiMessages("sys", msgs, undefined, true);
    const oUser = oMsgs[1]!;
    expect(Array.isArray(oUser.content)).toBe(true);
    expect((oUser.content as { type: string }[]).some((p) => p.type === "image_url")).toBe(true);

    const gContents = toGeminiContents(msgs);
    expect(gContents[0]!.parts.some((p) => Boolean(p.inlineData))).toBe(true);
  });

  it("Anthropic defaults to the 128K a Claude 5 model can write and caps legacy 3.5 models", () => {
    const req5 = buildAnthropicRequest({ provider: "anthropic", key: "k", model: "claude-sonnet-5-5" }, { system: "s", messages: msgs, tools: [] });
    expect(JSON.parse(req5.init.body as string).max_tokens).toBe(128000);

    const req35 = buildAnthropicRequest({ provider: "anthropic", key: "k", model: "claude-3-5-haiku-20241022" }, { system: "s", messages: msgs, tools: [] });
    expect(JSON.parse(req35.init.body as string).max_tokens).toBe(8192);
    expect(MAX_TURNS).toBe(48);
  });
});

describe("Runtime freezing, auto-continue, CLI autotitle guard, and Studio skill trust", () => {
  it("appDeps().generateTitle returns null immediately for CLI agent providers without spawning a CLI", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const deps = appDeps();
    const title = await deps.generateTitle?.({ provider: "agent", agentId: "claude", model: "claude-sonnet-5-5" }, "Build site", "Done");
    expect(title).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("runtime freezes system prompt across loop steps and auto-continues once on max_tokens", async () => {
    let sysCalls = 0;
    const seenSystems: string[] = [];
    let streamCalls = 0;
    const cfg: ProviderConfig = { provider: "anthropic", key: "sk-test", model: "claude-sonnet-5-5" };
    const rt = new ChatRuntime(newThread("default"), {
      config: () => cfg,
      system: () => {
        sysCalls++;
        return `SYS-V${sysCalls}`;
      },
      stream: async (_cfg, req) => {
        seenSystems.push(req.system);
        streamCalls++;
        if (streamCalls === 1) {
          return { text: "Partial file...", toolCalls: [], stop: "max_tokens" };
        }
        return { text: "Finished cleanly.", toolCalls: [], stop: "end_turn" };
      },
      env: () => ({ store: new Store(), api: {} as never, listSites: async () => [], compensate: () => {} }),
      schemaTier: () => "auto",
      user: () => ({ id: "u1", email: "a@b.com", role: "owner" }),
      ready: async () => true,
      beginGroup: () => {},
      endGroup: () => undefined,
      hasStep: () => false,
      undoStep: () => false,
      save: () => {},
    });

    await rt.send("Build a landing page");
    expect(sysCalls).toBe(1);
    expect(seenSystems).toEqual(["SYS-V1", "SYS-V1"]);
    expect(streamCalls).toBe(2);
  });

  it("load_skill supports batched ids and marks Studio playbooks for <skill source=\"studio\"> wrapping", async () => {
    const loadSkill = skillTools[0]!;
    const out = await loadSkill.run(
      { store: new Store(), api: {} as never, listSites: async () => [], compensate: () => {} },
      { ids: ["design-direction", "seo-and-aeo"] },
    );
    expect(out.skillSource).toBe("studio");
    expect(String(out.output)).toContain("Design direction");
    expect(String(out.output)).toContain("Search, SEO and AI visibility");
    expect(asStudioSkill(out.output)).toMatch(/^<skill source="studio">\n/);
  });
});

describe("Digest Core status & CLI capabilities", () => {
  it("places Core status before Models and never leaks form submissions", () => {
    const schema = {
      postTypes: [{ slug: "posts", singularName: "Post", pluralName: "Posts", kind: "collection", displayField: "title", fields: [{ key: "title", label: "Title", type: "string" }] }],
      components: [],
    } as unknown as Schema;
    const digest = buildDigest({
      site: { slug: "acme", name: "Acme", baseUrl: "https://acme.com", locales: ["en"], defaultLocale: "en" },
      schema,
      status: {
        visibility: { seo: { allowIndexing: true, titleTemplate: "%s | Acme" } },
        forms: [{ slug: "contact", status: "active", fields: [{ key: "email", required: true }, { key: "message", required: true }], total: 7 }],
        counts: [{ slug: "posts", published: 3, drafts: 1 }],
        media: { images: 4, missingAlt: 1 },
        siteState: "blank-starter",
      },
    });
    expect(digest.indexOf("## Core status")).toBeGreaterThan(-1);
    expect(digest.indexOf("## Core status")).toBeLessThan(digest.indexOf("## Models"));
    expect(digest).toContain("contact (active; email*, message*; 7 sent)");
    expect(digest).toContain("blank starter, not designed yet");
  });

  it("buildAgentSystem reflects non-MCP CLIs and fitAgentSystem preserves Core status when trimming", () => {
    const agySys = buildAgentSystem("BASE", "antigravity");
    expect(agySys).toContain("site code edits only");
    expect(agySys).not.toContain("OVERTCMS_API_KEY");

    const hugeModels = Array.from({ length: 400 }, (_, i) => `model_${i} "Model ${i}"\n title* — Long instruction for model ${i}`).join("\n");
    const base = `RULES\n\n# The site\n\nSite "Acme"\n\n## Core status\nAddress: https://acme.com\n\n## Models (400)\n${hugeModels}\n\n## Codebase\nEditable files (2): src/styles/tokens.css, src/pages/index.astro`;
    const fitted = fitAgentSystem("PREAMBLE", base, 4000);
    expect(fitted.length).toBeLessThanOrEqual(4000);
    expect(fitted).toContain("## Core status");
    expect(fitted).toContain("## Codebase");
  });
});
