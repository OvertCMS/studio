/**
 * Google Gemini's streamGenerateContent (SSE), with function declarations. The key goes in the
 * `x-goog-api-key` header, never in the address.
 *
 * Gemini sends each function call whole (several may come in one reply). Parts carrying a
 * `thoughtSignature` are kept as they came and replayed unchanged, as Gemini requires for
 * function calling with thinking models.
 */
import type { AssistantTurn, ChatMessage, JsonSchema, ProviderConfig, ProviderRequest, StopReason, StreamEvent, ToolCall } from "../types";
import { levelToSend } from "../keys";
import { imagesToSend, userImagesToSend } from "./images";
import { ProviderError } from "../types";
import { isTooLong, readSse, request, TOO_LONG, tryJson, type SseEvent } from "./sse";

export const GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta";
const NAME = "Gemini";

type Part = { text?: string; inlineData?: { mimeType: string; data: string }; thought?: boolean; thoughtSignature?: string; functionCall?: { id?: string; name: string; args?: Record<string, unknown> }; functionResponse?: { id?: string; name: string; response: Record<string, unknown> } };
type Content = { role: "user" | "model"; parts: Part[] };

export function geminiHeaders(cfg: ProviderConfig, json = true): Record<string, string> {
  return { ...(json ? { "content-type": "application/json" } : {}), "x-goog-api-key": cfg.key ?? "" };
}

const modelPath = (model: string) => `models/${encodeURIComponent(model.replace(/^models\//, ""))}`;

/** A JSON Schema without the keywords Gemini's function declarations do not take. */
function cleanSchema(s: JsonSchema): JsonSchema {
  const out: JsonSchema = {};
  if (s.type !== undefined) out.type = s.type;
  if (s.description) out.description = s.description;
  if (s.enum) out.enum = s.enum;
  if (s.properties) out.properties = Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, cleanSchema(v)]));
  if (s.required?.length) out.required = s.required;
  if (s.items) out.items = cleanSchema(s.items);
  for (const k of ["minimum", "maximum", "minItems", "maxItems"] as const) if (s[k] !== undefined) out[k] = s[k];
  return out;
}

export function toGeminiContents(messages: ChatMessage[]): Content[] {
  const out: Content[] = [];
  const images = imagesToSend(messages);
  const userImages = userImagesToSend(messages);
  for (const m of messages) {
    if (m.role === "user") {
      const pics = userImages(m);
      out.push({
        role: "user",
        parts: [{ text: m.text }, ...pics.map((p) => ({ inlineData: { mimeType: p.mediaType, data: p.data } }))],
      });
    } else if (m.role === "assistant") {
      if (m.native?.provider === "gemini" && Array.isArray(m.native.content) && m.native.content.length) {
        out.push({ role: "model", parts: m.native.content as Part[] });
        continue;
      }
      const parts: Part[] = [];
      if (m.text) parts.push({ text: m.text });
      for (const c of m.toolCalls) parts.push({ functionCall: { name: c.name, args: c.input } });
      if (parts.length) out.push({ role: "model", parts });
    } else {
      out.push({
        role: "user",
        parts: [
          ...m.results.map((r) => ({ functionResponse: { ...(r.id.startsWith("gemini_") ? {} : { id: r.id }), name: r.name, response: r.isError ? { error: r.content } : { result: r.content } } })),
          ...m.results.flatMap((r) => images(r).map((p) => ({ inlineData: { mimeType: p.mediaType, data: p.data } }))),
        ],
      });
    }
  }
  // Two contents of the same role in a row (a reply stopped before it began) become one.
  const merged: Content[] = [];
  for (const c of out) {
    const last = merged.at(-1);
    if (last && last.role === c.role) last.parts = [...last.parts, ...c.parts];
    else merged.push({ role: c.role, parts: [...c.parts] });
  }
  return merged;
}

/** Gemini 2.5 takes a token budget (24576 is the most every 2.5 model accepts); later ones take a level by name. */
const GEMINI_THINKING_BUDGETS: Record<string, number> = { off: 0, minimal: 1024, low: 2048, medium: 8192, high: 24576 };

function thinkingConfig(cfg: ProviderConfig): Record<string, unknown> | undefined {
  const level = levelToSend(cfg);
  if (!level) return undefined;
  if (/gemini-2\.5/.test(cfg.model)) return { thinkingBudget: GEMINI_THINKING_BUDGETS[level] ?? 24576 };
  return level === "off" ? undefined : { thinkingLevel: level };
}

