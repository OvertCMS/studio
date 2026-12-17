/**
 * References between entries are stored as entry ids. Before an entry is deleted, every other
 * draft stops pointing at it, so Core never refuses the deletion and the site never renders a
 * dangling link: ids are removed from reference lists, single references are cleared, and list
 * items that only existed to point at the entry (a navigation item whose required target it was,
 * a link with no address left) are dropped.
 */
import { isObject } from "./patch";
import type { Data } from "./types";

/** Is `key` a reference the list item cannot live without? */
export type RequiredRef = (item: Data, key: string) => boolean;

const defaultRequired: RequiredRef = (item, key) => typeof item.type === "string" && item.type === key;

function clean(value: unknown, id: string, required: RequiredRef): { value: unknown; changed: boolean; hitKey: string | null } {
  if (value === id) return { value: undefined, changed: true, hitKey: null };
  if (Array.isArray(value)) {
    let changed = false;
    const out: unknown[] = [];
    for (const item of value) {
      if (item === id) {
        changed = true;
        continue;
      }
      const res = clean(item, id, required);
      if (res.changed) changed = true;
      if (res.hitKey !== null && isObject(res.value)) {
        const v = res.value;
        if (required(item as Data, res.hitKey)) continue;
        // A link with nothing left to point at.
        if (typeof v.label === "string" && !v.url && !v.type) continue;
      }
      out.push(res.value);
    }
    return { value: changed ? out : value, changed, hitKey: null };
  }
  if (isObject(value)) {
    let changed = false;
    let hitKey: string | null = null;
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      if (child === id || (isObject(child) && child.id === id && Object.keys(child).length <= 3)) {
        changed = true;
        hitKey = key;
        continue;
      }
      const res = clean(child, id, required);
      if (res.changed) changed = true;
      if (res.value !== undefined) out[key] = res.value;
    }
    return { value: changed ? out : value, changed, hitKey };
  }
  return { value, changed: false, hitKey: null };
}

/** The data without any reference to `id`, or undefined when it never pointed at it. */
export function withoutReference(data: Data, id: string, required: RequiredRef = defaultRequired): Data | undefined {
  const res = clean(data, id, required);
  return res.changed ? (res.value as Data) : undefined;
}

/** True when the data points at `id` anywhere. */
export function references(data: unknown, id: string): boolean {
  if (data === id) return true;
  if (Array.isArray(data)) return data.some((item) => references(item, id));
  if (isObject(data)) return Object.values(data).some((child) => references(child, id));
  return false;
}

/** The data with every use of media asset `from` pointing at `to` instead (Replace in Media). */
export function swapAsset(data: Data, from: string, to: string): Data {
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) {
      let changed = false;
      const out = v.map((x) => {
        const y = walk(x);
        if (y !== x) changed = true;
        return y;
      });
      return changed ? out : v;
    }
    if (!isObject(v)) return v;
    let changed = false;
    const out: Data = {};
    for (const [k, x] of Object.entries(v)) {
      const y = (k === "assetId" || k.endsWith("AssetId")) && x === from ? to : walk(x);
      if (y !== x) changed = true;
      out[k] = y;
    }
    return changed ? out : v;
  };
  return walk(data) as Data;
}
