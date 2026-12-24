/**
 * DeepSeek, a first-class provider on the OpenAI-compatible path: its entry; its requests (base
 * URL, bearer key, max_tokens held to its limit, nothing it refuses); its reasoning, never in the
 * reply, kept with the turn and sent back only when the request carries tools; its own finish
 * reasons; listing models and failures, with fetch mocked. OpenAI, OpenRouter and custom servers
 * stay as they were.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activeConfig, configuredProviders, isProviderId, PROVIDERS, providerInfo, redact, saveKey, setProviderSettings } from "../src/ai/keys";
import { listModels, streamReply, testConnection } from "../src/ai/providers";
import { buildOpenAiRequest, DEEPSEEK_MAX_TOKENS, DEEPSEEK_URL, OpenAiParser, reasoningOf } from "../src/ai/providers/openai";
import { SseDecoder, type SseEvent } from "../src/ai/providers/sse";
import type { ChatMessage, ProviderConfig, ProviderRequest, StreamEvent } from "../src/ai/types";

// A fake key, assembled so the repository's secret scan has nothing to flag.
const DS = ["sk", "0123456789abcdef0123456789abcdef"].join("-");
const CFG: ProviderConfig = { provider: "deepseek", key: DS, model: "deepseek-flash" };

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

afterEach(() => vi.unstubAllGlobals());

const sse = (events: { data: unknown }[], comments = false) => events.map((e) => `${comments ? ": keep-alive\n\n" : ""}data: ${typeof e.data === "string" ? e.data : JSON.stringify(e.data)}\n\n`).join("");

function decode(text: string, step: number): SseEvent[] {
  const d = new SseDecoder();
  const out: SseEvent[] = [];
  for (let i = 0; i < text.length; i += step) out.push(...d.push(text.slice(i, i + step)));
  out.push(...d.end());
  return out;
}

/** A streamed response whose body arrives in small pieces. */
function streamed(text: string, step = 7): Response {
  const enc = new TextEncoder();
  const body = new ReadableStream({
    start(c) {
      for (let i = 0; i < text.length; i += step) c.enqueue(enc.encode(text.slice(i, i + step)));
      c.close();
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** A Chat Completions chunk as DeepSeek streams it. */
const chunk = (delta: unknown, finish: string | null = null, usage: unknown = null) => ({ data: { id: "x", object: "chat.completion.chunk", model: "deepseek-flash", choices: [{ index: 0, delta, logprobs: null, finish_reason: finish }], usage } });

const tool = { name: "update_block", description: "Changes a block.", input_schema: { type: "object", properties: { pageId: { type: "string" } }, required: ["pageId"], additionalProperties: false } };
const req: ProviderRequest = { system: "You are Studio's assistant.", messages: [{ role: "user", text: "Rewrite the hero" }], tools: [tool] };

/** A thinking reply that calls a tool, as DeepSeek streams it: reasoning first, then the answer. */
const thinkingReply = sse(
  [
    chunk({ role: "assistant", content: null, reasoning_content: "" }),
    chunk({ content: null, reasoning_content: "The user wants " }),
    chunk({ content: null, reasoning_content: "the hero rewritten." }),
    chunk({ content: "On " }),
    chunk({ content: "it." }),
    chunk({ tool_calls: [{ index: 0, id: "call_00_a", type: "function", function: { name: "update_block", arguments: "" } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: '{"pageId":' } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: '"p1"}' } }] }),
    chunk({ content: "" }, "tool_calls", { prompt_tokens: 9, completion_tokens: 12, total_tokens: 21 }),
    { data: "[DONE]" },
  ],
  true,
);

describe("DeepSeek: the provider entry", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", new MemoryStorage());
    vi.stubGlobal("sessionStorage", new MemoryStorage());
  });

  it("is listed with DeepSeek's name, its general model, its models list and where to get a key", () => {
    expect(isProviderId("deepseek")).toBe(true);
    expect(providerInfo("deepseek")).toMatchObject({ label: "DeepSeek", keyRequired: true, defaultModel: "deepseek-flash", listsModels: true, keyUrl: "https://platform.deepseek.com/api_keys" });
    expect(providerInfo("deepseek").suggestions).toEqual(["deepseek-flash", "deepseek-v4-pro"]);
    expect(PROVIDERS.map((p) => p.id)).toEqual(["anthropic", "openai", "gemini", "deepseek", "openrouter", "custom", "demo"]);
    // The key link opens DeepSeek's own platform, over HTTPS.
    expect(new URL(providerInfo("deepseek").keyUrl!).origin).toBe("https://platform.deepseek.com");
  });

  it("is ready once its key is saved, with deepseek-flash until another model is chosen", () => {
    expect(configuredProviders()).toEqual([]);
    saveKey("deepseek", DS);
    expect(configuredProviders()).toEqual(["deepseek"]);
    expect(activeConfig()).toEqual({ provider: "deepseek", key: DS, model: "deepseek-flash", baseUrl: undefined });
    setProviderSettings("deepseek", { model: "deepseek-v4-pro" });
    expect(activeConfig()?.model).toBe("deepseek-v4-pro");
  });

  it("a DeepSeek key is redacted, saved or not", () => {
    expect(redact(`401: key ${DS} refused`, [], { patterns: true })).not.toContain(DS);
    saveKey("deepseek", DS);
    expect(redact(`key ${DS}`, [], { patterns: false })).toBe("key [redacted]");
  });
});

