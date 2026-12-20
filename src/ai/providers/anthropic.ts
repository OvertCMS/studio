/**
 * Anthropic's Messages API, called straight from the browser (`anthropic-dangerous-direct-browser-access`)
 * with streaming and native tool use. Raw fetch, no SDK: Studio adds no dependency for this.
 *
 * Replies are rebuilt from the stream's events: text deltas, tool inputs streamed as JSON pieces
 * (`eager_input_streaming`), thinking blocks with their signatures. The assistant's content blocks
 * are kept as they came and sent back unchanged on the next request, as the API requires for
 * thinking blocks. A reply cut short (`max_tokens`) or refused (`refusal`) runs no tools.
 */
import type { AssistantTurn, ChatMessage, ProviderConfig, ProviderRequest, StopReason, StreamEvent, ToolCall } from "../types";
import { ProviderError } from "../types";
import { imagesToSend } from "./images";
import { parseArguments, readSse, request, tryJson, type SseEvent } from "./sse";

export const ANTHROPIC_URL = "https://api.anthropic.com/v1";
export const ANTHROPIC_VERSION = "2026-10-21";
const NAME = "Anthropic";

type Block =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string; signature?: string }
  | { type: "redacted_thinking"; data: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; content: string | ({ type: "text"; text: string } | { type: "image"; source: { type: "base64"; media_type: string; data: string } })[]; is_error?: boolean };

export function anthropicHeaders(cfg: ProviderConfig): Record<string, string> {
  return {
    "content-type": "application/json",
    "x-api-key": cfg.key ?? "",
    "anthropic-version": ANTHROPIC_VERSION,
    "anthropic-dangerous-direct-browser-access": "true",
  };
}

/** The conversation in Anthropic's shape: tool results of a turn together in one user message. */
export function toAnthropicMessages(messages: ChatMessage[]): { role: "user" | "assistant"; content: string | Block[] }[] {
  const out: { role: "user" | "assistant"; content: string | Block[] }[] = [];
  const blocks = (c: string | Block[]): Block[] => (typeof c === "string" ? [{ type: "text", text: c }] : c);
  const images = imagesToSend(messages);
  for (const m of messages) {
    if (m.role === "user") out.push({ role: "user", content: m.text });
    else if (m.role === "assistant") {
      if (m.native?.provider === "anthropic" && Array.isArray(m.native.content) && m.native.content.length) {
        out.push({ role: "assistant", content: m.native.content as Block[] });
        continue;
      }
      const blocks: Block[] = [];
      if (m.text) blocks.push({ type: "text", text: m.text });
      for (const c of m.toolCalls) blocks.push({ type: "tool_use", id: c.id, name: c.name, input: c.input });
      if (blocks.length) out.push({ role: "assistant", content: blocks });
    } else {
      out.push({
        role: "user",
        content: m.results.map((r) => {
          const pics = images(r);
          const content = pics.length ? [{ type: "text" as const, text: r.content }, ...pics.map((p) => ({ type: "image" as const, source: { type: "base64" as const, media_type: p.mediaType, data: p.data } }))] : r.content;
          return { type: "tool_result", tool_use_id: r.id, content, ...(r.isError ? { is_error: true } : {}) };
        }),
      });
    }
  }
  // Two messages of the same role in a row (a reply stopped before it began) become one.
  const merged: typeof out = [];
  for (const m of out) {
    const last = merged.at(-1);
    if (last && last.role === m.role) last.content = [...blocks(last.content), ...blocks(m.content)];
    else merged.push({ ...m });
  }
  return merged;
}


export function buildAnthropicRequest(cfg: ProviderConfig, req: ProviderRequest): { url: string; init: RequestInit } {
  const tools: unknown[] = req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema, eager_input_streaming: true }));
  if (cfg.webSearch) tools.push({ type: "web_search_20250305", name: "web_search", max_uses: 5 });
  const body = {
    model: cfg.model,
    max_tokens: req.maxTokens ?? 16000,
    stream: true,
    // The tools and the system prompt (rules + site digest) are the same on every step of a turn:
    // cached, so each step after the first reads them at the cached rate.
    system: [{ type: "text", text: req.system, cache_control: { type: "ephemeral" } }],
    messages: toAnthropicMessages(req.messages),
    ...(tools.length ? { tools } : {}),
  };
  return { url: `${ANTHROPIC_URL}/messages`, init: { method: "POST", headers: anthropicHeaders(cfg), body: JSON.stringify(body) } };
}

/** Rebuilds a reply from Anthropic's stream events. Feed it every event, then call `finish`. */
export class AnthropicParser {
  private blocks: (Block & { raw?: string })[] = [];
  private stop: StopReason = "other";
  private stopped = false;

  constructor(private onEvent: (e: StreamEvent) => void = () => undefined) {}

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
        } else if (d.type === "input_json_delta" && block.type === "tool_use") {
          block.raw = (block.raw ?? "") + String(d.partial_json ?? "");
          this.onEvent({ type: "toolInput", id: block.id, partial: block.raw });
        } else if (d.type === "thinking_delta" && block.type === "thinking") block.thinking += String(d.thinking ?? "");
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
        native.push({ type: "text", text: b.text });
      } else native.push(b);
    }
    // A stream that ended without saying why was cut off.
    const stop: StopReason = this.stopped || this.stop !== "other" ? this.stop : "max_tokens";
    return { text, toolCalls, stop, native: { provider: "anthropic", content: native } };
  }
}

function stopOf(r: string): StopReason {
  if (r === "end_turn" || r === "stop_sequence") return "end_turn";
  if (r === "tool_use") return "tool_use";
  if (r === "max_tokens" || r === "model_context_window_exceeded") return "max_tokens";
  if (r === "refusal") return "refusal";
  return "other";
}

export async function streamAnthropic(cfg: ProviderConfig, req: ProviderRequest, onEvent: (e: StreamEvent) => void, signal?: AbortSignal): Promise<AssistantTurn> {
  const { url, init } = buildAnthropicRequest(cfg, req);
  const res = await request(NAME, url, { ...init, signal }, cfg.model);
  const parser = new AnthropicParser(onEvent);
  await readSse(res, (e) => parser.push(e), signal);
  return parser.finish();
}

/** Checks the key (the models list costs nothing) and returns the models it can use. */
export async function listAnthropicModels(cfg: ProviderConfig, signal?: AbortSignal): Promise<string[]> {
  const res = await request(NAME, `${ANTHROPIC_URL}/models?limit=100`, { method: "GET", headers: anthropicHeaders(cfg), signal });
  const j = (await res.json().catch(() => ({}))) as { data?: { id?: string }[] };
  return (j.data ?? []).map((m) => m.id).filter((id): id is string => typeof id === "string");
}
