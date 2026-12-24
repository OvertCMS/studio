/**
 * OpenAI's Responses API, for OpenAI itself. Its current models take tools together with reasoning
 * only here: Chat Completions refuses them (GPT-5.4 and later). OpenRouter, DeepSeek and custom
 * servers keep the Chat Completions shape (openai.ts).
 *
 * Nothing is stored at OpenAI (`store: false`): the whole conversation goes with every request, and
 * a reply's own items (its encrypted reasoning, its messages and calls) go back as they came, so the
 * model keeps its reasoning between tool calls. They only go back to the model that wrote them.
 */
import { levelToSend } from "../keys";
import { ProviderError, type AssistantTurn, type ChatMessage, type ProviderConfig, type ProviderRequest, type StopReason, type StreamEvent, type ToolCall, type ToolImage } from "../types";
import { imagesToSend, userImagesToSend } from "./images";
import { OPENAI_URL, openaiHeaders } from "./openai";
import { isTooLong, parseArguments, readSse, request, TOO_LONG, tryJson, type SseEvent } from "./sse";

const NAME = "OpenAI";

type Item = Record<string, unknown> & { type?: string };

const picture = (p: ToolImage) => ({ type: "input_image", image_url: `data:${p.mediaType};base64,${p.data}` });

/** A reply's own items, when they can go back to `model` as they are. */
function nativeItems(m: Extract<ChatMessage, { role: "assistant" }>, model: string): Item[] | null {
  const n = m.native;
  if (n?.provider !== "openai" || n.model !== model || !Array.isArray(n.content) || !n.content.length) return null;
  const items = n.content as Item[];
  // Reasoning without its encrypted text was not kept anywhere: OpenAI could not find it again.
  return items.every((i) => i.type !== "reasoning" || typeof i.encrypted_content === "string") ? items : null;
}

export function toResponsesInput(messages: ChatMessage[], model: string): Item[] {
  const images = imagesToSend(messages);
  const userImages = userImagesToSend(messages);
  return messages.flatMap((m): Item[] => {
    if (m.role === "user") return [{ role: "user", content: [{ type: "input_text", text: m.text }, ...userImages(m).map(picture)] }];
    if (m.role === "assistant") {
      const own = nativeItems(m, model);
      if (own) return own;
      return [
        ...(m.text ? [{ role: "assistant", content: [{ type: "output_text", text: m.text }] }] : []),
        ...m.toolCalls.map((c) => ({ type: "function_call", call_id: c.id, name: c.name, arguments: JSON.stringify(c.input) })),
      ];
    }
    return m.results.map((r) => {
      const said = r.isError ? `ERROR: ${r.content}` : r.content;
      const pics = images(r);
      return { type: "function_call_output", call_id: r.id, output: pics.length ? [{ type: "input_text", text: said }, ...pics.map(picture)] : said };
    });
  });
}

export function buildResponsesRequest(cfg: ProviderConfig, req: ProviderRequest): { url: string; init: RequestInit } {
  const level = levelToSend(cfg);
  const body = {
    model: cfg.model,
    stream: true,
    store: false,
    instructions: req.system,
    input: toResponsesInput(req.messages, cfg.model),
    // Not strict: strict schemas require every field, and most of Studio's tool fields are optional.
    ...(req.tools.length ? { tools: req.tools.map((t) => ({ type: "function", name: t.name, description: t.description, parameters: t.input_schema, strict: false })) } : {}),
    ...(level && level !== "off" ? { reasoning: { effort: level } } : {}),
    ...(req.maxTokens ? { max_output_tokens: req.maxTokens } : {}),
  };
  return { url: `${OPENAI_URL}/responses`, init: { method: "POST", headers: openaiHeaders(cfg), body: JSON.stringify(body) } };
}

type StreamedEvent = {
  type?: string;
  delta?: string;
  output_index?: number;
  item?: Item;
  message?: string;
  code?: string | null;
  error?: { message?: string; code?: string | null } | null;
  response?: { error?: { message?: string; code?: string | null } | null; incomplete_details?: { reason?: string } | null };
};

