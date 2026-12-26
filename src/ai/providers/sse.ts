/**
 * What every provider adapter shares: a Server-Sent Events decoder that copes with events split
 * across network chunks, reading a streamed response, and turning HTTP and network failures into
 * one short, plain, redacted sentence.
 */
import { redact } from "../keys";
import { ProviderError } from "../types";

export interface SseEvent {
  event: string;
  data: string;
}

/**
 * Decodes an SSE stream fed in arbitrary pieces: an event (or a line, or a character pair such as
 * "\r\n") may be split across chunks; complete events come out in order.
 */
export class SseDecoder {
  private buffer = "";

  push(chunk: string): SseEvent[] {
    this.buffer += chunk;
    const out: SseEvent[] = [];
    for (;;) {
      const m = /\r\n\r\n|\n\n|\r\r/.exec(this.buffer);
      if (!m) break;
      const block = this.buffer.slice(0, m.index);
      this.buffer = this.buffer.slice(m.index + m[0].length);
      const e = parseBlock(block);
      if (e) out.push(e);
    }
    return out;
  }

  /** The last event, when the stream ended without a blank line after it. */
  end(): SseEvent[] {
    const rest = this.buffer;
    this.buffer = "";
    const e = parseBlock(rest);
    return e ? [e] : [];
  }
}

function parseBlock(block: string): SseEvent | null {
  let event = "message";
  const data: string[] = [];
  for (const line of block.split(/\r\n|\n|\r/)) {
    if (!line || line.startsWith(":")) continue;
    const i = line.indexOf(":");
    const field = i < 0 ? line : line.slice(0, i);
    const value = i < 0 ? "" : line.slice(i + 1).replace(/^ /, "");
    if (field === "event") event = value;
    else if (field === "data") data.push(value);
  }
  return data.length ? { event, data: data.join("\n") } : null;
}

/** Feeds a fetch response's body to `onEvent`, event by event. */
export async function readSse(res: Response, onEvent: (e: SseEvent) => void, signal?: AbortSignal): Promise<void> {
  if (!res.body) {
    const decoder = new SseDecoder();
    for (const e of [...decoder.push(await res.text()), ...decoder.end()]) onEvent(e);
    return;
  }
  const reader = res.body.getReader();
  const text = new TextDecoder();
  const decoder = new SseDecoder();
  try {
    for (;;) {
      if (signal?.aborted) throw new ProviderError("Stopped.", 0, "aborted");
      const { value, done } = await reader.read().catch((err: unknown) => {
        const e = networkError("the provider", err, signal);
        throw e.kind === "aborted" ? e : new ProviderError("The connection dropped before the reply was finished. Check your connection, then try again.", 0, "network");
      });
      if (done) break;
      for (const e of decoder.push(text.decode(value, { stream: true }))) onEvent(e);
    }
    for (const e of [...decoder.push(text.decode()), ...decoder.end()]) onEvent(e);
  } finally {
    reader.releaseLock();
  }
}

/** A JSON value, or undefined when the text is not JSON. */
export function tryJson<T = unknown>(text: string): T | undefined {
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}

/** The provider's own error message in a JSON error body, when there is one. */
export function messageOf(body: string): string | undefined {
  const j = tryJson<{ error?: { message?: string } | string; message?: string }>(body);
  const m = typeof j?.error === "string" ? j.error : (j?.error?.message ?? j?.message);
  return typeof m === "string" && m.trim() ? m.trim() : undefined;
}

const short = (text: string, max = 180) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

export const TOO_LONG = "This chat is too long for the model. Start a new chat, or choose a model with a larger context window.";

/** Whether a provider's message says the conversation is over the model's context window. */
export const isTooLong = (message: string) =>
  /prompt is too long|context[ _]length|context window|maximum context|too many (?:input |total )?tokens|input token count.{0,40}exceeds|request too large|reduce the length/i.test(message);

/** A Retry-After header in milliseconds (seconds or a date). */
function waitOf(header?: string | null): number | undefined {
  if (!header) return undefined;
  const s = Number(header);
  if (Number.isFinite(s)) return Math.max(0, s * 1000);
  const at = Date.parse(header);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined;
}

/** One short sentence for an HTTP failure of a provider, never with a key in it. */
export function httpError(provider: string, status: number, body: string, model?: string, retryAfter?: string | null): ProviderError {
  const own = messageOf(body);
  const retryAfterMs = waitOf(retryAfter);
  const info = { ...(own ? { detail: redact(own).slice(0, 600) } : {}), ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
  if (status === 413 || (status === 400 && own && isTooLong(own))) return new ProviderError(TOO_LONG, status, "context", info);
  if ((status === 429 || status === 402) && own && /insufficient_quota|exceeded your current quota|billing|credit balance|insufficient (?:balance|credits)/i.test(`${own} ${body.slice(0, 2000)}`))
    return new ProviderError(`${provider} says this key's quota or balance is used up. Check the plan and billing there.`, status, "quota", info);
  const said = own ? ` ${short(redact(own))}` : "";
  if (status === 401) return new ProviderError(`${provider} refused the key. Check it, or paste a new one.`, status, "auth");
  if (status === 403) return new ProviderError(`${provider} did not allow this key to do that.${said}`, status, "forbidden");
  if (status === 429) return new ProviderError(`${provider} says the rate limit or quota is reached. Wait a moment, or check the plan.`, status, "rate", info);
  if (status === 404) return new ProviderError(model ? `${provider} has no model "${model}".${said}` : `${provider} answered "not found".${said}`, status, "notFound", info);
  if (status >= 500) return new ProviderError(`${provider} is busy or unavailable (${status}). Try again shortly.`, status, "busy", info);
  return new ProviderError(`${provider} refused the request (${status}).${said}`, status, "bad", info);
}

/** One short sentence for a request that never got an answer (offline, blocked, CORS). */
export function networkError(provider: string, err: unknown, signal?: AbortSignal): ProviderError {
  if (signal?.aborted || (err instanceof DOMException && err.name === "AbortError")) return new ProviderError("Stopped.", 0, "aborted");
  if (err instanceof ProviderError) return err;
  return new ProviderError(`Could not reach ${provider.replace(/^The /, "the ")}. Check the address and your connection, and that the server allows requests from this app (CORS).`, 0, "network");
}

/** fetch, with failures as ProviderErrors. */
export async function request(provider: string, url: string, init: RequestInit, model?: string): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store" });
  } catch (err) {
    throw networkError(provider, err, init.signal ?? undefined);
  }
  if (!res.ok) throw httpError(provider, res.status, await res.text().catch(() => ""), model, res.headers.get("retry-after"));
  return res;
}

/** Parses a tool call's accumulated JSON arguments; `invalid` says why they could not be read. */
export function parseArguments(raw: string): { input: Record<string, unknown>; invalid?: string } {
  const text = raw.trim();
  if (!text) return { input: {} };
  try {
    const v = JSON.parse(text) as unknown;
    if (v && typeof v === "object" && !Array.isArray(v)) return { input: v as Record<string, unknown> };
    return { input: {}, invalid: "The arguments were not a JSON object." };
  } catch {
    return { input: {}, invalid: "The arguments were not valid JSON (the reply may have been cut short)." };
  }
}
