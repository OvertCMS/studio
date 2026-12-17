/**
 * Content at scale: what a reference field may point to (searched by Core), and up to 50
 * creates, updates and transitions of one model in one request (Core's batch, core/batch.go).
 */
import { entryDiff } from "../../lib/diff";
import { objectFields, variantFields } from "../../lib/model";
import { isObject } from "../../lib/patch";
import { can, type Capability } from "../../lib/permissions";
import type { Entry } from "../../lib/store";
import type { BatchItem, Data, Field, ReferenceOption, Schema, User } from "../../lib/types";
import type { Approval } from "../types";
import {
  by,
  call,
  checkKeys,
  data,
  entry,
  entryIn,
  futureTime,
  IN_LOCALE,
  languageName,
  localeArg,
  int,
  note,
  obj,
  quote,
  sameSnap,
  scoped,
  snapOf,
  str,
  text,
  ToolError,
  whenText,
  type Scope,
  type Snap,
  type ToolDef,
  type ToolEnv,
} from "./kit";

/** A field path's keys, without list positions ("blocks[2].items", "blocks.2.items"): Core strips only brackets. */
const pathKeys = (path: string) => path.replace(/\[\d*\]/g, "").split(".").filter((k) => k && !/^\d+$/.test(k));

/** The fields one level inside a field: an object's, or a list item's (inline, component or nested). */
export function innerFields(schema: Schema, f: Field): Field[] {
  if (f.type === "object") return objectFields(schema, f);
  const of = f.constraints?.of;
  if (f.type !== "list" || !of) return [];
  if (of.fields?.length) return of.fields;
  if (of.componentRef) return schema.components.find((c) => c.slug === of.componentRef)?.fields ?? [];
  return of.constraints ? objectFields(schema, { key: "", label: "", type: "object", constraints: of.constraints }) : [];
}

interface Walked {
  field?: Field;
  /** The path with every block kind named ("blocks.projects.items"). */
  path: string[];
  /** More than one kind of block has the rest of the path: each one's full path. */
  kinds?: { path: string; field: Field }[];
}

/**
 * Walks a field path the way Core does (core/entries.go findFieldDefByPath). In a list of block
 * kinds Core takes the first kind with the next key, so "blocks.items" can mean another kind's
 * field: when more than one kind has it, this says so instead of guessing.
 */
function walkPath(schema: Schema, fields: Field[], keys: string[], at: string[] = []): Walked {
  const [head, ...rest] = keys;
  const f = fields.find((x) => x.key === head);
  if (!f || head === undefined) return { path: [...at, ...keys] };
  const here = [...at, head];
  if (!rest.length) return { field: f, path: here };
  const variants = f.type === "list" ? (f.constraints?.of?.variants ?? []) : [];
  if (!variants.length) return walkPath(schema, innerFields(schema, f), rest, here);
  const named = rest.length > 1 ? variants.find((v) => v.type === rest[0]) : undefined;
  if (named) return walkPath(schema, variantFields(schema, named), rest.slice(1), [...here, named.type]);
  const found = variants.map((v) => walkPath(schema, variantFields(schema, v), rest, [...here, v.type])).filter((w) => w.field);
  if (found.length === 1) return found[0]!;
  if (found.length > 1) return { path: [...here, ...rest], kinds: found.map((w) => ({ path: w.path.join("."), field: w.field! })) };
  return { path: [...here, ...rest] };
}

const targetsOf = (f: Field) => f.constraints?.targets ?? f.constraints?.of?.constraints?.targets ?? [];

/** A reference field's label by its path ("author", "blocks.projects.items"). */
function fieldLabel(env: ToolEnv, postType: string, path: string): string {
  const w = walkPath(env.store.schema, env.store.postType(postType)?.fields ?? [], pathKeys(path));
  return w.field?.label || w.field?.key || "a reference field";
}

const option = (o: ReferenceOption) => ({ id: o.id, postType: o.postType, slug: o.slug, title: o.displayLabel || o.slug, status: o.status });