/** Rebuilds a reply from the Responses API's events. Feed it every event, then call `finish`. */
export class ResponsesParser {
  private text = "";
  private items: Item[] = [];
  private calls = new Map<number, { id: string; name: string; raw: string }>();
  private stop: StopReason | null = null;
  private refused = false;

  constructor(
    private onEvent: (e: StreamEvent) => void = () => undefined,
    private model = "",
  ) {}

  private say(text: string) {
    this.text += text;
    this.onEvent({ type: "text", text });
  }

  push(e: SseEvent) {
    const j = tryJson<StreamedEvent>(e.data);
    if (!j) return;
    const at = j.output_index ?? 0;
    switch (j.type ?? e.event) {
      case "response.output_text.delta":
        if (j.delta) this.say(j.delta);
        break;
      case "response.refusal.delta":
        this.refused = true;
        if (j.delta) this.say(j.delta);
        break;
      case "response.output_item.added":
        if (j.item?.type === "function_call") {
          const call = { id: String(j.item.call_id ?? `call_${at}`), name: String(j.item.name ?? ""), raw: String(j.item.arguments ?? "") };
          this.calls.set(at, call);
          this.onEvent({ type: "tool", id: call.id, name: call.name });
        }
        break;
      case "response.function_call_arguments.delta": {
        const call = this.calls.get(at);
        if (!call) break;
        call.raw += j.delta ?? "";
        this.onEvent({ type: "toolInput", id: call.id, partial: call.raw });
        break;
      }
      case "response.output_item.done":
        if (!j.item) break;
        this.items[at] = j.item;
        if (j.item.type === "function_call") this.calls.set(at, { id: String(j.item.call_id), name: String(j.item.name), raw: String(j.item.arguments ?? "") });
        break;
      case "response.completed":
        this.stop = "end_turn";
        break;
      case "response.incomplete":
        this.stop = j.response?.incomplete_details?.reason === "content_filter" ? "refusal" : "max_tokens";
        break;
      case "response.failed":
      case "error":
        throw failure(j.response?.error ?? j.error ?? { message: j.message, code: j.code });
      default:
        break;
    }
  }

  finish(): AssistantTurn {
    const toolCalls: ToolCall[] = [...this.calls.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, c]) => {
        const { input, invalid } = parseArguments(c.raw);
        return { id: c.id, name: c.name, input, ...(invalid ? { invalid } : {}) };
      });
    const ended = this.stop ?? "max_tokens";
    const stop: StopReason = ended !== "end_turn" ? ended : this.refused ? "refusal" : toolCalls.length ? "tool_use" : "end_turn";
    // Only a whole reply can go back as it came: its items refer to each other.
    const items = ended === "end_turn" && !toolCalls.some((c) => c.invalid) ? this.items.filter(Boolean) : [];
    return { text: this.text, toolCalls, stop, ...(items.length ? { native: { provider: "openai" as const, model: this.model, content: items } } : {}) };
  }
}

function failure(err: { message?: string; code?: string | null }): ProviderError {
  const said = (err.message ?? "an error").slice(0, 160);
  if (err.code === "context_length_exceeded" || isTooLong(said)) return new ProviderError(TOO_LONG, 0, "context");
  if (err.code === "insufficient_quota") return new ProviderError(`${NAME} says this key's quota or balance is used up. Check the plan and billing there.`, 0, "quota");
  if (err.code === "rate_limit_exceeded") return new ProviderError(`${NAME} says the rate limit is reached. Wait a moment.`, 0, "rate");
  if (err.code === "server_error") return new ProviderError(`${NAME} is busy right now. Try again shortly.`, 0, "busy");
  return new ProviderError(`${NAME} stopped the reply: ${said}`, 0, "bad", { detail: err.message });
}

export async function streamResponses(cfg: ProviderConfig, req: ProviderRequest, onEvent: (e: StreamEvent) => void, signal?: AbortSignal): Promise<AssistantTurn> {
  const { url, init } = buildResponsesRequest(cfg, req);
  const res = await request(NAME, url, { ...init, signal }, cfg.model);
  const parser = new ResponsesParser(onEvent, cfg.model);
  await readSse(res, (e) => parser.push(e), signal);
  return parser.finish();
}
