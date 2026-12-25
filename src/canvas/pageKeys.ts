/**
 * The keys a page in the Canvas hands back to Studio (src-tauri/src/canvas.js sends them, canvas.rs
 * lets through the same list). A page can forge them, so each one only moves around or opens
 * something: none sends, approves, publishes, deletes or stops anything.
 */
export interface PageKey {
  key: string;
  meta: boolean;
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
}

export type PageAction = "zoom-in" | "zoom-out" | "zoom-reset" | "reload" | "back" | "forward" | "close-tab" | "address" | "new-tab" | "shrink" | "studio";

/** Studio's own shortcuts (src/lib/shortcuts.ts): find, new chat, sidebar, Settings, the Publish dialog. */
const STUDIO = new Set(["k", "n", "o", "\\", ",", "p"]);

/** What a key from the page does; null when Studio does not answer to it. */
export function pageAction(e: PageKey): PageAction | null {
  const mod = (e.meta || e.ctrl) && !e.alt;
  // Escape only gives the chat its room back: it never reaches a card, a dialog or a question.
  if (e.key === "Escape") return !e.meta && !e.ctrl && !e.alt && !e.shift ? "shrink" : null;
  if (!mod) return null;
  const k = e.key.toLowerCase();
  if (k === "-" || k === "_") return "zoom-out";
  if (k === "=" || k === "+") return "zoom-in";
  if (k === "0") return "zoom-reset";
  if (k === "r") return "reload";
  if (k === "[") return "back";
  if (k === "]") return "forward";
  if (k === "w") return e.shift ? null : "close-tab";
  if (k === "l") return "address";
  if (k === "t") return "new-tab";
  return STUDIO.has(k) ? "studio" : null;
}
