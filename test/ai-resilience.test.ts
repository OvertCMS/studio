import { afterEach, describe, expect, it, vi } from "vitest";
import { claudeCaps, levelToSend, thinkingLevelsForModel } from "../src/ai/keys";
import { adapted, forgetAdaptations, withoutImages } from "../src/ai/providers/adapt";
import { AnthropicParser, buildAnthropicRequest } from "../src/ai/providers/anthropic";
import { buildGeminiRequest } from "../src/ai/providers/gemini";
import { steadyImagesToSend, userImagesToSend } from "../src/ai/providers/images";
import { streamReply } from "../src/ai/providers";
import { buildOpenAiRequest, OpenAiParser, toOpenAiMessages } from "../src/ai/providers/openai";
import { buildResponsesRequest, ResponsesParser, toResponsesInput } from "../src/ai/providers/openaiResponses";
import { httpError } from "../src/ai/providers/sse";
import { repairHistory, retryDelay, shortenHistory } from "../src/ai/recover";
import { ChatRuntime, newThread, type LoopDeps } from "../src/ai/runtime";
import { ProviderError, type AssistantTurn, type ChatMessage, type ProviderConfig, type StreamEvent, type ToolImage, type TranscriptItem } from "../src/ai/types";

const img = (n = 0): ToolImage => ({ mediaType: "image/png", data: `aW1n${n}` });
const tool = { name: "get_site", description: "d", input_schema: { type: "object", properties: {} } } as never;
const bodyOf = (r: { init: RequestInit }) => JSON.parse(String(r.init.body));

afterEach(() => {
  vi.unstubAllGlobals();
  forgetAdaptations();
});

describe("what each model takes", () => {
  it("Claude's thinking, effort and output limits follow the model", () => {
    expect(claudeCaps("claude-opus-5-6")).toMatchObject({ adaptive: true, thinksByDefault: true, canTurnOff: false, defaultLevel: "medium", maxOutput: 128_000 });
    expect(claudeCaps("claude-haiku-5-5")).toMatchObject({ canTurnOff: true, checksReasoning: true });
    expect(claudeCaps("claude-opus-4-6").levels).toEqual(["low", "medium", "high", "max"]);
    // A date is not a minor version.
    expect(claudeCaps("claude-opus-4-20250514")).toMatchObject({ adaptive: false, maxOutput: 32_000 });
  });

  it("a level carried over from another model becomes one this model has, or none", () => {
    expect(levelToSend({ provider: "openai", model: "gpt-5.1", thinkingLevel: "max" })).toBe("high");
    expect(levelToSend({ provider: "anthropic", model: "claude-opus-5-6", thinkingLevel: "off" })).toBeUndefined();
    expect(levelToSend({ provider: "anthropic", model: "claude-haiku-5-5", thinkingLevel: "off" })).toBe("off");
    expect(levelToSend({ provider: "openai", model: "gpt-4.1", thinkingLevel: "high" })).toBeUndefined();
    expect(thinkingLevelsForModel("openai", "gpt-4.1")).toEqual([]);
  });

  it("the thinking budget of an older Claude stays under max_tokens; off is sent only where it is accepted", () => {
    const ask = (model: string, thinkingLevel: ProviderConfig["thinkingLevel"]) => bodyOf(buildAnthropicRequest({ provider: "anthropic", key: "k", model, thinkingLevel }, { system: "s", messages: [{ role: "user", text: "hi" }], tools: [] }));
    const old = ask("claude-opus-4-1", "high");
    expect(old.thinking.budget_tokens).toBeLessThan(old.max_tokens);
    expect(ask("claude-haiku-5-5", "off").thinking).toEqual({ type: "disabled" });
    expect(ask("claude-opus-5-6", "off").thinking).toBeUndefined();
    expect(ask("claude-opus-4-7", "off").thinking).toBeUndefined();
  });

  it("Gemini 2.5 takes a budget, later ones a level", () => {
    const ask = (model: string, thinkingLevel: ProviderConfig["thinkingLevel"]) => bodyOf(buildGeminiRequest({ provider: "gemini", key: "k", model, thinkingLevel }, { system: "s", messages: [{ role: "user", text: "hi" }], tools: [] })).generationConfig?.thinkingConfig;
    expect(ask("gemini-2.5-flash", "off")).toEqual({ thinkingBudget: 0 });
    expect(ask("gemini-2.5-pro", "off")).toBeUndefined();
    expect(ask("gemini-3.1-pro", "high")).toEqual({ thinkingLevel: "high" });
  });
});

