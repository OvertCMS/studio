/**
 * Anthropic's Messages API, called straight from the browser (`anthropic-dangerous-direct-browser-access`)
 * with streaming and native tool use. Raw fetch, no SDK: Studio adds no dependency for this.
 *
 * Replies are rebuilt from the stream's events: text deltas, tool inputs streamed as JSON pieces
 * (`eager_input_streaming`), thinking blocks with their signatures. The assistant's content blocks
 * are kept as they came and sent back unchanged on the next request, as the API requires for
 * thinking blocks and for its own web searches. A reply cut short (`max_tokens`) or refused
 * (`refusal`) runs no tools.
 *
 * Claude 5.5 and later tie each thinking block to everything sent before it (the system prompt, the
 * tools, every earlier message) and refuse the request when any of that changed. Studio's system
 * prompt describes the site as it is, so it changes between prompts. Each reply is therefore kept
 * with a fingerprint of what came before it, and its thinking goes back only while that still
 * matches: always within a turn, and across turns when the site stayed the same.
 */
import type { AssistantTurn, ChatMessage, ProviderConfig, ProviderRequest, StopReason, StreamEvent, ToolCall, ToolImage } from "../types";
import { ProviderError } from "../types";
import { claudeCaps, levelToSend } from "../keys";
import { steadyImagesToSend, userImagesToSend } from "./images";
import { parseArguments, readSse, request, tryJson, type SseEvent } from "./sse";

export const ANTHROPIC_URL = "https://api.anthropic.com/v1";
export const ANTHROPIC_VERSION = "2026-10-21";
const NAME = "Anthropic";

type CacheControl = { type: "ephemeral" };

