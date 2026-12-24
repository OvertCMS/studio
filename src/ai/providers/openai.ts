/**
 * The OpenAI Chat Completions shape, streamed, with native tool calls. It serves OpenRouter,
 * DeepSeek, and any OpenAI-compatible server at a base URL of the person's choosing (Ollama, LM
 * Studio, LiteLLM, a private gateway), whose key is optional; and OpenAI when the request goes
 * through OvertCMS Cloud, which speaks this shape. Called directly, OpenAI has openaiResponses.ts.
 *
 * OpenRouter's `reasoning_details` are kept with the turn and sent back to the same model unchanged:
 * the models behind it lose their reasoning between tool calls (and some refuse) without them.
 *
 * Tool calls stream as pieces keyed by `index`: the first piece carries the id and name, later
 * pieces append to the JSON arguments. Several calls may stream in one reply.
 *
 * DeepSeek differs in a few ways, handled for it alone (api-docs.deepseek.com, "Thinking Mode"):
 * - Its models think first by default and stream that as `reasoning_content`, which never joins
 *   the reply's text. It is kept with the turn (`native`) and sent back on every assistant message
 *   of a request that carries tools, as DeepSeek requires (it answers 400 otherwise, even for
 *   turns that called no tool). A request without tools leaves it out: DeepSeek ignores it there.
 * - `max_tokens`, when asked for, is held to its limit (384K); unset, DeepSeek's own default
 *   applies (64K when thinking). `tool_choice` and `stream_options` are never sent: forced tool
 *   choices are refused while thinking, and usage always rides on the last chunk.
 * - A reply it stops for lack of capacity (`insufficient_system_resource`) or interrupts
 *   (`aborted`) is an error to retry, so no tool of a half-finished reply runs.
 */
import type { AssistantTurn, ChatMessage, NativeReply, ProviderConfig, ProviderId, ProviderRequest, StopReason, StreamEvent, ToolCall } from "../types";
import { gptVersion, levelToSend } from "../keys";
import { imagesToSend, userImagesToSend } from "./images";
import { ProviderError } from "../types";
import { parseArguments, readSse, request, tryJson, type SseEvent } from "./sse";

export const OPENAI_URL = "https://api.openai.com/v1";
export const OPENROUTER_URL = "https://openrouter.ai/api/v1";
/** DeepSeek's OpenAI-format base URL. */
export const DEEPSEEK_URL = "https://api.deepseek.com";
/** The largest `max_tokens` DeepSeek takes: 384K. */
export const DEEPSEEK_MAX_TOKENS = 393_216;

const NAMES: Partial<Record<ProviderId, string>> = { openai: "OpenAI", deepseek: "DeepSeek", openrouter: "OpenRouter", custom: "The server" };
export const nameOf = (cfg: ProviderConfig) => NAMES[cfg.provider] ?? "The provider";

/** The base URL of an OpenAI-compatible provider, without a trailing slash. */
export function baseOf(cfg: ProviderConfig): string {
  if (cfg.provider === "openai") return OPENAI_URL;
  if (cfg.provider === "openrouter") return OPENROUTER_URL;
  if (cfg.provider === "deepseek") return DEEPSEEK_URL;
  const base = (cfg.baseUrl ?? "").trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(base)) throw new ProviderError("Enter the server's base URL, starting with http:// or https://.", 0, "bad");
  return base;
}

export function openaiHeaders(cfg: ProviderConfig, json = true): Record<string, string> {
  const h: Record<string, string> = {};
  if (json) h["content-type"] = "application/json";
  if (cfg.key) h.authorization = `Bearer ${cfg.key}`;
  if (cfg.provider === "openrouter") h["x-title"] = "OvertCMS Studio";
  return h;
}

type OaMessage =
  | { role: "system" | "user"; content: string }
  | { role: "user"; content: ({ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } })[] }
  | { role: "assistant"; content: string | null; reasoning_content?: string; reasoning_details?: unknown[]; tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[] }
  | { role: "tool"; tool_call_id: string; content: string };

type AssistantMessage = Extract<ChatMessage, { role: "assistant" }>;