describe("DeepSeek: requests", () => {
  it("posts to api.deepseek.com/chat/completions, streamed, with the key as a bearer token and the tools as functions", () => {
    const { url, init } = buildOpenAiRequest(CFG, req);
    expect(url).toBe(`${DEEPSEEK_URL}/chat/completions`);
    expect(url).toBe("https://api.deepseek.com/chat/completions");
    // Exactly the headers DeepSeek's CORS preflight allows: authorization and content-type.
    expect(init.headers).toEqual({ "content-type": "application/json", authorization: `Bearer ${DS}` });
    const body = JSON.parse(init.body as string);
    expect(body).toMatchObject({ model: "deepseek-flash", stream: true });
    expect(body.messages[0]).toEqual({ role: "system", content: req.system });
    expect(body.tools).toEqual([{ type: "function", function: { name: "update_block", description: tool.description, parameters: tool.input_schema } }]);
  });

  it("sends nothing DeepSeek refuses or ignores: no tool_choice, stream_options, sampling or thinking switches", () => {
    const body = JSON.parse(buildOpenAiRequest(CFG, req).init.body as string);
    for (const k of ["tool_choice", "stream_options", "temperature", "top_p", "presence_penalty", "frequency_penalty", "thinking", "reasoning_effort", "max_tokens"]) expect(body, k).not.toHaveProperty(k);
  });

  it("holds max_tokens to DeepSeek's limit when one is asked for; OpenAI's request is unchanged", () => {
    const body = (cfg: ProviderConfig, maxTokens?: number) => JSON.parse(buildOpenAiRequest(cfg, { ...req, maxTokens }).init.body as string);
    expect(body(CFG, 16000).max_tokens).toBe(16000);
    expect(body(CFG, 1_000_000).max_tokens).toBe(DEEPSEEK_MAX_TOKENS);
    expect(DEEPSEEK_MAX_TOKENS).toBe(393216);
    expect(body(CFG, 0)).not.toHaveProperty("max_tokens");
    expect(body({ provider: "openai", key: "k", model: "m" }, 16000)).not.toHaveProperty("max_tokens");
    expect(body({ provider: "custom", model: "m", baseUrl: "http://localhost:11434/v1" }, 16000)).not.toHaveProperty("max_tokens");
  });
});

