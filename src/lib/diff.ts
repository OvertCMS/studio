/**
 * What changed in an entry, in the site's own words: "Hero · Heading", "About · Body", never the
 * content model's ("Blocks 1 · heading"). Used by the Changes view, the Publish dialog and the
 * Approval Cards. Kept free of React so it is tested on its own.
 */
import { variantLabel } from "./blocks";
import { objectFields, variantFields, variantsOf } from "./model";
import { isObject, looseEqual } from "./patch";
import { store as shared, type Entry, type Store } from "./store";
import type { Field } from "./types";

export interface FieldChange {
  key: string;
  label: string;
  before: string;
  after: string;
}

const strip = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

/** A key as words, when the schema has no label for it ("link_label" → "Link label"). */
export const humanize = (key: string) => key.replace(/[_-]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^./, (c) => c.toUpperCase());

/** A value as one short line. */
function summary(s: Store, field: Field | undefined, v: unknown): string {
  if (v === undefined || v === null || v === "") return "—";
  if (typeof v === "boolean") return v ? "Yes" : "No";
  if (typeof v === "number") return String(v);
  if (typeof v === "string") {
    if (field?.type === "reference") return s.label(s.get(v) ?? ({ id: v } as Entry)) || v;
    const t = field?.type === "rich_html" || /<\w/.test(v) ? strip(v) : v;
    return t.length > 90 ? `${t.slice(0, 90)}…` : t;
  }
  if (Array.isArray(v)) return `${v.length} ${v.length === 1 ? "item" : "items"}`;
  if (isObject(v) && typeof v.assetId === "string") return s.assets.find((a) => a.id === v.assetId)?.filename ?? "File";
  return "Changed";
}

/** An item's own short title (its heading, title, label or name), if it has one. */
function titleOf(item: unknown): string | undefined {
  if (!isObject(item)) return undefined;
  for (const k of ["heading", "title", "label", "name"]) {
    const v = item[k];
    if (typeof v === "string" && v.trim()) {
      const t = strip(v);
      return t.length > 28 ? undefined : t;
    }
  }
  return undefined;
}

/**
 * The name of each item of a list as the site would say it: a block's type ("Hero"), or, when
 * several items share it, its own title ("About"); a plain item's title, else the list's name.
 * The 1-based position is added only to names still shared.
 */
export function itemNames(s: Store, postType: string, field: Field | undefined, key: string, live: unknown[], draft: unknown[]): string[] {
  const variants = variantsOf(s.schema, postType, key);
  const base = draft.map((item) => {
    if (isObject(item) && typeof item.type === "string") return variantLabel(s.model, variants.find((v) => v.type === item.type), item.type);
    return undefined;
  });
  const count = (names: (string | undefined)[]) => names.reduce((m, n) => (n ? m.set(n, (m.get(n) ?? 0) + 1) : m), new Map<string, number>());
  const typed = count(base);
  const names = draft.map((item, i) => {
    const t = base[i];
    if (t && typed.get(t) === 1) return t;
    // The live title names the item as the site shows it now (its draft title may be the change).
    return titleOf(live[i]) ?? titleOf(item) ?? t ?? field?.label ?? humanize(key);
  });
  const shared = count(names);
  return names.map((n, i) => (shared.get(n)! > 1 ? `${n} ${i + 1}` : n));
}

/** The fields of a list's items: a block's variant fields, or the list's item fields. */
function fieldsOfItem(s: Store, postType: string, field: Field | undefined, key: string, item: unknown): Field[] {
  if (isObject(item) && typeof item.type === "string") {
    const variant = variantsOf(s.schema, postType, key).find((v) => v.type === item.type);
    if (variant) return variantFields(s.schema, variant);
  }
  const of = field?.constraints?.of;
  if (of?.fields?.length) return of.fields;
  if (of?.componentRef) return s.schema.components.find((c) => c.slug === of.componentRef)?.fields ?? [];
  return field ? objectFields(s.schema, field) : [];
}

/**
 * A list of the same length whose items changed in place (blocks edited, not added or moved):
 * the changed values inside them ("Hero · Heading") instead of "13 items → 13 items".
 */
function itemChanges(s: Store, postType: string, field: Field | undefined, key: string, before: unknown, after: unknown): FieldChange[] | null {
  if (!Array.isArray(before) || !Array.isArray(after) || before.length !== after.length) return null;
  let names: string[] | null = null;
  const out: FieldChange[] = [];
  for (let i = 0; i < after.length && out.length < 4; i++) {
    const b = before[i] as unknown;
    const a = after[i] as unknown;
    if (looseEqual(a, b)) continue;
    if (!isObject(a) || !isObject(b) || a.type !== b.type) return null;
    names ??= itemNames(s, postType, field, key, before, after);
    const fields = fieldsOfItem(s, postType, field, key, a);
    for (const k of new Set([...Object.keys(b), ...Object.keys(a)])) {
      if (out.length >= 4) break;
      if (looseEqual(a[k], b[k])) continue;
      const f = fields.find((x) => x.key === k);
      out.push({ key: `${key}.${i}.${k}`, label: `${names[i]} · ${f?.label ?? humanize(k)}`, before: summary(s, f, b[k]), after: summary(s, f, a[k]) });
    }
  }
  return out.length ? out : null;
}

/** The fields whose draft differs from what is live, as short before → after lines. */
export function entryDiff(entry: Entry, s: Store = shared): FieldChange[] {
  const pt = s.postType(entry.postType);
  const live = entry.published ?? {};
  const keys = [...new Set([...(pt?.fields.map((f) => f.key) ?? []), ...Object.keys(entry.data), ...Object.keys(live)])];
  const out: FieldChange[] = [];
  if (entry.publishedSlug !== undefined && entry.slug !== entry.publishedSlug) out.push({ key: "__slug", label: "Address", before: entry.publishedSlug || "—", after: entry.slug });
  for (const k of keys) {
    if (looseEqual(entry.data[k], live[k])) continue;
    const field = pt?.fields.find((f) => f.key === k);
    const label = field?.label ?? humanize(k);
    const inner = entry.published ? itemChanges(s, entry.postType, field, k, live[k], entry.data[k]) : null;
    if (inner) out.push(...inner);
    else out.push({ key: k, label, before: entry.published ? summary(s, field, live[k]) : "—", after: summary(s, field, entry.data[k]) });
  }
  return out;
}