/** What DeepSeek keeps with a turn: the reasoning it streamed before the reply. */
export interface DeepSeekNative {
  reasoning_content: string;
}

/** The reasoning DeepSeek streamed with an assistant turn; empty for any other turn. */
export function reasoningOf(m: AssistantMessage): string {
  if (m.native?.provider !== "deepseek") return "";
  const c = m.native.content as Partial<DeepSeekNative> | null | undefined;
  return typeof c?.reasoning_content === "string" ? c.reasoning_content : "";
}

/**
 * The conversation in Chat Completions' shape. With `reasoning` (DeepSeek, with tools), each
 * assistant message also carries its reasoning: the one kept, or an empty one for a turn that has
 * none (another provider's, or a reply stopped before it finished).
 */
export function toOpenAiMessages(system: string, messages: ChatMessage[], reasoning?: (m: AssistantMessage) => string, vision = false, model?: string): OaMessage[] {
  const out: OaMessage[] = [{ role: "system", content: system }];
  const images = imagesToSend(messages);
  const userImages = userImagesToSend(messages);
  for (const m of messages) {
    if (m.role === "user") {
      const pics = vision ? userImages(m) : [];
      if (pics.length) {
        out.push({
          role: "user",
          content: [
            { type: "text", text: m.text },
            ...pics.map((p) => ({ type: "image_url" as const, image_url: { url: `data:${p.mediaType};base64,${p.data}` } })),
          ],
        });
      } else {
        out.push({ role: "user", content: m.text });
      }
    } else if (m.role === "assistant") {
      out.push({
        role: "assistant",
        content: m.text || null,
        ...(reasoning ? { reasoning_content: reasoning(m) } : {}),
        ...(m.native?.provider === "openrouter" && m.native.model === model && Array.isArray(m.native.content) ? { reasoning_details: m.native.content } : {}),
        ...(m.toolCalls.length ? { tool_calls: m.toolCalls.map((c) => ({ id: c.id, type: "function" as const, function: { name: c.name, arguments: JSON.stringify(c.input) } })) } : {}),
      });
    } else {
      for (const r of m.results) out.push({ role: "tool", tool_call_id: r.id, content: r.isError ? `ERROR: ${r.content}` : r.content });
      // Chat Completions takes no pictures in a tool message: they follow, in a user message.
      const pics = vision ? m.results.flatMap((r) => images(r).map((p) => ({ name: r.name, p }))) : [];
      if (pics.length) out.push({ role: "user", content: [{ type: "text", text: `The picture${pics.length > 1 ? "s" : ""} from ${[...new Set(pics.map((x) => x.name))].join(", ")}:` }, ...pics.map((x) => ({ type: "image_url" as const, image_url: { url: `data:${x.p.mediaType};base64,${x.p.data}` } }))] });
    }
  }
  return out;
}

export function buildOpenAiRequest(cfg: ProviderConfig, req: ProviderRequest): { url: string; init: RequestInit } {
  const deepseek = cfg.provider === "deepseek";
  const tools = req.tools.length > 0;
  const sent = levelToSend(cfg);
  const level = sent === "off" ? undefined : sent;
  // Here OpenAI's newer models (GPT-5.4 and later) take tools only with their reasoning off.
  const openaiEffort = tools && (gptVersion(cfg.model) ?? 0) >= 504 ? "none" : level;
  const openrouterEffort = level === "max" ? "xhigh" : level;
  const body = {
    model: cfg.model,
    stream: true,
    // DeepSeek takes text only. Elsewhere pictures go along; adapt.ts steps in when a model refuses them.
    messages: toOpenAiMessages(req.system, req.messages, deepseek && tools ? reasoningOf : undefined, !deepseek, cfg.model),
    ...(tools ? { tools: req.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.input_schema } })) } : {}),
    ...(cfg.provider === "openai" && openaiEffort ? { reasoning_effort: openaiEffort } : {}),
    ...(cfg.provider === "openrouter" && openrouterEffort ? { reasoning: { effort: openrouterEffort } } : {}),
    ...(cfg.provider === "openrouter" && cfg.webSearch ? { plugins: [{ id: "web", max_results: 5 }] } : {}),
    ...(deepseek && req.maxTokens ? { max_tokens: Math.min(DEEPSEEK_MAX_TOKENS, Math.max(1, Math.floor(req.maxTokens))) } : {}),
  };
  return { url: `${baseOf(cfg)}/chat/completions`, init: { method: "POST", headers: openaiHeaders(cfg), body: JSON.stringify(body) } };
}