export const searchReferenceOptions: ToolDef = {
  name: "search_reference_options",
  tier: "read",
  description:
    "The entries a reference field may point to, searched by Core with the field's own rules (its target models and filters): id, model, slug, title, status. Use it before setting a reference. `field` is the field's key, or a dotted path; inside blocks, name the block kind: blocks.projects.items.",
  input_schema: obj(
    {
      postType: str("The model that has the field."),
      field: str("The reference field's key or dotted path (blocks.<kind>.<field> inside blocks)."),
      q: str("Words to search for."),
      target: str("Only this target model."),
      limit: int("At most this many (default 20, at most 50).", 1),
    },
    ["postType", "field"],
  ),
  allowed: by("entries.read"),
  describe: (env, i) => `Listed options for ${fieldLabel(env, text(i.postType), text(i.field))}`,
  run: async (env, i) => {
    const pt = env.store.postType(text(i.postType));
    if (!pt) throw new ToolError(`No model "${text(i.postType)}". Models: ${env.store.schema.postTypes.map((p) => p.slug).join(", ")}.`);
    const target = text(i.target).trim();
    const walked = walkPath(env.store.schema, pt.fields, pathKeys(text(i.field)));
    let path = walked.path.join(".");
    if (walked.kinds) {
      // Core would take the first kind with this key: settle it here, by the target when only one kind allows it.
      const fits = target ? walked.kinds.filter((k) => targetsOf(k.field).includes(target)) : [];
      if (fits.length !== 1) {
        const list = walked.kinds.map((k) => `${k.path} (${targetsOf(k.field).join(", ") || "any"})`).join("; ");
        throw new ToolError(`More than one kind of block has "${text(i.field)}": ${list}. Ask again with the full path of the block kind you mean.`);
      }
      path = fits[0]!.path;
    }
    const r = await call(
      env.api.content.referenceOptions(pt.slug, path, {
        ...(text(i.q).trim() ? { q: text(i.q).trim() } : {}),
        ...(target ? { target } : {}),
        limit: Math.min(typeof i.limit === "number" ? i.limit : 20, 50),
      }),
    );
    return {
      output: { field: path, targets: r.targets, total: r.totalEligible, more: r.hasMore, options: r.items.map(option), ...(r.suggestedOptions?.length ? { suggested: r.suggestedOptions.map(option) } : {}) },
      summary: `Listed ${r.items.length} options for ${fieldLabel(env, pt.slug, path)}`,
    };
  },
};

// Batch -------------------------------------------------------------------------------------------

/** Core's MaxBatchItems (core/batch.go). */
export const MAX_BATCH = 50;
export const BATCH_OPS = ["create", "update", "publish", "schedule", "unpublish", "archive", "trash"] as const;
type BatchOp = (typeof BATCH_OPS)[number];

/** One item as the card shows it and the run sends it. */
interface Planned {
  op: BatchOp;
  id?: string;
  /** The language: the entry's own, or a create's (multilingual sites only). */
  locale?: string;
  slug?: string;
  data?: Data;
  scheduledAt?: string;
  unpublishAt?: string;
  commitMessage?: string;
  /** The entry as the card showed it (every op but create). */
  snap?: Snap;
  label: string;
}

/** What each op needs of the account, as Core's AuthorizeBatchInput asks it. */
const NEEDS: Record<BatchOp, Capability> = { create: "entry:create", update: "entry:edit_all", publish: "entry:publish", schedule: "entry:publish", unpublish: "entry:publish", archive: "entry:publish", trash: "entry:delete" };

const shown = (v: unknown) => (v === undefined || v === null || v === "" ? "—" : typeof v === "string" ? quote(v, 60) : quote(JSON.stringify(v), 60));

