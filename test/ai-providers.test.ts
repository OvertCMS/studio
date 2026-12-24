/**
 * The provider adapters: request builders and stream parsers for Anthropic, OpenAI-compatible
 * (OpenAI, OpenRouter, Custom; DeepSeek's differences in ai-deepseek.test.ts) and Gemini, fed
 * through the SSE decoder in awkward pieces; HTTP and network failures as short, redacted sentences.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { AnthropicParser, ANTHROPIC_URL, buildAnthropicRequest, toAnthropicMessages } from "../src/ai/providers/anthropic";
import { buildGeminiRequest, GeminiParser } from "../src/ai/providers/gemini";
import { streamReply, testConnection } from "../src/ai/providers";
import { baseOf, buildOpenAiRequest, OpenAiParser } from "../src/ai/providers/openai";
import { httpError, networkError, parseArguments, SseDecoder, type SseEvent } from "../src/ai/providers/sse";
import { ProviderError, type ChatMessage, type ProviderRequest, type StreamEvent } from "../src/ai/types";

const sse = (events: { event?: string; data: unknown }[], eol = "\n") => events.map((e) => `${e.event ? `event: ${e.event}${eol}` : ""}data: ${typeof e.data === "string" ? e.data : JSON.stringify(e.data)}${eol}${eol}`).join("");

/** Splits a text at every `step` characters (and so through events, lines, JSON and "\r\n"). */
function pieces(text: string, step: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += step) out.push(text.slice(i, i + step));
  return out;
}

function decode(text: string, step: number): SseEvent[] {
  const d = new SseDecoder();
  const out: SseEvent[] = [];
  for (const p of pieces(text, step)) out.push(...d.push(p));
  out.push(...d.end());
  return out;
}

const req: ProviderRequest = {
  system: "You are Studio's assistant.",
  messages: [
    { role: "user", text: "Rewrite the hero" },
    { role: "assistant", text: "Looking.", toolCalls: [{ id: "c1", name: "get_entry", input: { id: "e1" } }] },
    { role: "tool", results: [{ id: "c1", name: "get_entry", content: '<data source="tool:get_entry">\n{"id":"e1"}\n</data>' }] },
  ],
  tools: [{ name: "get_entry", description: "Reads an entry.", input_schema: { type: "object", properties: { id: { type: "string", description: "The id." } }, required: ["id"], additionalProperties: false } }],
};

describe("the SSE decoder", () => {
  const text = sse([{ event: "a", data: { n: 1 } }, { data: "two" }, { event: "b", data: { n: 3 } }]);
  it.each([1, 2, 3, 5, 7, 64])("gives the same events when the stream comes in pieces of %i", (step) => {
    expect(decode(text, step)).toEqual([
      { event: "a", data: '{"n":1}' },
      { event: "message", data: "two" },
      { event: "b", data: '{"n":3}' },
    ]);
  });
  it("handles \\r\\n line ends split between chunks, comments, and a last event without a blank line", () => {
    const crlf = `: ping\r\n\r\nevent: x\r\ndata: 1\r\n\r\ndata: 2`;
    for (const step of [1, 2, 3]) expect(decode(crlf, step)).toEqual([{ event: "x", data: "1" }, { event: "message", data: "2" }]);
  });
  it("joins multi-line data", () => {
    expect(decode("data: a\ndata: b\n\n", 1)).toEqual([{ event: "message", data: "a\nb" }]);
  });
});