describe("DeepSeek: reasoning in the history", () => {
  const history: ChatMessage[] = [
    { role: "user", text: "Rewrite the hero" },
    { role: "assistant", text: "", toolCalls: [{ id: "c1", name: "get_entry", input: { id: "e1" } }], native: { provider: "deepseek", content: { reasoning_content: "Read it first." } } },
    { role: "tool", results: [{ id: "c1", name: "get_entry", content: "<data>…</data>" }] },
    { role: "assistant", text: "Done.", toolCalls: [], native: { provider: "deepseek", content: { reasoning_content: "All set." } } },
    { role: "user", text: "Now the footer" },
    // A turn from another provider (the person switched models), and one stopped before it finished.
    { role: "assistant", text: "From Claude.", toolCalls: [], native: { provider: "anthropic", content: [{ type: "text", text: "From Claude." }] } },
    { role: "assistant", text: "Half a repl", toolCalls: [] },
    { role: "user", text: "Go on" },
  ];
  const assistants = (cfg: ProviderConfig, tools: boolean) => (JSON.parse(buildOpenAiRequest(cfg, { ...req, messages: history, tools: tools ? [tool] : [] }).init.body as string).messages as Record<string, unknown>[]).filter((m) => m.role === "assistant");

  it("reads only DeepSeek's own reasoning from a turn", () => {
    expect(history.filter((m) => m.role === "assistant").map((m) => reasoningOf(m as Extract<ChatMessage, { role: "assistant" }>))).toEqual(["Read it first.", "All set.", "", ""]);
  });

  it("sends every assistant turn's reasoning back when the request carries tools, as DeepSeek requires (empty when none was kept)", () => {
    const sent = assistants(CFG, true);
    expect(sent.map((m) => m.reasoning_content)).toEqual(["Read it first.", "All set.", "", ""]);
    expect(sent[0]).toMatchObject({ content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "get_entry", arguments: '{"id":"e1"}' } }] });
    expect(sent[1]).toMatchObject({ content: "Done." });
  });

  it("leaves reasoning out of a request without tools, where DeepSeek ignores it", () => {
    for (const m of assistants(CFG, false)) expect(m).not.toHaveProperty("reasoning_content");
  });

  it("never sends reasoning to OpenAI, OpenRouter or a custom server", () => {
    for (const cfg of [{ provider: "openai", key: "k", model: "m" }, { provider: "openrouter", key: "k", model: "m" }, { provider: "custom", model: "m", baseUrl: "http://localhost:11434/v1" }] as ProviderConfig[]) {
      for (const m of assistants(cfg, true)) expect(m, cfg.provider).not.toHaveProperty("reasoning_content");
    }
  });
});

describe("DeepSeek: streamed replies", () => {
  it.each([1, 3, 11, 4096])("keeps the reasoning out of the reply and with the turn, from pieces of %i (keep-alive comments between)", (step) => {
    const events: StreamEvent[] = [];
    const p = new OpenAiParser((e) => events.push(e), "DeepSeek", "deepseek");
    for (const e of decode(thinkingReply, step)) p.push(e);
    const turn = p.finish();
    expect(turn.text).toBe("On it.");
    expect(events.filter((e) => e.type === "text").map((e) => (e as { text: string }).text).join("")).toBe("On it.");
    expect(JSON.stringify(events)).not.toContain("hero rewritten");
    expect(turn.native).toEqual({ provider: "deepseek", content: { reasoning_content: "The user wants the hero rewritten." } });
    expect(turn.toolCalls).toEqual([{ id: "call_00_a", name: "update_block", input: { pageId: "p1" } }]);
    expect(turn.stop).toBe("tool_use");
  });

  it("a reply without thinking keeps nothing extra", () => {
    const p = new OpenAiParser(undefined, "DeepSeek", "deepseek");
    for (const e of decode(sse([chunk({ content: "Hi" }, "stop"), { data: "[DONE]" }]), 4096)) p.push(e);
    expect(p.finish()).toEqual({ text: "Hi", toolCalls: [], stop: "end_turn" });
  });

  it("other OpenAI-compatible servers ignore reasoning_content, as before", () => {
    const p = new OpenAiParser(undefined, "The server", "custom");
    for (const e of decode(thinkingReply, 4096)) p.push(e);
    const turn = p.finish();
    expect(turn.text).toBe("On it.");
    expect(turn).not.toHaveProperty("native");
  });

  it("a reply stopped for lack of capacity, or interrupted, is a busy error to retry; elsewhere those reasons stay 'other'", () => {
    for (const reason of ["insufficient_system_resource", "aborted"]) {
      const p = new OpenAiParser(undefined, "DeepSeek", "deepseek");
      p.push({ event: "message", data: JSON.stringify(chunk({ tool_calls: [{ index: 0, id: "c", function: { name: "update_block", arguments: '{"pa' } }] }).data) });
      let err: unknown;
      try {
        p.push({ event: "message", data: JSON.stringify(chunk({ content: "" }, reason).data) });
      } catch (e) {
        err = e;
      }
      expect(err, reason).toMatchObject({ kind: "busy", message: expect.stringMatching(/^DeepSeek .*Try again shortly\.$/) });
      const other = new OpenAiParser(undefined, "OpenAI", "openai");
      other.push({ event: "message", data: JSON.stringify(chunk({ content: "x" }, reason).data) });
      expect(other.finish().stop).toBe("other");
    }
    const cut = new OpenAiParser(undefined, "DeepSeek", "deepseek");
    cut.push({ event: "message", data: JSON.stringify(chunk({ content: "x" }, "length").data) });
    expect(cut.finish().stop).toBe("max_tokens");
  });
});