function plan(env: ToolEnv, postType: string, raw: Data, n: number, seen: Set<string>, shared?: string, sharedLocale?: string): Planned {
  const s = env.store;
  const pt = s.postType(postType)!;
  const op = text(raw.op) as BatchOp;
  const where = `items[${n}]`;
  if (!s.can(NEEDS[op], pt.slug)) throw new ToolError(`${where}: this account may not ${op} ${pt.pluralName.toLowerCase()}.`);
  const commitMessage = note(raw.commitMessage) ?? shared;
  let locale: string | undefined;
  try {
    locale = localeArg(env, raw.locale ?? sharedLocale);
  } catch (err) {
    throw new ToolError(`${where}: ${(err as Error).message}`);
  }
  if (op === "create") {
    if (!isObject(raw.data)) throw new ToolError(`${where}: create needs data (the new entry's fields).`);
    checkKeys(env, pt.slug, raw.data);
    // A batch makes new entries, not translations: Core's batch has no translation group.
    if (locale && locale !== s.defaultLocale && !s.localizable(pt.slug)) throw new ToolError(`${where}: ${pt.pluralName} are not translated on this site, so they are made in ${languageName(s.defaultLocale)}.`);
    const title = pt.displayField ? raw.data[pt.displayField] : undefined;
    return { op, data: raw.data, ...(locale ? { locale } : {}), ...(text(raw.slug) ? { slug: text(raw.slug) } : {}), commitMessage, label: (typeof title === "string" && title.trim()) || text(raw.slug) || `New ${pt.singularName.toLowerCase()}` };
  }
  if (!text(raw.id)) throw new ToolError(`${where}: ${op} needs the entry's id.`);
  let e: Entry;
  try {
    e = locale ? entryIn(env, raw.id, locale) : entry(env, raw.id);
  } catch (err) {
    throw new ToolError(`${where}: ${(err as Error).message}`);
  }
  if (e.postType !== pt.slug) throw new ToolError(`${where}: ${s.label(e)} is not one of the ${pt.pluralName.toLowerCase()} (a batch works on one model).`);
  if (seen.has(e.id)) throw new ToolError(`${where}: ${s.label(e)} appears twice. Give each entry one change per batch.`);
  seen.add(e.id);
  const base = { op, id: e.id, ...(s.multilingual ? { locale: s.localeOf(e) } : {}), commitMessage, snap: snapOf(e), label: s.label(e) };
  const live = e.status === "published";
  switch (op) {
    case "update": {
      const patch = isObject(raw.data) ? raw.data : undefined;
      if (!patch && !text(raw.slug)) throw new ToolError(`${where}: update needs data or a slug.`);
      if (patch) checkKeys(env, pt.slug, patch);
      if (!s.canEdit(e)) throw new ToolError(`${where}: this account may not edit ${s.label(e)}.`);
      if (e.status === "scheduled" && !s.can("entry:publish", pt.slug)) throw new ToolError(`${where}: ${s.label(e)} is scheduled, and changing it needs publish rights.`);
      return { ...base, ...(patch ? { data: patch } : {}), ...(text(raw.slug) ? { slug: text(raw.slug) } : {}) };
    }
    case "publish":
      return { ...base, ...(raw.unpublishAt ? { unpublishAt: futureTime(raw.unpublishAt, `${where}.unpublishAt`) } : {}) };
    case "schedule": {
      if (live) throw new ToolError(`${where}: ${s.label(e)} is live, and Core schedules drafts only. Publish its changes now (op publish), or take it down first (op unpublish) and schedule it in a later batch.`);
      if (e.status !== "draft" && e.status !== "scheduled") throw new ToolError(`${where}: ${s.label(e)} cannot be scheduled (it is ${e.status}).`);
      const scheduledAt = futureTime(raw.scheduledAt, `${where}.scheduledAt`);
      return { ...base, scheduledAt, ...(raw.unpublishAt ? { unpublishAt: futureTime(raw.unpublishAt, `${where}.unpublishAt`, scheduledAt) } : {}) };
    }
    case "unpublish":
      if (!live && e.status !== "scheduled") throw new ToolError(`${where}: ${s.label(e)} is neither live nor scheduled.`);
      return base;
    case "archive":
      if (e.status !== "draft" && !live) throw new ToolError(`${where}: ${s.label(e)} cannot be archived while ${e.status}${e.status === "scheduled" ? " (unpublish it first to cancel the schedule)" : ""}.`);
      return base;
    case "trash":
      if (e.singleton) throw new ToolError(`${where}: a singleton cannot be trashed.`);
      return base;
    default:
      throw new ToolError(`${where}: unknown op "${op}". Ops: ${BATCH_OPS.join(", ")}.`);
  }
}

/** A card row per item (with its language on a multilingual site). */
function row(env: ToolEnv, p: Planned): Approval["rows"][number] {
  const r = rowOf(env, p);
  return p.locale ? { ...r, detail: `${r.detail} · ${languageName(p.locale)}` } : r;
}