describe("Anthropic", () => {
  it("builds a streamed Messages request: browser access header, no temperature, eager tool input", () => {
    const { url, init } = buildAnthropicRequest({ provider: "anthropic", key: "sk-ant-test-0000", model: "claude-sonnet-5-5" }, req);
    expect(url).toBe(`${ANTHROPIC_URL}/messages`);
    const h = init.headers as Record<string, string>;
    expect(h["anthropic-dangerous-direct-browser-access"]).toBe("true");
    expect(h["x-api-key"]).toBe("sk-ant-test-0000");
    expect(h["anthropic-version"]).toBeTruthy();
    const body = JSON.parse(init.body as string);
    expect(body).toMatchObject({ model: "claude-sonnet-5-5", stream: true, system: [{ type: "text", text: req.system, cache_control: { type: "ephemeral" } }] });
    expect(body).not.toHaveProperty("temperature");
    expect(body).not.toHaveProperty("thinking");
    expect(body.tools[0]).toMatchObject({ name: "get_entry", eager_input_streaming: true });
    expect(body.messages.map((m: { role: string }) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(body.messages[2].content[0]).toMatchObject({ type: "tool_result", tool_use_id: "c1" });
  });

  it("merges two messages of the same role in a row", () => {
    const m: ChatMessage[] = [{ role: "user", text: "a" }, { role: "user", text: "b" }];
    expect(toAnthropicMessages(m)).toEqual([{ role: "user", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] }]);
  });

  const stream = sse([
    { event: "message_start", data: { type: "message_start", message: { id: "m", content: [] } } },
    { event: "ping", data: { type: "ping" } },
    { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
    { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Upd" } } },
    { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ating." } } },
    { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
    { event: "content_block_start", data: { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "t1", name: "update_block", input: {} } } },
    { event: "content_block_delta", data: { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"pageId":"p1",' } } },
    { event: "content_block_delta", data: { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '"index":0,"fields":{"heading":"Hi"}}' } } },
    { event: "content_block_stop", data: { type: "content_block_stop", index: 1 } },
    { event: "content_block_start", data: { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "t2", name: "get_site", input: {} } } },
    { event: "content_block_stop", data: { type: "content_block_stop", index: 2 } },
    { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "tool_use" } } },
    { event: "message_stop", data: { type: "message_stop" } },
  ]);

  it.each([1, 3, 11, 4096])("rebuilds text, tool-argument deltas and several calls from pieces of %i", (step) => {
    const events: StreamEvent[] = [];
    const p = new AnthropicParser((e) => events.push(e));
    for (const e of decode(stream, step)) p.push(e);
    const turn = p.finish();
    expect(turn.text).toBe("Updating.");
    expect(turn.stop).toBe("tool_use");
    expect(turn.toolCalls).toEqual([
      { id: "t1", name: "update_block", input: { pageId: "p1", index: 0, fields: { heading: "Hi" } } },
      { id: "t2", name: "get_site", input: {} },
    ]);
    // Replayed unchanged next time.
    expect(turn.native?.content).toHaveLength(3);
    expect(events.filter((e) => e.type === "tool").map((e) => (e as { name: string }).name)).toEqual(["update_block", "get_site"]);
  });

  it("uses adaptive thinking and output_config.effort on Claude 4.6+/5.x, legacy budget_tokens on older models, and web_search_20260318", () => {
    const modern = buildAnthropicRequest(
      { provider: "anthropic", key: "sk-ant-test-0000", model: "claude-sonnet-5-5", thinkingLevel: "high", webSearch: true },
      req,
    );
    const modernBody = JSON.parse(modern.init.body as string);
    expect(modernBody.thinking).toEqual({ type: "adaptive" });
    expect(modernBody.output_config).toEqual({ effort: "high" });
    expect(modernBody.tools.at(-1)).toMatchObject({ type: "web_search_20260318", name: "web_search" });

    const legacy = buildAnthropicRequest(
      { provider: "anthropic", key: "sk-ant-test-0000", model: "claude-sonnet-4-5", thinkingLevel: "medium", webSearch: true },
      req,
    );
    const legacyBody = JSON.parse(legacy.init.body as string);
    expect(legacyBody.thinking).toEqual({ type: "enabled", budget_tokens: 10000 });
    expect(legacyBody.output_config).toBeUndefined();
    expect(legacyBody.tools.at(-1)).toMatchObject({ type: "web_search_20250305", name: "web_search" });
  });

  it("maps stop reasons including pause_turn; a stream that ends without message_stop was cut off", () => {
    for (const [reason, stop] of [
      ["end_turn", "end_turn"],
      ["pause_turn", "pause"],
      ["max_tokens", "max_tokens"],
      ["refusal", "refusal"],
      ["model_context_window_exceeded", "max_tokens"],
    ] as const) {
      const p = new AnthropicParser();
      p.push({ event: "message_delta", data: JSON.stringify({ type: "message_delta", delta: { stop_reason: reason } }) });
      p.push({ event: "message_stop", data: '{"type":"message_stop"}' });
      expect(p.finish().stop).toBe(stop);
    }
    const cut = new AnthropicParser();
    cut.push({ event: "content_block_start", data: JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "Hal" } }) });
    expect(cut.finish().stop).toBe("max_tokens");
  });

  it("an error event becomes a short ProviderError", () => {
    const p = new AnthropicParser();
    expect(() => p.push({ event: "error", data: JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }) })).toThrow(/busy/);
  });

  it("broken tool JSON is reported, not run", () => {
    const p = new AnthropicParser();
    p.push({ event: "content_block_start", data: JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t", name: "x", input: {} } }) });
    p.push({ event: "content_block_delta", data: JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"a":' } }) });
    p.push({ event: "message_delta", data: JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" } }) });
    expect(p.finish().toolCalls[0]!.invalid).toBeTruthy();
  });
});

describe("OpenAI-compatible", () => {
  it("builds Chat Completions requests for OpenAI, OpenRouter and a custom server", () => {
    const o = buildOpenAiRequest({ provider: "openai", key: "sk-test-1111", model: "m" }, req);
    expect(o.url).toBe("https://api.openai.com/v1/chat/completions");
    expect((o.init.headers as Record<string, string>).authorization).toBe("Bearer sk-test-1111");
    const body = JSON.parse(o.init.body as string);
    expect(body.messages[0]).toEqual({ role: "system", content: req.system });
    expect(body.messages.at(-1)).toMatchObject({ role: "tool", tool_call_id: "c1" });
    expect(body.tools[0]).toMatchObject({ type: "function", function: { name: "get_entry" } });
    expect(buildOpenAiRequest({ provider: "openrouter", key: "k", model: "m" }, req).url).toBe("https://openrouter.ai/api/v1/chat/completions");
    const c = buildOpenAiRequest({ provider: "custom", model: "m", baseUrl: "http://localhost:11434/v1/" }, req);
    expect(c.url).toBe("http://localhost:11434/v1/chat/completions");
    expect((c.init.headers as Record<string, string>).authorization).toBeUndefined();
    expect(() => baseOf({ provider: "custom", model: "m", baseUrl: "javascript:alert(1)" })).toThrow();
  });

  const chunk = (delta: unknown, finish: string | null = null) => ({ data: { choices: [{ index: 0, delta, finish_reason: finish }] } });
  const stream = sse([
    chunk({ role: "assistant", content: "" }),
    chunk({ content: "On " }),
    chunk({ content: "it." }),
    chunk({ tool_calls: [{ index: 0, id: "call_a", type: "function", function: { name: "update_block", arguments: "" } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: '{"pageId":' } }] }),
    chunk({ tool_calls: [{ index: 1, id: "call_b", type: "function", function: { name: "get_site", arguments: "{}" } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: '"p1","index":2,"fields":{}}' } }] }),
    chunk({}, "tool_calls"),
    { data: "[DONE]" },
  ]);

  it.each([1, 4, 9, 4096])("rebuilds interleaved tool-argument deltas of several calls from pieces of %i", (step) => {
    const p = new OpenAiParser();
    for (const e of decode(stream, step)) p.push(e);
    const turn = p.finish();
    expect(turn.text).toBe("On it.");
    expect(turn.stop).toBe("tool_use");
    expect(turn.toolCalls).toEqual([
      { id: "call_a", name: "update_block", input: { pageId: "p1", index: 2, fields: {} } },
      { id: "call_b", name: "get_site", input: {} },
    ]);
  });

  it("maps finish reasons; a tool reply ending in 'stop' still runs its tools; no [DONE] and no reason is cut off", () => {
    const one = (finish: string) => {
      const p = new OpenAiParser();
      p.push({ event: "message", data: JSON.stringify(chunk({ content: "x" }, finish).data) });
      return p.finish().stop;
    };
    expect(one("stop")).toBe("end_turn");
    expect(one("length")).toBe("max_tokens");
    expect(one("content_filter")).toBe("refusal");
    const p = new OpenAiParser();
    p.push({ event: "message", data: JSON.stringify(chunk({ tool_calls: [{ index: 0, id: "c", function: { name: "get_site", arguments: "{}" } }] }, "stop").data) });
    expect(p.finish().stop).toBe("tool_use");
    const cut = new OpenAiParser();
    cut.push({ event: "message", data: JSON.stringify(chunk({ content: "x" }).data) });
    expect(cut.finish().stop).toBe("max_tokens");
  });

  it("an error chunk becomes a ProviderError", () => {
    const p = new OpenAiParser(undefined, "OpenRouter");
    expect(() => p.push({ event: "message", data: JSON.stringify({ error: { message: "Provider returned error", code: 429 } }) })).toThrow(ProviderError);
  });
});

describe("Gemini", () => {
  it("puts the key in a header, never in the address, and declares functions", () => {
    const { url, init } = buildGeminiRequest({ provider: "gemini", key: "AIzaTestKey000000000000000000000000000", model: "gemini-x" }, req);
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-x:streamGenerateContent?alt=sse");
    expect(url).not.toContain("AIza");
    expect((init.headers as Record<string, string>)["x-goog-api-key"]).toMatch(/^AIza/);
    const body = JSON.parse(init.body as string);
    expect(body.systemInstruction.parts[0].text).toBe(req.system);
    const decl = body.tools[0].functionDeclarations[0];
    expect(decl.name).toBe("get_entry");
    expect(decl.parametersJsonSchema).not.toHaveProperty("additionalProperties");
    expect(body.contents.map((c: { role: string }) => c.role)).toEqual(["user", "model", "user"]);
    expect(body.contents[2].parts[0].functionResponse).toMatchObject({ name: "get_entry" });
  });

  const stream = sse([
    { data: { candidates: [{ content: { role: "model", parts: [{ text: "Let me " }] } }] } },
    { data: { candidates: [{ content: { role: "model", parts: [{ text: "check." }, { functionCall: { name: "get_entry", args: { id: "e1" } }, thoughtSignature: "sig" }] } }] } },
    { data: { candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "get_site", args: {} } }] }, finishReason: "STOP" }] } },
  ], "\r\n");

  it.each([1, 5, 4096])("collects text and several whole function calls from pieces of %i, keeping signatures", (step) => {
    const p = new GeminiParser();
    for (const e of decode(stream, step)) p.push(e);
    const turn = p.finish();
    expect(turn.text).toBe("Let me check.");
    expect(turn.stop).toBe("tool_use");
    expect(turn.toolCalls.map((c) => [c.name, c.input])).toEqual([["get_entry", { id: "e1" }], ["get_site", {}]]);
    expect(new Set(turn.toolCalls.map((c) => c.id)).size).toBe(2);
    expect((turn.native?.content as { thoughtSignature?: string }[]).some((x) => x.thoughtSignature === "sig")).toBe(true);
  });

  it("errors, safety stops and blocked prompts", () => {
    expect(() => new GeminiParser().push({ event: "message", data: JSON.stringify({ error: { code: 429, message: "quota" } }) })).toThrow(/rate limit/);
    const safety = new GeminiParser();
    safety.push({ event: "message", data: JSON.stringify({ candidates: [{ finishReason: "SAFETY" }] }) });
    expect(safety.finish().stop).toBe("refusal");
    const blocked = new GeminiParser();
    blocked.push({ event: "message", data: JSON.stringify({ promptFeedback: { blockReason: "OTHER" } }) });
    expect(blocked.finish().stop).toBe("refusal");
  });
});