describe("DeepSeek: over fetch", () => {
  it("streamReply calls DeepSeek with no credentials, keeps the reasoning, and the next step sends it back", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const second = sse([chunk({ content: null, reasoning_content: "Updated; say so." }), chunk({ content: "Done." }), chunk({ content: "" }, "stop"), { data: "[DONE]" }]);
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return streamed(calls.length === 1 ? thinkingReply : second);
    });
    const seen: string[] = [];
    const first = await streamReply(CFG, req, (e) => e.type === "text" && seen.push(e.text));
    expect(calls[0]!.url).toBe("https://api.deepseek.com/chat/completions");
    expect(calls[0]!.init).toMatchObject({ method: "POST", credentials: "omit", referrerPolicy: "no-referrer" });
    expect(seen.join("")).toBe("On it.");
    expect(first.native?.provider).toBe("deepseek");

    // As the runtime does: the turn kept as it came, then the tool's result, then the next step.
    const messages: ChatMessage[] = [...req.messages, { role: "assistant", text: first.text, toolCalls: first.toolCalls, ...(first.native ? { native: first.native } : {}) }, { role: "tool", results: [{ id: "call_00_a", name: "update_block", content: "ok" }] }];
    const next = await streamReply(CFG, { ...req, messages }, () => undefined);
    const body = JSON.parse(calls[1]!.init.body as string);
    expect(body.messages.find((m: { role: string }) => m.role === "assistant")).toEqual({
      role: "assistant",
      content: "On it.",
      reasoning_content: "The user wants the hero rewritten.",
      tool_calls: [{ id: "call_00_a", type: "function", function: { name: "update_block", arguments: '{"pageId":"p1"}' } }],
    });
    expect(body.messages.at(-1)).toEqual({ role: "tool", tool_call_id: "call_00_a", content: "ok" });
    expect(next).toMatchObject({ text: "Done.", stop: "end_turn", native: { provider: "deepseek", content: { reasoning_content: "Updated; say so." } } });
  });

  it("Test connection needs a key, then lists DeepSeek's models from GET /models", async () => {
    await expect(testConnection({ provider: "deepseek", model: "" })).rejects.toMatchObject({ kind: "auth" });
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ object: "list", data: [{ id: "deepseek-v4-pro", object: "model", owned_by: "deepseek" }, { id: "deepseek-flash", object: "model", owned_by: "deepseek" }] }), { status: 200 });
    });
    expect(await testConnection({ ...CFG, model: "" })).toEqual(["deepseek-flash", "deepseek-v4-pro"]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.deepseek.com/models");
    // A GET with the key alone: the one header DeepSeek's /models preflight allows.
    expect(calls[0]!.init).toMatchObject({ method: "GET", headers: { authorization: `Bearer ${DS}` }, credentials: "omit" });
  });

  it("a refused key, an empty balance and a busy server are short sentences that name DeepSeek, never with the key", async () => {
    const answer = (status: number, body: string) => vi.stubGlobal("fetch", async () => new Response(body, { status }));
    answer(401, JSON.stringify({ error: { message: "Authentication Fails (governor)", type: "authentication_error", code: "authentication_error" } }));
    await expect(listModels(CFG)).rejects.toMatchObject({ kind: "auth", message: expect.stringMatching(/^DeepSeek refused the key/) });
    answer(402, JSON.stringify({ error: { message: "Insufficient Balance", type: "unknown_error" } }));
    await expect(streamReply(CFG, req, () => undefined)).rejects.toMatchObject({ kind: "quota", message: "DeepSeek says this key's quota or balance is used up. Check the plan and billing there." });
    answer(503, JSON.stringify({ error: { message: `overloaded for ${DS}` } }));
    const busy = (await streamReply(CFG, req, () => undefined).catch((e: unknown) => e)) as Error & { kind: string };
    expect(busy.kind).toBe("busy");
    expect(busy.message).toMatch(/^DeepSeek is busy/);
    expect(busy.message).not.toContain(DS);
  });

  it("Studio's tool names fit DeepSeek's function names (a-z, A-Z, 0-9, _ and -, at most 128) and are unique", async () => {
    const { ALL_TOOLS } = await import("../src/ai/tools");
    const names = ALL_TOOLS.map((t) => t.name);
    for (const n of names) expect(n).toMatch(/^[A-Za-z0-9_-]{1,128}$/);
    expect(new Set(names).size).toBe(names.length);
  });
});
