/**
 * Pure data helpers for drafts: equality, JSON merge patches (RFC 7386, which is what Core's
 * PATCH with `X-Null-Semantics: clear` speaks) and the three-way merge used after a version
 * conflict. Arrays are values: they are compared, patched and merged whole.
 */
import type { Data } from "./types";

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Missing, null and undefined all mean "no value". */
const isEmpty = (value: unknown) => value === undefined || value === null;

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (isEmpty(a) && isEmpty(b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, i) => deepEqual(item, b[i]));
  if (isObject(a) && isObject(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const key of keys) if (!deepEqual(a[key], b[key])) return false;
    return true;
  }
  return false;
}

/**
 * Equality as Core sees it: strings that only differ in surrounding whitespace are equal, because
 * Core trims them on save. Used to decide what is unsaved or unpublished.
 */
export function looseEqual(a: unknown, b: unknown): boolean {
  if (typeof a === "string" && typeof b === "string") return a.trim() === b.trim();
  if ((isEmpty(a) || a === "") && (isEmpty(b) || b === "")) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, i) => looseEqual(item, b[i]));
  if (isObject(a) && isObject(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const key of keys) if (!looseEqual(a[key], b[key])) return false;
    return true;
  }
  return a === b;
}

export function clone<T>(value: T): T {
  return value === undefined ? value : (structuredClone(value) as T);
}

/**
 * The merge patch that turns `from` into `to`, or undefined when they are equal. Removed keys
 * become `null`; objects recurse; anything else (arrays included) is sent whole.
 */
export function diffPatch(from: Data, to: Data): Data | undefined {
  const patch: Data = {};
  const keys = new Set([...Object.keys(from), ...Object.keys(to)]);
  for (const key of keys) {
    const a = from[key];
    const b = to[key];
    if (looseEqual(a, b)) continue;
    if (isEmpty(b) || b === "") patch[key] = null;
    else if (isObject(a) && isObject(b)) {
      const nested = diffPatch(a, b);
      if (nested) patch[key] = nested;
    } else patch[key] = clone(b);
  }
  return Object.keys(patch).length ? patch : undefined;
}

/** Applies a merge patch: what Core does with it. */
export function applyPatch(target: Data, patch: Data): Data {
  const out: Data = { ...target };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete out[key];
    else if (isObject(value) && isObject(out[key])) out[key] = applyPatch(out[key] as Data, value);
    else out[key] = clone(value);
  }
  return out;
}

/**
 * Three-way merge after a conflict: start from `theirs` (what Core has now) and lay every change
 * we made since `base` on top. Where both sides changed the same value, ours wins, so no edit made
 * in this editor is ever lost.
 */
export function merge3(base: Data, ours: Data, theirs: Data): Data {
  const patch = diffPatch(base, ours);
  return patch ? applyPatch(theirs, patch) : clone(theirs);
}

/** Reads `blocks.2.heading`-style paths. */
export function getPath(data: unknown, path: (string | number)[]): unknown {
  let node: unknown = data;
  for (const key of path) {
    if (Array.isArray(node) && typeof key === "number") node = node[key];
    else if (isObject(node)) node = node[String(key)];
    else return undefined;
  }
  return node;
}

/** Returns a copy of `data` with the value at `path` replaced (undefined removes it). */
export function setPath<T>(data: T, path: (string | number)[], value: unknown): T {
  if (path.length === 0) return value as T;
  const [head, ...rest] = path;
  if (Array.isArray(data)) {
    const copy = [...data];
    copy[head as number] = setPath(copy[head as number], rest, value);
    return copy as T;
  }
  const obj: Record<string, unknown> = isObject(data) ? { ...data } : {};
  const next = setPath(obj[String(head)], rest, value);
  if (next === undefined) delete obj[String(head)];
  else obj[String(head)] = next;
  return obj as T;
}

/** Moves one item of an array. */
export function move<T>(list: T[], from: number, to: number): T[] {
  const copy = [...list];
  const [item] = copy.splice(from, 1);
  if (item === undefined) return list;
  copy.splice(Math.max(0, Math.min(to, copy.length)), 0, item);
  return copy;
}