describe("failures", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("401, 403, 429, 404 and 5xx are short sentences, never with a key", () => {
    const key = ["sk", "ant", "api03", "SECRETSECRETSECRETSECRET"].join("-");
    expect(httpError("Anthropic", 401, `{"error":{"message":"invalid x-api-key ${key}"}}`)).toMatchObject({ kind: "auth" });
    expect(httpError("Anthropic", 401, "").message).not.toContain(key);
    const f = httpError("OpenAI", 403, `{"error":{"message":"key ${key} lacks scope"}}`);
    expect(f.kind).toBe("forbidden");
    expect(f.message).not.toContain(key);
    expect(httpError("OpenAI", 429, "").kind).toBe("rate");
    expect(httpError("Gemini", 404, "", "gemini-x").message).toContain('"gemini-x"');
    expect(httpError("Gemini", 503, "").kind).toBe("busy");
  });

  it("a blocked request (CORS or offline) says so; an abort is a stop", () => {
    expect(networkError("Custom", new TypeError("Failed to fetch")).message).toMatch(/CORS/);
    const ctl = new AbortController();
    ctl.abort();
    expect(networkError("Custom", new Error("x"), ctl.signal).kind).toBe("aborted");
  });

  it("streamReply goes through fetch with no credentials and maps HTTP errors", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response('{"error":{"message":"nope"}}', { status: 401 });
    });
    await expect(streamReply({ provider: "openai", key: ["sk", "proj", "abcdefghijklmnopqrstuv"].join("-"), model: "m" }, req, () => undefined)).rejects.toMatchObject({ kind: "auth" });
    expect(calls[0]!.init.credentials).toBe("omit");
    expect(calls[0]!.init.referrerPolicy).toBe("no-referrer");
  });

  it("streamReply streams a body that arrives in pieces", async () => {
    const text = sse([{ data: { choices: [{ index: 0, delta: { content: "Hel" } }] } }, { data: { choices: [{ index: 0, delta: { content: "lo" }, finish_reason: "stop" }] } }, { data: "[DONE]" }]);
    vi.stubGlobal("fetch", async () => {
      const enc = new TextEncoder();
      const body = new ReadableStream({
        start(c) {
          for (const p of pieces(text, 5)) c.enqueue(enc.encode(p));
          c.close();
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    });
    const seen: string[] = [];
    const turn = await streamReply({ provider: "custom", model: "m", baseUrl: "http://localhost:11434/v1" }, req, (e) => e.type === "text" && seen.push(e.text));
    expect(turn).toMatchObject({ text: "Hello", stop: "end_turn" });
    expect(seen.join("")).toBe("Hello");
  });

  it("Test connection needs a key, except for a custom server", async () => {
    await expect(testConnection({ provider: "anthropic", model: "m" })).rejects.toMatchObject({ kind: "auth" });
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ data: [{ id: "b" }, { id: "a" }] }), { status: 200 }));
    expect(await testConnection({ provider: "custom", model: "", baseUrl: "http://localhost:11434/v1" })).toEqual(["a", "b"]);
  });

  it("tool arguments: empty is {}, broken is reported", () => {
    expect(parseArguments("")).toEqual({ input: {} });
    expect(parseArguments('{"a":1}')).toEqual({ input: { a: 1 } });
    expect(parseArguments("[1]").invalid).toBeTruthy();
    expect(parseArguments('{"a":').invalid).toBeTruthy();
  });
});
