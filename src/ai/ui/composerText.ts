/** What the composer does with the text around the caret, apart from the page so it can be tested. */

export type ComposerTrigger = { kind: "slash" | "mention"; query: string; start: number; end: number };

/** The `/action` or `@mention` being typed at the caret. `end` takes in the rest of the word after it. */
export function triggerAt(value: string, caret: number): ComposerTrigger | null {
  const before = value.slice(0, caret);
  const slash = /^\s*\/([a-z]*)$/i.exec(before);
  if (slash && !value.slice(caret).trim()) return { kind: "slash", query: slash[1]!.toLowerCase(), start: 0, end: value.length };
  const at = /(?:^|\s)@([^\s@]{0,40})$/.exec(before);
  if (!at) return null;
  const rest = /^[^\s@]*/.exec(value.slice(caret))![0].length;
  return { kind: "mention", query: at[1]!.toLowerCase(), start: before.lastIndexOf("@"), end: caret + rest };
}

/** The text with `[start, end)` replaced, and where the caret goes. */
export function splice(value: string, start: number, end: number, insert: string): { text: string; caret: number } {
  return { text: value.slice(0, start) + insert + value.slice(end), caret: start + insert.length };
}

/** Words added to a draft never replace what the person already wrote. */
export function joinDraft(draft: string, added: string, gap = "\n\n"): string {
  if (!added.trim()) return draft;
  return draft.trim() ? `${draft.trimEnd()}${gap}${added}` : added;
}

/** Where the prompt history stands: only while the box still holds the prompt it was given. */
export function historyIndex(value: string, history: string[], idx: number): number {
  return idx >= 0 && history[history.length - 1 - idx] === value ? idx : -1;
}

export interface HeldSend {
  count: number;
  cancel: () => void;
}

/** The same object while nothing changed, so telling the chat again does not render it again. */
export function heldSendState(prev: HeldSend, count: number, cancel: () => void): HeldSend {
  return prev.count === count && prev.cancel === cancel ? prev : { count, cancel };
}
