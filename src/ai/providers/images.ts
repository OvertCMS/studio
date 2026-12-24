/**
 * Which images go to the model:
 * - Tool screenshots/media views: the latest few only (`IMAGES_KEPT`).
 * - User reference/attached images: the latest few (`USER_IMAGES_KEPT`) so models can study
 *   screenshots and brand references directly without blowing token budgets on old turns.
 * - Downscaling helper (`downscaleImageBlob`, `downscaleImageFile`, `fetchMediaAsToolImage`) keeps
 *   images under 1568px on the long edge for fast, low-cost vision calls.
 */
import { mediaSrc } from "../../lib/api";
import type { ChatMessage, ToolImage, ToolResult } from "../types";

export const IMAGES_KEPT = 2;
export const USER_IMAGES_KEPT = 4;
const MAX_IMAGE_EDGE = 1568;
const MAX_RAW_BYTES = 4 * 1024 * 1024;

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

/** Pictures of the running turn that Claude keeps; past twice that, the oldest go in one step. */
const TURN_IMAGES_KEPT = 12;

/**
 * Which tool pictures go to Claude. Its reasoning is tied to everything sent before it, so what was
 * sent stays sent: the pictures of earlier turns are cut once, when a prompt begins, and those of the
 * running turn go only a dozen at a time.
 */
export function steadyImagesToSend(messages: ChatMessage[]): (r: ToolResult) => ToolImage[] {
  let start = messages.length - 1;
  while (start > 0 && messages[start]!.role !== "user") start--;
  const earlier = imagesToSend(messages.slice(0, start));
  const now = messages.slice(start).flatMap((m) => (m.role === "tool" ? m.results.filter((r) => r.images?.length) : []));
  const total = now.reduce((n, r) => n + r.images!.length, 0);
  let drop = total <= TURN_IMAGES_KEPT * 2 ? 0 : Math.floor((total - TURN_IMAGES_KEPT) / TURN_IMAGES_KEPT) * TURN_IMAGES_KEPT;
  const send = new Map<ToolResult, ToolImage[]>();
  for (const r of now) {
    const cut = Math.min(drop, r.images!.length);
    drop -= cut;
    send.set(r, r.images!.slice(cut));
  }
  return (r) => send.get(r) ?? earlier(r);
}

/** The newest message that has pictures sends all of them; older ones share what is left of `keep`. */
export function userImagesToSend(messages: ChatMessage[], keep = USER_IMAGES_KEPT): (m: Extract<ChatMessage, { role: "user" }>) => ToolImage[] {
  const send = new Map<ChatMessage, ToolImage[]>();
  let left = keep;
  for (let i = messages.length - 1; i >= 0 && left > 0; i--) {
    const m = messages[i]!;
    if (m.role !== "user" || !m.images?.length) continue;
    const imgs = send.size ? m.images.slice(-left) : m.images;
    send.set(m, imgs);
    left -= imgs.length;
  }
  return (m) => send.get(m) ?? [];
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const raw = String(reader.result ?? "");
      const idx = raw.indexOf(",");
      resolve(idx >= 0 ? raw.slice(idx + 1) : raw);
    };
    reader.onerror = () => reject(reader.error ?? new Error("Could not read image."));
    reader.readAsDataURL(blob);
  });
}

/** Downscales an image Blob to at most `maxEdge` on its longest side (when running in a browser with canvas). */
export async function downscaleImageBlob(blob: Blob, maxEdge = MAX_IMAGE_EDGE): Promise<ToolImage | null> {
  const mime = (blob.type || "").toLowerCase();
  if (!mime.startsWith("image/") || mime.includes("svg")) return null;
  if (typeof document !== "undefined" && typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
    try {
      const url = URL.createObjectURL(blob);
      try {
        const img = await new Promise<HTMLImageElement>((resolve, reject) => {
          const el = new Image();
          el.onload = () => resolve(el);
          el.onerror = () => reject(new Error("decode failed"));
          el.src = url;
        });
        const w = img.naturalWidth || img.width;
        const h = img.naturalHeight || img.height;
        if (w > 0 && h > 0) {
          const scale = Math.min(1, maxEdge / Math.max(w, h));
          const tw = Math.max(1, Math.round(w * scale));
          const th = Math.max(1, Math.round(h * scale));
          const canvas = document.createElement("canvas");
          canvas.width = tw;
          canvas.height = th;
          const ctx = canvas.getContext("2d");
          if (ctx) {
            ctx.drawImage(img, 0, 0, tw, th);
            const outType = mime === "image/png" && blob.size < 600_000 ? "image/png" : "image/jpeg";
            const dataUrl = canvas.toDataURL(outType, 0.84);
            const comma = dataUrl.indexOf(",");
            if (comma > 0) {
              return { mediaType: outType, data: dataUrl.slice(comma + 1) };
            }
          }
        }
      } finally {
        URL.revokeObjectURL(url);
      }
    } catch {
      // Fall back to raw bytes below if canvas decode is unavailable.
    }
  }
  if (blob.size > MAX_RAW_BYTES) return null;
  try {
    const data = await blobToBase64(blob);
    const mediaType = ["image/png", "image/jpeg", "image/webp", "image/gif"].includes(mime) ? mime : "image/jpeg";
    return data ? { mediaType, data } : null;
  } catch {
    return null;
  }
}

export async function downscaleImageFile(file: File, maxEdge = MAX_IMAGE_EDGE): Promise<ToolImage | null> {
  return downscaleImageBlob(file, maxEdge);
}

/** Fetches a Core Media image asset and returns downscaled vision pixels (null for non-images or network errors). */
export async function fetchMediaAsToolImage(assetId: string, urlOverride?: string): Promise<ToolImage | null> {
  if (typeof fetch !== "function") return null;
  try {
    const res = await fetch(urlOverride || mediaSrc(assetId), { credentials: "same-origin" });
    if (!res.ok) return null;
    const blob = await res.blob();
    return await downscaleImageBlob(blob);
  } catch {
    return null;
  }
}
