/**
 * Keeping a conversation sendable. Every provider refuses a history in which a tool call has no
 * result (the app was closed while a tool ran), and one longer than the model can read.
 */
import type { ChatMessage, ProviderError, ToolResult } from "./types";

/** Gives every tool call its result: one that was interrupted says so, instead of blocking the chat for good. */
export function repairHistory(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  let changed = false;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (m.role === "tool") {
      const before = messages[i - 1];
      // Results of calls that are not there (their message was dropped) belong to nothing.
      if (before?.role !== "assistant" || !before.toolCalls.length) {
        changed = true;
        continue;
      }
      out.push(m);
      continue;
    }
    out.push(m);
    if (m.role !== "assistant" || !m.toolCalls.length) continue;
    const next = messages[i + 1];
    const have = next?.role === "tool" ? next.results : [];
    const missing = m.toolCalls.filter((c) => !have.some((r) => r.id === c.id));
    if (!missing.length) continue;
    changed = true;
    const lost: ToolResult[] = missing.map((c) => ({ id: c.id, name: c.name, content: "INTERRUPTED: this call did not finish. Check the current state before repeating it.", isError: true }));
    out.push({ role: "tool", results: [...have, ...lost] });
    if (next?.role === "tool") i++;
  }
  return changed ? out : messages;
}

/** Results of the newest tool steps stay whole when a conversation is shortened. */
const WHOLE_STEPS = 2;
const KEPT_CHARS = 400;

/**
 * Shortens the results of earlier tool steps (files read, screenshots, page checks), which are most
 * of a long build. Null when nothing is left to shorten.
 */
export function shortenHistory(messages: ChatMessage[]): ChatMessage[] | null {
  const steps = messages.flatMap((m, i) => (m.role === "tool" ? [i] : []));
  const old = new Set(steps.slice(0, -WHOLE_STEPS));
  let saved = 0;
  const next = messages.map((m, i): ChatMessage => {
    if (m.role !== "tool" || !old.has(i)) return m;
    return {
      role: "tool",
      results: m.results.map((r) => {
        if (r.content.length <= KEPT_CHARS * 2 && !r.images?.length) return r;
        const { images, ...rest } = r;
        const content = r.content.length > KEPT_CHARS * 2 ? `${r.content.slice(0, KEPT_CHARS)}\n[Shortened to save room. Call ${r.name} again if you need the rest.]` : r.content;
        saved += r.content.length - content.length + (images?.length ?? 0) * 4000;
        return { ...rest, content };
      }),
    };
  });
  return saved > 2000 ? next : null;
}

/** How long to wait before trying a failed request again, or null when trying again cannot help. */
export function retryDelay(err: ProviderError, attempt: number, delays: number[]): number | null {
  if (!["rate", "busy", "network"].includes(err.kind) || attempt >= delays.length) return null;
  const asked = err.info.retryAfterMs;
  // Asked to wait minutes: that is for the person to decide.
  if (asked !== undefined && asked > 60_000) return null;
  return Math.max(delays[attempt]!, asked ?? 0);
}

/** Resolves after `ms`, or at once when stopped. */
export function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });
}