describe("Anthropic: replies go back as they came", () => {
  const cfg: ProviderConfig = { provider: "anthropic", key: "k", model: "claude-opus-5-6" };
  const thought = (n: number) => ({ type: "thinking", thinking: `t${n}`, signature: `s${n}` });
  const reply = (n: number, prefix: string): ChatMessage => ({
    role: "assistant",
    text: "",
    toolCalls: [{ id: `c${n}`, name: "get_site", input: {} }],
    native: { provider: "anthropic", content: [thought(n), { type: "tool_use", id: `c${n}`, name: "get_site", input: {} }], prefix },
  });
  const result = (n: number): ChatMessage => ({ role: "tool", results: [{ id: `c${n}`, name: "get_site", content: "ok" }] });
  /** A turn of two tool steps, each reply kept with the fingerprint of its request. */
  const turn = (system: string) => {
    const messages: ChatMessage[] = [{ role: "user", text: "build" }];
    for (const n of [1, 2]) messages.push(reply(n, buildAnthropicRequest(cfg, { system, messages, tools: [tool] }).prefix), result(n));
    return messages;
  };
  const thoughts = (body: { messages: { content: { type: string; thinking?: string }[] }[] }) => body.messages.flatMap((m) => m.content.filter((b) => b.type === "thinking").map((b) => b.thinking));

  it("thinking goes back while everything before it is the same, and is left out once it changed", () => {
    const messages = turn("site v1");
    expect(thoughts(bodyOf(buildAnthropicRequest(cfg, { system: "site v1", messages, tools: [tool] })))).toEqual(["t1", "t2"]);
    expect(thoughts(bodyOf(buildAnthropicRequest(cfg, { system: "site v2", messages, tools: [tool] })))).toEqual([]);
    expect(thoughts(bodyOf(buildAnthropicRequest(cfg, { system: "site v1", messages, tools: [] })))).toEqual([]);
    const edited = messages.map((m, i) => (i === 2 ? { role: "tool" as const, results: [{ id: "c1", name: "get_site", content: "shortened" }] } : m));
    // The second thought follows the change; the first may not stay without it.
    expect(thoughts(bodyOf(buildAnthropicRequest(cfg, { system: "site v1", messages: edited, tools: [tool] })))).toEqual([]);
  });

  it("models without that check keep their thinking, which their tool loops require", () => {
    const messages = turn("site v1");
    expect(thoughts(bodyOf(buildAnthropicRequest({ ...cfg, model: "claude-sonnet-4-5", thinkingLevel: "high" }, { system: "site v2", messages, tools: [tool] })))).toEqual(["t1", "t2"]);
  });

  it("a web search keeps its call, its result and the citations; one left unfinished is dropped later", () => {
    const p = new AnthropicParser(undefined, "x");
    const push = (data: Record<string, unknown>) => p.push({ event: String(data.type), data: JSON.stringify(data) });
    push({ type: "content_block_start", index: 0, content_block: { type: "server_tool_use", id: "w1", name: "web_search", input: {} } });
    push({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"query":"tea"}' } });
    push({ type: "content_block_start", index: 1, content_block: { type: "web_search_tool_result", tool_use_id: "w1", content: [{ type: "web_search_result", encrypted_content: "e" }] } });
    push({ type: "content_block_start", index: 2, content_block: { type: "text", text: "" } });
    push({ type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "Tea." } });
    push({ type: "content_block_delta", index: 2, delta: { type: "citations_delta", citation: { url: "https://e.com" } } });
    push({ type: "message_delta", delta: { stop_reason: "pause_turn" } });
    push({ type: "message_stop" });
    const r = p.finish();
    expect(r).toMatchObject({ stop: "pause", text: "Tea.", toolCalls: [], native: { prefix: "x" } });
    expect(r.native!.content).toEqual([
      { type: "server_tool_use", id: "w1", name: "web_search", input: { query: "tea" } },
      { type: "web_search_tool_result", tool_use_id: "w1", content: [{ type: "web_search_result", encrypted_content: "e" }] },
      { type: "text", text: "Tea.", citations: [{ url: "https://e.com" }] },
    ]);
    const unfinished: ChatMessage[] = [
      { role: "user", text: "a" },
      { role: "assistant", text: "One.", toolCalls: [], native: { provider: "anthropic", content: [{ type: "text", text: "One." }, { type: "server_tool_use", id: "w2", name: "web_search", input: {} }] } },
      { role: "user", text: "b" },
    ];
    expect(JSON.stringify(bodyOf(buildAnthropicRequest(cfg, { system: "s", messages: unfinished, tools: [] })).messages)).not.toContain("server_tool_use");
  });

  it("pictures of the running turn stay as they were sent", () => {
    const steps = (n: number): ChatMessage[] => [{ role: "user", text: "go" }, ...Array.from({ length: n }, (_, i): ChatMessage => ({ role: "tool", results: [{ id: `r${i}`, name: "browser_screenshot", content: "", images: [img(i)] }] }))];
    const sent = (n: number) => {
      const m = steps(n);
      const of = steadyImagesToSend(m);
      return m.flatMap((x) => (x.role === "tool" ? x.results.map((r) => of(r).length) : []));
    };
    expect(sent(20).every((n) => n === 1)).toBe(true);
    expect(sent(25).filter((n) => n === 0)).toHaveLength(12);
    expect(sent(30).slice(0, 25)).toEqual(sent(25));
  });
});