type ReasoningDetail = Record<string, unknown> & { index?: number };

type Chunk = {
  error?: { message?: string; code?: number | string } | string;
  choices?: { index?: number; delta?: { content?: string | null; reasoning_content?: string | null; reasoning_details?: ReasoningDetail[]; tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[] }; finish_reason?: string | null }[];
};

/** Rebuilds a reply from Chat Completions chunks. Feed it every event, then call `finish`. */
export class OpenAiParser {
  private text = "";
  private reasoning = "";
  private calls = new Map<number, { id: string; name: string; raw: string; named: boolean }>();
  private details: ReasoningDetail[] = [];
  private stop: StopReason | null = null;
  private done = false;

  constructor(
    private onEvent: (e: StreamEvent) => void = () => undefined,
    private name = "The provider",
    /** The provider, for its own differences (DeepSeek's reasoning and finish reasons). */
    private provider?: ProviderId,
    private model?: string,
  ) {}

  push(e: SseEvent) {
    if (e.data.trim() === "[DONE]") {
      this.done = true;
      return;
    }
    const j = tryJson<Chunk>(e.data);
    if (!j) return;
    if (j.error) {
      const message = typeof j.error === "string" ? j.error : (j.error.message ?? "an error");
      const code = typeof j.error === "object" ? Number(j.error.code) : NaN;
      throw new ProviderError(code === 429 ? `${this.name} says the rate limit or quota is reached. Wait a moment.` : `${this.name} stopped the reply: ${message.slice(0, 160)}`, Number.isFinite(code) ? code : 0, code === 429 ? "rate" : "bad");
    }
    const choice = j.choices?.[0];
    if (!choice) return;
    const d = choice.delta;
    // DeepSeek's thinking: kept for the next request, never shown as the reply.
    if (this.provider === "deepseek" && typeof d?.reasoning_content === "string") this.reasoning += d.reasoning_content;
    if (this.provider === "openrouter") for (const r of d?.reasoning_details ?? []) this.keepDetail(r);
    if (d?.content) {
      this.text += d.content;
      this.onEvent({ type: "text", text: d.content });
    }
    for (const t of d?.tool_calls ?? []) {
      let i = t.index ?? 0;
      let call = this.calls.get(i);
      // Some servers number every call 0: a new id with a name is a new call, not more of the last one.
      if (call && t.id && t.function?.name && call.id !== t.id && call.id !== `call_${i}`) {
        const known = [...this.calls].find(([, c]) => c.id === t.id);
        i = known ? known[0] : Math.max(...this.calls.keys()) + 1;
        call = known?.[1];
      }
      if (!call) {
        call = { id: t.id || `call_${i}`, name: t.function?.name ?? "", raw: "", named: false };
        this.calls.set(i, call);
      } else if (t.id && call.id === `call_${i}`) call.id = t.id;
      if (t.function?.name && !call.name) call.name = t.function.name;
      if (call.name && !call.named) {
        call.named = true;
        this.onEvent({ type: "tool", id: call.id, name: call.name });
      }
      if (t.function?.arguments) {
        call.raw += t.function.arguments;
        this.onEvent({ type: "toolInput", id: call.id, partial: call.raw });
      }
    }
    if (choice.finish_reason) {
      if (this.provider === "deepseek" && (choice.finish_reason === "insufficient_system_resource" || choice.finish_reason === "aborted")) {
        throw new ProviderError(choice.finish_reason === "aborted" ? `${this.name} interrupted the reply. Try again shortly.` : `${this.name} ran short of capacity and stopped the reply. Try again shortly.`, 0, "busy");
      }
      this.stop = stopOf(choice.finish_reason);
    }
  }