type Picture = { type: "image"; source: { type: "base64"; media_type: string; data: string } };
type Block =
  | { type: "text"; text: string; citations?: unknown[]; cache_control?: CacheControl }
  | (Picture & { cache_control?: CacheControl })
  | { type: "thinking"; thinking: string; signature?: string }
  | { type: "redacted_thinking"; data: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  /** Anthropic's own web search: its call, and (below) its result, whose content is encrypted. */
  | { type: "server_tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "web_search_tool_result"; tool_use_id: string; content: unknown }
  | { type: "tool_result"; tool_use_id: string; content: string | ({ type: "text"; text: string } | Picture)[]; is_error?: boolean; cache_control?: CacheControl };

export type AnthropicMessage = { role: "user" | "assistant"; content: Block[] };

export function anthropicHeaders(cfg: ProviderConfig): Record<string, string> {
  return {
    "content-type": "application/json",
    "x-api-key": cfg.key ?? "",
    "anthropic-version": ANTHROPIC_VERSION,
    "anthropic-dangerous-direct-browser-access": "true",
  };
}

/** A running fingerprint (cyrb53): not for security, only to see that a conversation did not change. */
class Fingerprint {
  private a = 0xdeadbeef;
  private b = 0x41c6ce57;
  add(text: string): this {
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      this.a = Math.imul(this.a ^ c, 2654435761);
      this.b = Math.imul(this.b ^ c, 1597334677);
    }
    return this;
  }
  get value(): string {
    const a = Math.imul(this.a ^ (this.a >>> 16), 2246822507) ^ Math.imul(this.b ^ (this.b >>> 13), 3266489909);
    const b = Math.imul(this.b ^ (this.b >>> 16), 2246822507) ^ Math.imul(this.a ^ (this.a >>> 13), 3266489909);
    return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
  }
}

const isThinking = (b: Block) => b.type === "thinking" || b.type === "redacted_thinking";

/**
 * The blocks of a kept reply that can go back: no empty text (the API refuses it), no thinking
 * without its signature (the reply was cut before it ended), and no web search left without its
 * result unless the API can still finish it (`open`).
 */
function replayable(content: Block[], answered: Set<string>, open: boolean): { blocks: Block[]; altered: boolean } {
  const blocks = content.filter((b) => {
    if (b.type === "text") return Boolean((b as { text?: string }).text);
    if (b.type === "thinking") return Boolean((b as { signature?: string }).signature);
    if (b.type === "server_tool_use") return open || answered.has((b as { id: string }).id);
    return true;
  });
  return { blocks, altered: blocks.length !== content.length };
}

/** The conversation in Anthropic's shape, and the fingerprint of all of it (`seed`: the system prompt and tools). */
function conversation(messages: ChatMessage[], seed: string, checked = true): { list: AnthropicMessage[]; prefix: string } {
  const images = steadyImagesToSend(messages);
  const userImages = userImagesToSend(messages);
  const nativeOf = (m: ChatMessage): Block[] | null => (m.role === "assistant" && m.native?.provider === "anthropic" && Array.isArray(m.native.content) && m.native.content.length ? (m.native.content as Block[]) : null);
  const answered = new Set(messages.flatMap((m) => nativeOf(m) ?? []).flatMap((b) => ("tool_use_id" in b && typeof b.tool_use_id === "string" ? [b.tool_use_id] : [])));
  const print = new Fingerprint().add(seed);
  const out: (AnthropicMessage & { stale?: boolean })[] = [];
  messages.forEach((m, i) => {
    let content: Block[] = [];
    let stale = false;
    if (m.role === "user") {
      content = [...userImages(m).map(picture), ...(m.text ? [{ type: "text" as const, text: m.text }] : [])];
    } else if (m.role === "assistant") {
      const native = nativeOf(m);
      if (native) {
        const last = i === messages.length - 1 || (i === messages.length - 2 && messages[i + 1]!.role === "tool");
        const kept = replayable(native, answered, last);
        content = kept.blocks;
        stale = checked && (kept.altered || m.native!.prefix !== print.value);
      } else {
        if (m.text) content.push({ type: "text", text: m.text });
        for (const c of m.toolCalls) content.push({ type: "tool_use", id: c.id, name: c.name, input: c.input });
      }
    } else {
      content = m.results.map((r) => {
        const pics = images(r);
        return { type: "tool_result", tool_use_id: r.id, content: pics.length ? [{ type: "text" as const, text: r.content }, ...pics.map(picture)] : r.content, ...(r.isError ? { is_error: true } : {}) };
      });
    }
    if (!content.length) return;
    const role = m.role === "assistant" ? "assistant" : "user";
    print.add(role).add(JSON.stringify(content.filter((b) => !isThinking(b))));
    out.push({ role, content, stale });
  });
  // Thinking goes back as one unbroken run up to the newest: all of it before the last stale reply is left out.
  let from = out.length;
  while (from > 0 && !(out[from - 1]!.stale && out[from - 1]!.content.some(isThinking))) from--;
  const list: AnthropicMessage[] = [];
  out.forEach((m, i) => {
    const content = i < from ? m.content.filter((b) => !isThinking(b)) : m.content;
    if (!content.length) return;
    // Two messages of the same role in a row (a reply stopped before it began) become one.
    const last = list.at(-1);
    if (last?.role === m.role) last.content = [...last.content, ...content];
    else list.push({ role: m.role, content });
  });
  return { list, prefix: print.value };
}

const picture = (p: ToolImage) => ({ type: "image" as const, source: { type: "base64" as const, media_type: p.mediaType, data: p.data } });

/** The conversation in Anthropic's shape: tool results of a turn together in one user message. */
export function toAnthropicMessages(messages: ChatMessage[], cacheBreakpoint = false, seed = ""): AnthropicMessage[] {
  const { list } = conversation(messages, seed);
  return cacheBreakpoint ? withBreakpoint(list) : list;
}

/**
 * A second ephemeral cache breakpoint on the latest user or tool-result turn, so every step of a
 * multi-step build reuses the cached conversation prefix instead of paying the full input rate.
 */
function withBreakpoint(list: AnthropicMessage[]): AnthropicMessage[] {
  const at = list.findLastIndex((m) => m.role === "user");
  const tail = list[at]?.content.at(-1);
  if (!tail || !["text", "image", "tool_result"].includes(tail.type)) return list;
  return list.map((m, i) => (i === at ? { ...m, content: [...m.content.slice(0, -1), { ...tail, cache_control: { type: "ephemeral" } } as Block] } : m));
}

const ANTHROPIC_THINKING_BUDGETS: Record<string, number> = { low: 4096, medium: 10000, high: 24000 };

export function buildAnthropicRequest(cfg: ProviderConfig, req: ProviderRequest): { url: string; init: RequestInit; prefix: string } {
  const caps = claudeCaps(cfg.model);
  const tools: unknown[] = req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema, eager_input_streaming: true }));
  if (cfg.webSearch) {
    // Called directly, not from Anthropic's code runner: every step is then in the reply, to be sent back as it came.
    tools.push(caps.adaptive ? { type: "web_search_20260318", name: "web_search", max_uses: 5, allowed_callers: ["direct"] } : { type: "web_search_20250305", name: "web_search", max_uses: 5 });
  }
  const level = levelToSend(cfg);
  const maxTokens = Math.min(caps.maxOutput, req.maxTokens ?? caps.maxOutput);
  // The budget has to stay under max_tokens, with room for the reply itself.
  const budget = !caps.adaptive && level && level !== "off" ? Math.min(ANTHROPIC_THINKING_BUDGETS[level] ?? 10000, maxTokens - 4096) : 0;
  const { list, prefix } = conversation(req.messages, JSON.stringify([req.system, tools]), caps.checksReasoning);
  const body = {
    model: cfg.model,
    max_tokens: maxTokens,
    stream: true,
    // The tools and the system prompt (rules + site digest) are frozen for the turn and cached,
    // plus a second cache breakpoint on the latest user/tool turn.
    system: [{ type: "text", text: req.system, cache_control: { type: "ephemeral" } }],
    messages: withBreakpoint(list),
    ...(caps.adaptive && level && level !== "off"
      ? { thinking: { type: "adaptive" }, output_config: { effort: level } }
      : caps.thinksByDefault && level === "off"
        ? { thinking: { type: "disabled" } }
        : budget >= 1024
          ? { thinking: { type: "enabled", budget_tokens: budget } }
          : {}),
    ...(tools.length ? { tools } : {}),
  };
  return { url: `${ANTHROPIC_URL}/messages`, init: { method: "POST", headers: anthropicHeaders(cfg), body: JSON.stringify(body) }, prefix };
}