describe("OpenAI: the Responses API", () => {
  const cfg: ProviderConfig = { provider: "openai", key: "sk-test", model: "gpt-5.4", thinkingLevel: "high" };
  const push = (p: ResponsesParser, list: Record<string, unknown>[]) => list.forEach((d) => p.push({ event: String(d.type), data: JSON.stringify(d) }));

  it("sends tools together with reasoning, stores nothing, and shows pictures", () => {
    const r = buildResponsesRequest(cfg, { system: "sys", messages: [{ role: "user", text: "like this", images: [img()] }], tools: [tool] });
    expect(r.url).toBe("https://api.openai.com/v1/responses");
    const b = bodyOf(r);
    expect(b).toMatchObject({ store: false, stream: true, instructions: "sys", reasoning: { effort: "high" } });
    expect(b.tools[0]).toMatchObject({ type: "function", name: "get_site", strict: false });
    expect(b.input[0].content[1]).toEqual({ type: "input_image", image_url: "data:image/png;base64,aW1n0" });
  });

  it("rebuilds text and calls, and sends the reply's own items back to the same model only", () => {
    const events: StreamEvent[] = [];
    const p = new ResponsesParser((e) => events.push(e), "gpt-5.4");
    const reasoning = { type: "reasoning", id: "rs", summary: [], encrypted_content: "enc" };
    const call = { type: "function_call", id: "fc", call_id: "c1", name: "get_site", arguments: '{"a":1}' };
    push(p, [
      { type: "response.output_item.done", output_index: 0, item: reasoning },
      { type: "response.output_text.delta", output_index: 1, delta: "On it." },
      { type: "response.output_item.added", output_index: 2, item: { ...call, arguments: "" } },
      { type: "response.function_call_arguments.delta", output_index: 2, delta: '{"a":1}' },
      { type: "response.output_item.done", output_index: 2, item: call },
      { type: "response.completed", response: {} },
    ]);
    const t = p.finish();
    expect(t).toMatchObject({ text: "On it.", stop: "tool_use", toolCalls: [{ id: "c1", name: "get_site", input: { a: 1 } }] });
    const messages: ChatMessage[] = [{ role: "assistant", text: t.text, toolCalls: t.toolCalls, native: t.native }, { role: "tool", results: [{ id: "c1", name: "get_site", content: "ok", images: [img()] }] }];
    expect(toResponsesInput(messages, "gpt-5.4").slice(0, 2)).toEqual([reasoning, call]);
    const other = toResponsesInput(messages, "gpt-6-sol");
    expect(other.some((i) => i.type === "reasoning")).toBe(false);
    expect(other.at(-1)).toMatchObject({ type: "function_call_output", call_id: "c1" });
  });

  it("a cut, refused or failed reply is told apart", () => {
    const end = (list: Record<string, unknown>[]) => {
      const p = new ResponsesParser();
      push(p, list);
      return p.finish();
    };
    expect(end([{ type: "response.output_text.delta", delta: "a" }])).toMatchObject({ stop: "max_tokens" });
    expect(end([{ type: "response.incomplete", response: { incomplete_details: { reason: "content_filter" } } }]).stop).toBe("refusal");
    expect(end([{ type: "response.refusal.delta", delta: "No." }, { type: "response.completed" }]).stop).toBe("refusal");
    expect(() => end([{ type: "response.failed", response: { error: { code: "context_length_exceeded", message: "x" } } }])).toThrow(/too long/);
  });

  it("is what an OpenAI key uses; through Chat Completions, newer models take tools with reasoning off", async () => {
    const fetched = vi.fn(async (_url: string) => new Response('data: {"type":"response.output_text.delta","delta":"Hi"}\n\ndata: {"type":"response.completed"}\n\n'));
    vi.stubGlobal("fetch", fetched);
    const r = await streamReply(cfg, { system: "s", messages: [{ role: "user", text: "hi" }], tools: [tool] }, () => undefined);
    expect(r.text).toBe("Hi");
    expect(fetched.mock.calls[0]![0]).toMatch(/\/responses$/);
    expect(bodyOf(buildOpenAiRequest(cfg, { system: "s", messages: [{ role: "user", text: "hi" }], tools: [tool] })).reasoning_effort).toBe("none");
  });
});