export function buildGeminiRequest(cfg: ProviderConfig, req: ProviderRequest): { url: string; init: RequestInit } {
  const genCfg: Record<string, unknown> = {};
  if (req.maxTokens) genCfg.maxOutputTokens = req.maxTokens;
  const thinking = thinkingConfig(cfg);
  if (thinking) genCfg.thinkingConfig = thinking;
  const body = {
    systemInstruction: { parts: [{ text: req.system }] },
    contents: toGeminiContents(req.messages),
    ...(req.tools.length ? { tools: [{ functionDeclarations: req.tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: cleanSchema(t.input_schema) })) }] } : {}),
    ...(Object.keys(genCfg).length ? { generationConfig: genCfg } : {}),
  };
  return { url: `${GEMINI_URL}/${modelPath(cfg.model)}:streamGenerateContent?alt=sse`, init: { method: "POST", headers: geminiHeaders(cfg), body: JSON.stringify(body) } };
}

/** Rebuilds a reply from Gemini's streamed responses. Feed it every event, then call `finish`. */
export class GeminiParser {
  private parts: Part[] = [];
  private calls: ToolCall[] = [];
  private text = "";
  private stop: StopReason | null = null;
  private n = 0;

  constructor(private onEvent: (e: StreamEvent) => void = () => undefined) {}

  push(e: SseEvent) {
    const j = tryJson<{ error?: { message?: string; code?: number; status?: string }; promptFeedback?: { blockReason?: string }; candidates?: { content?: { parts?: Part[] }; finishReason?: string }[] }>(e.data);
    if (!j) return;
    if (j.error) {
      const code = j.error.code ?? 0;
      if (isTooLong(j.error.message ?? "")) throw new ProviderError(TOO_LONG, code, "context");
      throw new ProviderError(code === 429 ? "Gemini says the rate limit or quota is reached. Wait a moment." : `Gemini stopped the reply: ${(j.error.message ?? "an error").slice(0, 160)}`, code, code === 429 ? "rate" : "bad");
    }
    if (j.promptFeedback?.blockReason) this.stop = "refusal";
    const c = j.candidates?.[0];
    if (!c) return;
    for (const p of c.content?.parts ?? []) {
      if (p.functionCall) {
        const id = p.functionCall.id || `gemini_${++this.n}`;
        this.calls.push({ id, name: p.functionCall.name, input: p.functionCall.args ?? {} });
        this.parts.push(p);
        this.onEvent({ type: "tool", id, name: p.functionCall.name });
      } else if (typeof p.text === "string") {
        if (!p.thought) {
          this.text += p.text;
          if (p.text) this.onEvent({ type: "text", text: p.text });
        }
        const last = this.parts.at(-1);
        // Plain text pieces join up; a part with a thought or a signature stays as it came.
        if (last && typeof last.text === "string" && !last.thought && !p.thought && !last.thoughtSignature && !p.thoughtSignature && !last.functionCall) last.text += p.text;
        else this.parts.push({ ...p });
      } else if (p.thoughtSignature) this.parts.push(p);
    }
    if (c.finishReason) this.stop = stopOf(c.finishReason);
  }

  finish(): AssistantTurn {
    let stop = this.stop ?? "max_tokens";
    if (stop === "end_turn" && this.calls.length) stop = "tool_use";
    return { text: this.text, toolCalls: this.calls, stop, native: { provider: "gemini", content: this.parts.filter((p) => p.text !== "" || p.thoughtSignature) } };
  }
}

function stopOf(r: string): StopReason {
  if (r === "STOP") return "end_turn";
  if (r === "MAX_TOKENS") return "max_tokens";
  if (["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "IMAGE_SAFETY"].includes(r)) return "refusal";
  return "other";
}

export async function streamGemini(cfg: ProviderConfig, req: ProviderRequest, onEvent: (e: StreamEvent) => void, signal?: AbortSignal): Promise<AssistantTurn> {
  const { url, init } = buildGeminiRequest(cfg, req);
  const res = await request(NAME, url, { ...init, signal }, cfg.model);
  const parser = new GeminiParser(onEvent);
  await readSse(res, (e) => parser.push(e), signal);
  return parser.finish();
}

/** Checks the key and returns the models that can generate content. */
export async function listGeminiModels(cfg: ProviderConfig, signal?: AbortSignal): Promise<string[]> {
  const res = await request(NAME, `${GEMINI_URL}/models?pageSize=200`, { method: "GET", headers: geminiHeaders(cfg, false), signal });
  const j = (await res.json().catch(() => ({}))) as { models?: { name?: string; supportedGenerationMethods?: string[] }[] };
  return (j.models ?? [])
    .filter((m) => !m.supportedGenerationMethods || m.supportedGenerationMethods.includes("generateContent"))
    .map((m) => (m.name ?? "").replace(/^models\//, ""))
    .filter(Boolean)
    .sort();
}
