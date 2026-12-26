/**
 * Keyboard shortcuts: ⌘K finds anything, ⌘N (or ⇧⌘O, where the browser keeps ⌘N for itself)
 * starts a new chat, ⌘\ shows or hides the sidebar, ⌘, opens Settings, ⌘P publishes, ? shows the shortcuts, and Esc
 * closes the slide-over sidebar. Text fields keep their own keys.
 */
import { navigate } from "../router";
import { openPublish } from "../shell/openPublish";
import { store } from "./store";

function typing(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el) return false;
  return el.isContentEditable || el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT";
}

export const SHORTCUTS: { keys: string; what: string }[] = [
  { keys: "⌘K", what: "Find a chat, a site, a setting" },
  { keys: "⌘N / ⇧⌘O", what: "New chat" },
  { keys: "⇧⌘N", what: "New site" },
  { keys: "⌘\\", what: "Show or hide the sidebar" },
  { keys: "⇧⌘B", what: "Show or hide the preview" },
  { keys: "⌘T / ⌘W", what: "New / close Canvas tab" },
  { keys: "⇧⌘R", what: "Reload preview" },
  { keys: "⌘.", what: "Stop running agent" },
  { keys: "⇧⌘M / ⇧⌘F", what: "Open Media / Forms" },
  { keys: "⌘,", what: "Settings" },
  { keys: "⌘P", what: "Publish" },
  { keys: "Enter / ⇧Enter", what: "Send / new line" },
  { keys: "?", what: "Show these shortcuts" },
  { keys: "Esc", what: "Close" },
];

export interface ShortcutContext {
  toggleSidebar: () => void;
  closeSidebar: () => void;
  /** The slide-over sidebar is open (narrow windows). */
  sidebarOpen: boolean;
}

/** True when running on macOS / iOS (where ⌘ is the primary shortcut modifier). */
export function isMacPlatform(): boolean {
  return typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
}

/** Formats a macOS-style shortcut label (`⌘K`, `⇧⌘B`) for the current OS (`Ctrl+K`, `Ctrl+Shift+B` on Windows/Linux). */
export function formatShortcut(keys: string): string {
  if (isMacPlatform()) return keys;
  return keys
    .replace(/⇧⌘/g, "Ctrl+Shift+")
    .replace(/⌘/g, "Ctrl+")
    .replace(/⌥/g, "Alt+")
    .replace(/⇧/g, "Shift+")
    .replace(/↵/g, "Enter");
}

/** True when the primary platform command modifier is pressed (⌘ only on macOS so Ctrl+P/N/K text editing stays native). */
export function isCommandMod(e: Pick<KeyboardEvent, "metaKey" | "ctrlKey">): boolean {
  return isMacPlatform() ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
}

export function onKeyDown(e: KeyboardEvent, ctx: ShortcutContext) {
  const mod = isCommandMod(e);
  const key = e.key.toLowerCase();
  if (e.defaultPrevented) return;
  if (mod && key === "k" && !e.shiftKey) {
    e.preventDefault();
    store.setUi({ commandOpen: !store.ui.commandOpen });
    return;
  }
  if (mod && ((key === "n" && !e.shiftKey && !e.altKey) || (key === "o" && e.shiftKey))) {
    e.preventDefault();
    navigate("/");
    // The new chat's composer takes the focus (it may render a moment later).
    requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>("[data-prompt]")?.focus());
    return;
  }
  if (mod && (e.key === "\\" || e.code === "Backslash")) {
    e.preventDefault();
    ctx.toggleSidebar();
    return;
  }
  if (mod && e.key === "," && !e.shiftKey && !e.altKey) {
    e.preventDefault();
    // ⌘, opens Settings over the page (src/router.ts); Esc, × or Back close it.
    if (!/^\/settings(\/|$)/.test(location.pathname)) navigate("/settings");
    return;
  }
  if (mod && key === "p" && !e.shiftKey) {
    e.preventDefault();
    // Before the site has loaded the dialog opens at once and shows that it is loading.
    openPublish();
    return;
  }
  if (e.key === "?" && !typing(e.target) && !mod) {
    e.preventDefault();
    store.setUi({ helpOpen: !store.ui.helpOpen });
    return;
  }
  if (e.key === "Escape" && ctx.sidebarOpen && !document.querySelector(".popover, .modal")) ctx.closeSidebar();
}