/** Rebuilds a reply from Anthropic's stream events. Feed it every event, then call `finish`. */
export class AnthropicParser {
  private blocks: (Block & { raw?: string })[] = [];
  private stop: StopReason = "other";
  private stopped = false;

  constructor(
    private onEvent: (e: StreamEvent) => void = () => undefined,
    /** Kept with the reply: the fingerprint of the request it answers. */
    private prefix?: string,
  ) {}

  push(e: SseEvent) {
    const j = tryJson<Record<string, unknown>>(e.data);
    if (!j) return;
    const type = (j.type as string | undefined) ?? e.event;
    switch (type) {
      case "content_block_start": {
        const index = j.index as number;
        const b = j.content_block as Record<string, unknown>;
        if (b.type === "text") this.blocks[index] = { type: "text", text: String(b.text ?? "") };
        else if (b.type === "thinking") this.blocks[index] = { type: "thinking", thinking: String(b.thinking ?? ""), signature: typeof b.signature === "string" ? b.signature : undefined };
        else if (b.type === "redacted_thinking") this.blocks[index] = { type: "redacted_thinking", data: String(b.data ?? "") };
        else if (b.type === "tool_use") {
          this.blocks[index] = { type: "tool_use", id: String(b.id), name: String(b.name), input: {}, raw: "" };
          this.onEvent({ type: "tool", id: String(b.id), name: String(b.name) });
        } else {
          // Anthropic's own tools (and any block added since): kept whole, as it must go back as it came.
          this.blocks[index] = { ...(b as unknown as Block), ...(b.type === "server_tool_use" ? { raw: "" } : {}) };
        }
        if (b.type === "text" && b.text) this.onEvent({ type: "text", text: String(b.text) });
        break;
      }
      case "content_block_delta": {
        const block = this.blocks[j.index as number];
        const d = j.delta as Record<string, unknown>;
        if (!block || !d) break;
        if (d.type === "text_delta" && block.type === "text") {
          block.text += String(d.text ?? "");
          this.onEvent({ type: "text", text: String(d.text ?? "") });
        } else if (d.type === "input_json_delta" && (block.type === "tool_use" || block.type === "server_tool_use")) {
          block.raw = (block.raw ?? "") + String(d.partial_json ?? "");
          if (block.type === "tool_use") this.onEvent({ type: "toolInput", id: block.id, partial: block.raw });
        } else if (d.type === "citations_delta" && block.type === "text") block.citations = [...(block.citations ?? []), d.citation];
        else if (d.type === "thinking_delta" && block.type === "thinking") block.thinking += String(d.thinking ?? "");
        else if (d.type === "signature_delta" && block.type === "thinking") block.signature = (block.signature ?? "") + String(d.signature ?? "");
        break;
      }
      case "message_delta": {
        const r = (j.delta as { stop_reason?: string } | undefined)?.stop_reason;
        if (r) this.stop = stopOf(r);
        break;
      }
      case "message_stop":
        this.stopped = true;
        break;
      case "error": {
        const err = j.error as { type?: string; message?: string } | undefined;
        const kind = err?.type === "overloaded_error" || err?.type === "api_error" ? "busy" : err?.type === "rate_limit_error" ? "rate" : "bad";
        throw new ProviderError(kind === "busy" ? "Anthropic is busy right now. Try again shortly." : kind === "rate" ? "Anthropic says the rate limit is reached. Wait a moment." : `Anthropic stopped the reply: ${(err?.message ?? "an error").slice(0, 160)}`, 0, kind);
      }
      default:
        break;
    }
  }