  /** Joins the streamed pieces of each reasoning detail (same `index` and type) back into one. */
  private keepDetail(piece: ReasoningDetail) {
    const last = this.details.at(-1);
    if (!last || last.index !== piece.index || last.type !== piece.type) {
      this.details.push({ ...piece });
      return;
    }
    for (const [k, v] of Object.entries(piece)) {
      if (v === null || v === undefined) continue;
      last[k] = ["text", "summary", "data"].includes(k) && typeof v === "string" && typeof last[k] === "string" ? last[k] + v : v;
    }
  }

  finish(): AssistantTurn {
    const toolCalls: ToolCall[] = [...this.calls.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, c]) => {
        const { input, invalid } = parseArguments(c.raw);
        return { id: c.id, name: c.name, input, ...(invalid ? { invalid } : {}) };
      });
    let stop = this.stop ?? (this.done ? (toolCalls.length ? "tool_use" : "end_turn") : "max_tokens");
    // Some servers end a tool-calling reply with "stop".
    if (stop === "end_turn" && toolCalls.length) stop = "tool_use";
    const native: NativeReply | null = this.reasoning
      ? { provider: "deepseek", content: { reasoning_content: this.reasoning } satisfies DeepSeekNative }
      : this.details.length
        ? { provider: "openrouter", content: this.details, ...(this.model ? { model: this.model } : {}) }
        : null;
    return { text: this.text, toolCalls, stop, ...(native ? { native } : {}) };
  }
}

function stopOf(r: string): StopReason {
  if (r === "stop") return "end_turn";
  if (r === "tool_calls" || r === "function_call") return "tool_use";
  if (r === "length") return "max_tokens";
  if (r === "content_filter") return "refusal";
  return "other";
}

export async function streamOpenAi(cfg: ProviderConfig, req: ProviderRequest, onEvent: (e: StreamEvent) => void, signal?: AbortSignal): Promise<AssistantTurn> {
  const { url, init } = buildOpenAiRequest(cfg, req);
  const res = await request(nameOf(cfg), url, { ...init, signal }, cfg.model);
  const parser = new OpenAiParser(onEvent, nameOf(cfg), cfg.provider, cfg.model);
  await readSse(res, (e) => parser.push(e), signal);
  return parser.finish();
}

/** Checks the key and returns the provider's model ids. */
export async function listOpenAiModels(cfg: ProviderConfig, signal?: AbortSignal): Promise<string[]> {
  const opts = await listOpenAiModelOptions(cfg, signal);
  return opts.map((m) => m.id);
}

/** Checks the key and returns structured model options (capturing OpenRouter's reasoning metadata when present). */
export async function listOpenAiModelOptions(
  cfg: ProviderConfig,
  signal?: AbortSignal,
): Promise<{ id: string; name?: string; contextWindow?: number; supportsReasoning?: boolean }[]> {
  const name = nameOf(cfg);
  const base = baseOf(cfg);
  // OpenRouter lists models to anyone: its key is checked on its own.
  if (cfg.provider === "openrouter") await request(name, `${base}/key`, { method: "GET", headers: openaiHeaders(cfg, false), signal });
  const res = await request(name, `${base}/models`, { method: "GET", headers: openaiHeaders(cfg, false), signal });
  const j = (await res.json().catch(() => ({}))) as {
    data?: { id?: string; name?: string; context_length?: number; supported_parameters?: string[] }[];
    models?: { id?: string; name?: string; context_length?: number; supported_parameters?: string[] }[];
  };
  const list = j.data ?? j.models ?? [];
  return list
    .map((m) => {
      const id = m.id ?? m.name;
      if (typeof id !== "string" || !id.trim()) return null;
      const supportsReasoning = Array.isArray(m.supported_parameters)
        ? m.supported_parameters.includes("reasoning") || m.supported_parameters.includes("include_reasoning")
        : undefined;
      return {
        id: id.trim(),
        name: typeof m.name === "string" && m.name.trim() ? m.name.trim() : undefined,
        contextWindow: typeof m.context_length === "number" ? m.context_length : undefined,
        supportsReasoning,
      };
    })
    .filter((m): m is NonNullable<typeof m> => m !== null)
    .sort((a, b) => a.id.localeCompare(b.id));
}
