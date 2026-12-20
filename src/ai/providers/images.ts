/**
 * Which tool pictures go to the model: the latest few only (a screenshot is worth sending while it
 * is current; older ones cost tokens and say nothing new). Each provider puts them where it takes
 * pictures: Anthropic in the tool result, Gemini beside it, OpenAI in a user message after it.
 */
import type { ChatMessage, ToolImage, ToolResult } from "../types";

export const IMAGES_KEPT = 2;

export function imagesToSend(messages: ChatMessage[], keep = IMAGES_KEPT): (r: ToolResult) => ToolImage[] {
  const send = new Map<ToolResult, ToolImage[]>();
  let left = keep;
  for (let i = messages.length - 1; i >= 0 && left > 0; i--) {
    const m = messages[i]!;
    if (m.role !== "tool") continue;
    for (let j = m.results.length - 1; j >= 0 && left > 0; j--) {
      const r = m.results[j]!;
      if (!r.images?.length) continue;
      const imgs = r.images.slice(-left);
      send.set(r, imgs);
      left -= imgs.length;
    }
  }
  return (r) => send.get(r) ?? [];
}