function rowOf(env: ToolEnv, p: Planned): Approval["rows"][number] {
  const s = env.store;
  const e = p.id ? s.get(p.id) : undefined;
  const mono = e ? (s.pathOf(e) ?? e.slug) : p.slug;
  const keys = Object.keys(p.data ?? {});
  const fieldLabels = (k: string) => s.postType(e?.postType ?? "")?.fields.find((f) => f.key === k)?.label ?? k;
  switch (p.op) {
    case "create":
      return { label: p.label, mono, tone: "new", detail: "Create (draft)" };
    case "update":
      return { label: p.label, mono, tone: "changed", detail: "Update draft", changes: keys.slice(0, 6).map((k) => ({ label: fieldLabels(k), before: shown(e?.data[k]), after: shown(p.data?.[k]) })) };
    case "publish":
      return { label: p.label, mono, tone: "changed", detail: `Publish${p.unpublishAt ? `, comes down ${whenText(p.unpublishAt)}` : ""}`, changes: e ? entryDiff(e).slice(0, 4) : undefined };
    case "schedule":
      return { label: p.label, mono, tone: "changed", detail: `Goes live ${whenText(p.scheduledAt!)}${p.unpublishAt ? `, comes down ${whenText(p.unpublishAt)}` : ""}` };
    case "unpublish":
      return { label: p.label, mono, tone: "danger", detail: e?.status === "scheduled" ? "Cancel the schedule" : "Take off the site" };
    case "archive":
      return { label: p.label, mono, tone: "danger", detail: e?.published ? "Archive (comes off the site)" : "Archive" };
    case "trash":
      return { label: p.label, mono, tone: "danger", detail: e?.published ? "Move to trash (comes off the site)" : "Move to trash" };
  }
}

const BATCH_ITEM = obj(
  {
    op: { type: "string", enum: [...BATCH_OPS], description: "What to do with this entry." },
    id: str("The entry id (every op but create)."),
    slug: str("create, update: the slug."),
    data: data("create: the new entry's fields; update: the fields to change (merged; null clears a field)."),
    scheduledAt: str("schedule: when it goes live (ISO 8601)."),
    unpublishAt: str("publish, schedule: when it comes down (ISO 8601)."),
    commitMessage: str("A note for this entry's history."),
    locale: { ...IN_LOCALE, description: "The language: with id, that entry's translation; with create, the language it is written in (a new entry, not linked as a translation: use translate_entry for that)." },
  },
  ["op"],
);

/** Any of the batch ops (each item is checked against its own op in prepare). */
const mayBatch = (u: User | null | undefined) => (["entry:create", "entry:edit_all", "entry:publish", "entry:delete"] as const).some((c) => can(u, c));