  finish(): AssistantTurn {
    const toolCalls: ToolCall[] = [];
    const native: Block[] = [];
    let text = "";
    for (const b of this.blocks) {
      if (!b) continue;
      if (b.type === "tool_use") {
        const { input, invalid } = parseArguments(b.raw ?? "");
        toolCalls.push({ id: b.id, name: b.name, input, ...(invalid ? { invalid } : {}) });
        native.push({ type: "tool_use", id: b.id, name: b.name, input });
      } else if (b.type === "text") {
        text += b.text;
        native.push(b);
      } else if (b.type === "server_tool_use") {
        const { raw, ...call } = b;
        native.push(raw ? { ...call, input: parseArguments(raw).input } : { ...call, input: call.input ?? {} });
      } else native.push(b);
    }
    // A stream that ended without message_stop and without a stop_reason was cut off mid-flight.
    const stop: StopReason = this.stopped ? (this.stop === "other" ? "end_turn" : this.stop) : this.stop !== "other" ? this.stop : "max_tokens";
    return { text, toolCalls, stop, native: { provider: "anthropic", content: native, ...(this.prefix !== undefined ? { prefix: this.prefix } : {}) } };
  }
}

function stopOf(r: string): StopReason {
  if (r === "end_turn" || r === "stop_sequence") return "end_turn";
  if (r === "pause_turn") return "pause";
  if (r === "tool_use") return "tool_use";
  if (r === "max_tokens" || r === "model_context_window_exceeded") return "max_tokens";
  if (r === "refusal") return "refusal";
  return "other";
}

export async function streamAnthropic(cfg: ProviderConfig, req: ProviderRequest, onEvent: (e: StreamEvent) => void, signal?: AbortSignal): Promise<AssistantTurn> {
  const { url, init, prefix } = buildAnthropicRequest(cfg, req);
  const res = await request(NAME, url, { ...init, signal }, cfg.model);
  const parser = new AnthropicParser(onEvent, prefix);
  await readSse(res, (e) => parser.push(e), signal);
  return parser.finish();
}

/** Checks the key (the models list costs nothing) and returns the models it can use. */
export async function listAnthropicModels(cfg: ProviderConfig, signal?: AbortSignal): Promise<string[]> {
  const res = await request(NAME, `${ANTHROPIC_URL}/models?limit=100`, { method: "GET", headers: anthropicHeaders(cfg), signal });
  const j = (await res.json().catch(() => ({}))) as { data?: { id?: string }[] };
  return (j.data ?? []).map((m) => m.id).filter((id): id is string => typeof id === "string");
}