describe("OpenRouter and compatible servers", () => {
  it("reasoning details are joined and go back to the same model unchanged", () => {
    const p = new OpenAiParser(undefined, "OpenRouter", "openrouter", "a/b");
    for (const d of [{ type: "reasoning.text", index: 0, text: "Let " }, { type: "reasoning.text", index: 0, text: "me", signature: "sig" }, { type: "reasoning.encrypted", index: 1, data: "x" }]) p.push({ event: "message", data: JSON.stringify({ choices: [{ delta: { reasoning_details: [d] } }] }) });
    p.push({ event: "message", data: JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }) });
    const t = p.finish();
    const want = [{ type: "reasoning.text", index: 0, text: "Let me", signature: "sig" }, { type: "reasoning.encrypted", index: 1, data: "x" }];
    expect(t.native).toEqual({ provider: "openrouter", model: "a/b", content: want });
    const m: ChatMessage[] = [{ role: "assistant", text: "ok", toolCalls: [], native: t.native }];
    expect(toOpenAiMessages("s", m, undefined, true, "a/b")[1]).toMatchObject({ reasoning_details: want });
    expect(toOpenAiMessages("s", m, undefined, true, "c/d")[1]).not.toHaveProperty("reasoning_details");
  });

  it("a server that numbers every call 0 still gives separate calls", () => {
    const p = new OpenAiParser();
    for (const id of ["a", "b"]) p.push({ event: "message", data: JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name: "get_site", arguments: "{}" } }] } }] }) });
    p.push({ event: "message", data: JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }) });
    expect(p.finish().toolCalls.map((c) => c.id)).toEqual(["a", "b"]);
  });

  it("every picture of the newest message goes along", () => {
    const m: ChatMessage[] = [{ role: "user", text: "x", images: Array.from({ length: 9 }, (_, i) => img(i)) }];
    expect(userImagesToSend(m)(m[0] as never)).toHaveLength(9);
  });
});