export const batchEntries: ToolDef = {
  name: "batch_entries",
  tier: "high",
  description: `Up to ${MAX_BATCH} changes to entries of one collection model in one request: create, update, publish, schedule, unpublish, archive, trash. Each item succeeds or fails on its own. The person approves the whole list first. One change per entry per batch.`,
  input_schema: obj(
    {
      postType: str("The collection model every item belongs to."),
      items: { type: "array", items: BATCH_ITEM, minItems: 1, maxItems: MAX_BATCH, description: `1 to ${MAX_BATCH} items.` },
      commitMessage: str("A note for every item's history (an item's own note wins)."),
      locale: { ...IN_LOCALE, description: "The language of every item (an item's own locale wins)." },
    },
    ["postType", "items"],
  ),
  allowed: mayBatch,
  describe: (env, i) => {
    const n = Array.isArray(i.items) ? i.items.length : 0;
    const pt = env.store.postType(text(i.postType));
    return `Applied ${n} ${n === 1 ? "change" : "changes"} to ${pt ? pt.pluralName : "entries"}`;
  },
  prepare: async (env, i) => {
    const s = env.store;
    const pt = s.postType(text(i.postType));
    if (!pt) throw new ToolError(`No model "${text(i.postType)}". Models: ${s.schema.postTypes.map((p) => p.slug).join(", ")}.`);
    if (pt.kind === "singleton") throw new ToolError(`${pt.pluralName} is a singleton: use update_singleton_draft.`);
    const raw = Array.isArray(i.items) ? (i.items as Data[]) : [];
    if (raw.length > MAX_BATCH) throw new ToolError(`A batch holds at most ${MAX_BATCH} items (Core's limit); this one has ${raw.length}. Split it.`);
    if (!raw.length) throw new ToolError("A batch needs at least one item.");
    const seen = new Set<string>();
    const shared = note(i.commitMessage);
    const sharedLocale = i.locale === undefined ? undefined : text(i.locale);
    const items = raw.map((r, n) => plan(env, pt.slug, r, n, seen, shared, sharedLocale));
    const ops = [...new Set(items.map((p) => p.op))];
    return {
      approval: {
        title: `${items.length} ${items.length === 1 ? "change" : "changes"} to ${pt.pluralName}`,
        rows: items.map((p) => row(env, p)),
        facts: [["Model", pt.pluralName], ["Steps", ops.join(", ")], ...(shared ? ([["Note", shared]] as [string, string][]) : [])],
        action: `Apply ${items.length} ${items.length === 1 ? "change" : "changes"}`,
        danger: ops.some((o) => o === "unpublish" || o === "archive" || o === "trash"),
      },
      scope: { site: s.slug ?? "", postType: pt.slug, items },
    };
  },
  run: async (env, _i, scope) => {
    const sc = scoped<Scope & { postType: string; items: Planned[] }>(env, scope);
    const s = env.store;
    const moved = sc.items.filter((p) => p.snap && !sameSnap(s.get(p.snap.id), p.snap));
    if (moved.length) throw new ToolError(`${moved.map((p) => p.label).join(", ")} changed after the approval card was shown, so nothing was done. Ask again.`);
    // Core acts on saved drafts: save what the card showed first.
    await s.flush();
    const refused = sc.items.filter((p) => p.id && s.errors.has(p.id));
    if (refused.length) throw new ToolError(`Core did not accept the unsaved changes of ${refused.map((p) => p.label).join(", ")}, so nothing was done. Fix those first.`);
    const body: BatchItem[] = sc.items.map((p) => {
      const e = p.id ? s.get(p.id) : undefined;
      const item: BatchItem = { op: p.op, ...(p.id ? { id: p.id, expectedVersion: e?.version } : {}), ...(p.locale ? { locale: p.locale } : {}), ...(p.commitMessage ? { commitMessage: p.commitMessage } : {}) };
      if (p.op === "create") return { ...item, data: p.data, ...(p.slug ? { slug: p.slug } : {}) };
      if (p.op === "update") return { ...item, ...(p.data ? { data: p.data, nullClears: true } : {}), ...(p.slug ? { slug: p.slug } : {}) };
      if (p.op === "publish") return { ...item, ...(p.unpublishAt ? { unpublishAt: p.unpublishAt } : {}) };
      if (p.op === "schedule") return { ...item, scheduledAt: p.scheduledAt, ...(p.unpublishAt ? { unpublishAt: p.unpublishAt } : {}) };
      return { ...item, confirmUnpublish: e?.status === "published" };
    });
    const results = await call(env.api.content.batch(sc.postType, body));
    await s.reloadEntries(
      sc.postType,
      results.flatMap((r) => (r.id ? [r.id] : [])),
    );
    const out = results.map((r) => {
      const p = sc.items[r.index];
      const e = r.id ? s.get(r.id) : undefined;
      const issues = (r.error?.issues ?? []).slice(0, 3).map((x) => `${x.field ? `${x.field}: ` : ""}${x.message}`);
      return { index: r.index, op: r.op, id: r.id ?? p?.id ?? null, title: e ? s.label(e) : (p?.label ?? null), ok: !r.error, ...(r.status ? { status: r.status } : {}), ...(r.error ? { error: `${r.error.message}${issues.length ? ` (${issues.join("; ")})` : ""}` } : {}) };
    });
    const ok = out.filter((o) => o.ok).length;
    const name = s.postType(sc.postType)?.pluralName ?? "entries";
    return { output: { results: out }, summary: ok === out.length ? `Applied ${ok} ${ok === 1 ? "change" : "changes"} to ${name}` : `Applied ${ok} of ${out.length} changes to ${name}` };
  },
};
