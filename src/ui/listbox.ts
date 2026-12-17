/**
 * The logic of Studio's own list pickers (ui/Select.tsx): which rows a search keeps, how the
 * keyboard moves through them, type-ahead. Kept apart from the components so it can be tested
 * without a browser.
 */

/** One choice of a Select. `label` is what the row and the closed field show, and what search reads. */
export interface SelectOption<T extends string = string> {
  value: T;
  label: string;
  /** Muted words after the label ("GMT+1", "Français · fr"). */
  meta?: string;
  /** A Studio icon before the label. */
  icon?: string;
  disabled?: boolean;
  /** More words search finds the row by (an id, another name). */
  keywords?: string;
  /** Consecutive options with the same group sit under one small muted header. */
  group?: string;
}

/** A row of a Select: an option, or "-" for a separator. */
export type SelectItem<T extends string = string> = SelectOption<T> | "-";

/** Lists longer than this get a search field above them (time zones, languages). */
export const SEARCH_ABOVE = 10;

/** How far PageUp and PageDown move: about one panel of 30px rows. */
export const PAGE = 9;

/** Lower case without accents, so "francais" finds "Français". */
export function fold(text: string): string {
  return text.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

export function optionsOf<T extends string>(items: readonly SelectItem<T>[]): SelectOption<T>[] {
  return items.filter((i): i is SelectOption<T> => i !== "-");
}

/**
 * The rows a search keeps: options whose label, meta, keywords or value hold every word typed.
 * Separators go while searching (they would separate nothing), and so does a group's header when
 * none of its options is left, since a header shows only above an option of its group. A list
 * without groups puts the closest matches first: the label starting with what was typed, then
 * another name of it (meta, keywords, value) starting with it, shorter labels first.
 */
export function filterItems<T extends string>(items: readonly SelectItem<T>[], query: string): SelectItem<T>[] {
  const q = fold(query.trim());
  const words = q.split(/\s+/).filter(Boolean);
  if (!words.length) return [...items];
  const kept = items.filter((i): i is SelectOption<T> => {
    if (i === "-") return false;
    const text = fold(`${i.label} ${i.meta ?? ""} ${i.keywords ?? ""} ${i.value}`);
    return words.every((w) => text.includes(w));
  });
  if (kept.some((i) => i.group)) return kept;
  const score = (i: SelectOption<T>) => {
    if (fold(i.label).startsWith(q)) return 0;
    if ([i.meta, i.keywords, i.value].some((x) => x && fold(x).startsWith(q))) return 1;
    return fold(i.label).split(/[\s(/,-]+/).some((w) => w.startsWith(words[0]!)) ? 2 : 3;
  };
  return kept.map((i, n) => ({ i, n, s: score(i) })).sort((a, b) => a.s - b.s || a.i.label.length - b.i.label.length || a.n - b.n).map((x) => x.i);
}

/**
 * The enabled option `delta` rows away from `from` (clamped to the ends), skipping disabled ones
 * in the direction of travel, else the other way; `from` when nothing is enabled. From -1 (no row
 * active yet) a step down lands on the first enabled option.
 */
export function step(options: readonly SelectOption[], from: number, delta: number): number {
  const n = options.length;
  if (!n) return -1;
  const at = from < 0 ? (delta > 0 ? Math.min(n - 1, delta - 1) : n - 1) : Math.max(0, Math.min(n - 1, from + delta));
  const dir = delta < 0 ? -1 : 1;
  for (let i = at; i >= 0 && i < n; i += dir) if (!options[i]!.disabled) return i;
  for (let i = at - dir; i >= 0 && i < n; i -= dir) if (!options[i]!.disabled) return i;
  return from;
}

/** The first (1) or last (-1) enabled option, or -1. */
export function edge(options: readonly SelectOption[], which: 1 | -1): number {
  const n = options.length;
  for (let k = 0; k < n; k++) {
    const i = which === 1 ? k : n - 1 - k;
    if (!options[i]!.disabled) return i;
  }
  return -1;
}

/**
 * Type-ahead: the next enabled option whose label starts with what was typed. The same letter
 * typed again cycles through the options starting with it, as native lists do; a longer prefix
 * searches from the active row itself, so "ne" then "new" stays on "New York". -1 when none.
 */
export function typeAhead(options: readonly SelectOption[], from: number, typed: string): number {
  const text = fold(typed);
  if (!text) return -1;
  const n = options.length;
  const repeat = [...text].every((c) => c === text[0]);
  const prefix = repeat ? text[0]! : text;
  const start = repeat || from < 0 ? from + 1 : from;
  for (let k = 0; k < n; k++) {
    const i = (((start + k) % n) + n) % n;
    const o = options[i]!;
    if (!o.disabled && fold(o.label).startsWith(prefix)) return i;
  }
  return -1;
}

/** Whether a key press types a character (not a shortcut). */
export function printable(e: { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean }): boolean {
  return e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey;
}