describe("a model that refuses something", () => {
  const cfg: ProviderConfig = { provider: "custom", baseUrl: "http://localhost:1/v1", model: "llama", thinkingLevel: "high" };
  const req = { system: "s", messages: [{ role: "user" as const, text: "like this", images: [img()] }], tools: [] };
  const done: AssistantTurn = { text: "ok", toolCalls: [], stop: "end_turn" };

  it.each([
    ["OpenRouter", 404, "No endpoints found that support image input"],
    ["a text model", 400, "This model does not support image input"],
    ["llama.cpp", 500, "image input is not supported - hint: you may need to provide the mmproj"],
    ["vLLM", 400, "llama is not a multimodal model: At most 0 image(s) may be provided. Images are not supported"],
  ])("pictures (%s): asks again without them, says so to the person and to the model, and remembers", async (_who, status, said) => {
    const events: StreamEvent[] = [];
    const run = vi.fn(async (_c: ProviderConfig, r: typeof req) => {
      if (r.messages.some((m) => "images" in m && m.images)) throw httpError("X", status, JSON.stringify({ error: { message: said } }));
      return done;
    });
    expect(await adapted(cfg, req, (e) => events.push(e), run as never)).toBe(done);
    expect(events).toEqual([{ type: "notice", text: expect.stringMatching(/cannot see images/) }]);
    expect(run.mock.calls[1]![1].messages[0]!.text).toMatch(/1 image attached here, which this model cannot see/);
    await adapted(cfg, req, () => undefined, run as never);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("a thinking level: asks again without it; other refusals are passed on", async () => {
    const run = vi.fn(async (c: ProviderConfig) => {
      if (c.thinkingLevel) throw httpError("X", 400, '{"error":{"message":"Unrecognized request argument supplied: reasoning_effort"}}');
      return done;
    });
    expect(await adapted(cfg, req, () => undefined, run)).toBe(done);
    await expect(adapted(cfg, req, () => undefined, async () => Promise.reject(httpError("X", 400, '{"error":{"message":"bad schema"}}')))).rejects.toThrow(/bad schema/);
  });

  it("tool screenshots are replaced by a line too", () => {
    const r = withoutImages({ system: "", tools: [], messages: [{ role: "tool", results: [{ id: "1", name: "review_page", content: "c", images: [img(), img()] }] }] });
    expect(r.messages[0]).toEqual({ role: "tool", results: [{ id: "1", name: "review_page", content: expect.stringMatching(/^c\n\n\[2 images/) }] });
  });
});

describe("recovering", () => {
  const call = (id: string) => ({ id, name: "read_file", input: {} });

  it("a call the app never finished gets an answer, so the chat can go on", () => {
    const m: ChatMessage[] = [{ role: "user", text: "x" }, { role: "assistant", text: "", toolCalls: [call("a"), call("b")] }, { role: "tool", results: [{ id: "a", name: "read_file", content: "ok" }] }, { role: "user", text: "y" }];
    const fixed = repairHistory(m);
    expect(fixed).toHaveLength(4);
    expect(fixed[2]).toMatchObject({ role: "tool", results: [{ id: "a", content: "ok" }, { id: "b", isError: true }] });
    expect(repairHistory(fixed)).toBe(fixed);
  });

  it("waits as long as asked, never for a used-up quota or for minutes", () => {
    const err = (kind: ProviderError["kind"], retryAfterMs?: number) => new ProviderError("x", 429, kind, { retryAfterMs });
    expect(retryDelay(err("rate", 5000), 0, [1])).toBe(5000);
    expect(retryDelay(err("busy"), 1, [1, 2])).toBe(2);
    expect(retryDelay(err("busy"), 2, [1, 2])).toBeNull();
    expect(retryDelay(err("rate", 600_000), 0, [1])).toBeNull();
    expect(retryDelay(err("quota"), 0, [1])).toBeNull();
  });

  const run = async (stream: LoopDeps["stream"], provider: ProviderConfig["provider"] = "custom") => {
    const env = { store: { groupChanges: () => [], get: () => undefined } } as never;
    const rt = new ChatRuntime(newThread("s"), {
      stream,
      config: () => ({ provider, model: "m", baseUrl: "http://localhost/v1" }),
      env: () => env,
      system: () => "sys",
      schemaTier: () => "confirm",
      user: () => null,
      ready: async () => true,
      beginGroup: () => undefined,
      endGroup: () => undefined,
      hasStep: () => false,
      undoStep: () => false,
      save: () => undefined,
      retryDelays: [0, 0],
    });
    await rt.send("go");
    return rt;
  };
  const notices = (rt: ChatRuntime) => rt.thread.items.flatMap((i) => (i.kind === "notice" ? [i.text] : []));
  const ok: AssistantTurn = { text: "Done.", toolCalls: [], stop: "end_turn" };

  it("a busy provider is tried again and leaves no trace; one that stays busy ends with its error", async () => {
    let n = 0;
    const rt = await run(async () => {
      if (n++ < 2) throw new ProviderError("X is busy. Try again shortly.", 503, "busy");
      return ok;
    });
    expect(n).toBe(3);
    expect(notices(rt)).toEqual([]);
    expect(rt.status).toBe("idle");
    const down = await run(async () => Promise.reject(new ProviderError("X is busy.", 503, "busy")));
    expect(notices(down)).toEqual(["X is busy."]);
  });

  it("nothing is tried again once part of the reply was shown", async () => {
    let n = 0;
    await run(async (_c, _r, on) => {
      n++;
      on({ type: "text", text: "Hal" });
      throw new ProviderError("Lost.", 0, "network");
    });
    expect(n).toBe(1);
  });

  it("a paused turn goes on without a new message; an empty reply is asked about once", async () => {
    const seen: ChatMessage[][] = [];
    const answers: AssistantTurn[] = [{ text: "Searching.", toolCalls: [], stop: "pause", native: { provider: "anthropic", content: [{ type: "text", text: "Searching." }] } }, ok];
    await run(async (_c, r) => {
      seen.push(r.messages);
      return answers.shift()!;
    });
    expect(seen[1]!.map((m) => m.role)).toEqual(["user", "assistant"]);
    let n = 0;
    const rt = await run(async () => {
      n++;
      return { text: "", toolCalls: [], stop: "end_turn" };
    });
    expect(n).toBe(2);
    expect(notices(rt).at(-1)).toMatch(/empty reply/);
  });

  it("earlier tool results are shortened, the newest stay whole", () => {
    const step = (i: number): ChatMessage => ({ role: "tool", results: [{ id: `${i}`, name: "read_file", content: "z".repeat(5000), images: [img(i)] }] });
    const next = shortenHistory([step(1), step(2), step(3)])!;
    const size = (m: ChatMessage) => (m.role === "tool" ? m.results[0]!.content.length : 0);
    expect(size(next[0]!)).toBeLessThan(600);
    expect([size(next[1]!), size(next[2]!)]).toEqual([5000, 5000]);
    expect(shortenHistory(next)).toBeNull();
  });

  it("two CLI tools at once: the one that failed shows it", async () => {
    const rt = await run(async (_c, _r, on) => {
      on({ type: "tool", id: "1", name: "Read" });
      on({ type: "tool", id: "2", name: "Read" });
      on({ type: "toolDone", id: "1", isError: true });
      on({ type: "toolDone", id: "2" });
      on({ type: "text", text: "Done." });
      return ok;
    }, "agent");
    expect(rt.thread.items.flatMap((i: TranscriptItem) => (i.kind === "tool" ? [i.status] : []))).toEqual(["error", "done"]);
  });
});
