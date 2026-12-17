/**
 * Schema Studio's working copies and the bodies it sends Core. Pure (no React, no network), so
 * every rule is tested on its own (test/schema-payload.test.ts). The rules are Core's own
 * (internal/schema/types.go and validate.go):
 *
 * - 19 field types; field keys match ^[a-z][a-zA-Z0-9_]{0,63}$ and are not reserved; model and
 *   component slugs match ^[a-z][a-z0-9_-]{0,63}$ and models do not take a reserved slug.
 * - A select needs options (unless custom values are allowed), a reference targets, an object a
 *   component or fields (never both), a list an item spec: a type, a component, fields, or
 *   variants (each with a component or fields).
 * - Fields keep their `fieldId`: renaming a field's label never changes its key, and Core matches
 *   a field to its earlier self by id first, then by key, so its content stays.
 * - PATCH replaces `fields` whole; optional strings emptied go in `clearFields`.
 */
import type { Component, ComponentRecord, CreateComponentInput, CreatePostTypeInput, Field, FieldConstraints, PostType, PostTypeRecord, SelectOption, UpdateComponentInput, UpdatePostTypeInput, Variant } from "./types";

/** Core's 19 field types, in its own order (internal/schema/types.go `allFieldTypes`). */
export const CORE_FIELD_TYPES = ["string", "text", "slug", "rich_html", "number", "boolean", "date", "datetime", "time", "url", "select", "reference", "image", "audio", "video", "file", "object", "list", "json"] as const;
export type FieldType = (typeof CORE_FIELD_TYPES)[number];

export const FIELD_TYPES: { type: FieldType; label: string; icon: string }[] = [
  { type: "string", label: "Text", icon: "type" },
  { type: "text", label: "Long text", icon: "text" },
  { type: "slug", label: "Slug", icon: "link" },
  { type: "rich_html", label: "Rich text", icon: "write" },
  { type: "number", label: "Number", icon: "table" },
  { type: "boolean", label: "Yes or no", icon: "check" },
  { type: "date", label: "Date", icon: "calendar" },
  { type: "datetime", label: "Date and time", icon: "clock" },
  { type: "time", label: "Time", icon: "clock" },
  { type: "url", label: "Link", icon: "external" },
  { type: "select", label: "Choice", icon: "list" },
  { type: "reference", label: "Reference", icon: "shuffle" },
  { type: "image", label: "Image", icon: "image" },
  { type: "audio", label: "Audio", icon: "play" },
  { type: "video", label: "Video", icon: "video" },
  { type: "file", label: "File", icon: "file" },
  { type: "object", label: "Group", icon: "component" },
  { type: "list", label: "List", icon: "layers" },
  { type: "json", label: "JSON", icon: "code" },
];
export const typeLabel = (t: string) => FIELD_TYPES.find((x) => x.type === t)?.label ?? t;

export const SLUG_RE = /^[a-z][a-z0-9_-]{0,63}$/;
export const KEY_RE = /^[a-z][a-zA-Z0-9_]{0,63}$/;
export const RESERVED_POST_TYPE_SLUGS = ["site", "redirects", "media", "singletons", "sitemap", "components", "post-types", "visibility"];
export const RESERVED_FIELD_KEYS = ["__proto__", "constructor", "prototype", "id", "status", "_meta", "version", "etag", "createdAt", "updatedAt", "publishedAt", "scheduledAt", "unpublishAt", "locale", "translationGroupId"];

/** Core's IsReservedFieldKey: "slug" is free only for a slug field. */
export const isReservedKey = (key: string, type: string) => (key === "slug" ? type !== "slug" : RESERVED_FIELD_KEYS.includes(key));
export const isValidKey = (key: string, type: string) => KEY_RE.test(key) && !isReservedKey(key, type);
export const isValidSlug = (slug: string, model = true) => SLUG_RE.test(slug) && !(model && RESERVED_POST_TYPE_SLUGS.includes(slug));

/** "Hero image" → "hero_image": lower case, underscores, starting with a letter, 64 at most. */
export function snakeCase(text: string, max = 64): string {
  const s = text
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^[^a-z]+/, "")
    .replace(/_+$/, "");
  return s.slice(0, max).replace(/_+$/, "");
}

function unique(base: string, taken: Iterable<string>, ok: (s: string) => boolean): string {
  const used = new Set(taken);
  if (!used.has(base) && ok(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const suffix = `_${i}`;
    const next = base.slice(0, 64 - suffix.length) + suffix;
    if (!used.has(next) && ok(next)) return next;
  }
  return base;
}

/** A field key from its label: snake_case, never reserved (a reserved one gets `_field`), unique. */
export function keyFor(label: string, type: string, taken: Iterable<string> = []): string {
  let base = snakeCase(label) || "field";
  if (isReservedKey(base, type)) base = snakeCase(`${base}_field`);
  return unique(base, taken, (k) => isValidKey(k, type));
}

/** A model or component slug from its name: snake_case, never reserved (`_items`), unique. */
export function slugFor(name: string, taken: Iterable<string> = [], model = true): string {
  let base = snakeCase(name) || (model ? "model" : "component");
  if (model && RESERVED_POST_TYPE_SLUGS.includes(base)) base = `${base}_items`;
  return unique(base, taken, (s) => isValidSlug(s, model));
}

// Working copies -------------------------------------------------------------------------------

/** A field being edited: Core's field, plus a stable id for the list and whether its key was typed. */
export type DraftField = Field & { _uid: string; _keyTyped?: boolean; _new?: boolean };

let seq = 0;
const uid = () => `f${Date.now().toString(36)}${(seq++).toString(36)}`;

export function draftOf(field: Field): DraftField {
  return { ...structuredClone(field), _uid: field.fieldId || uid() };
}

/** The defaults a new field of each type needs to be valid in Core. */
export function defaultConstraints(type: string, ctx: { postTypes?: string[]; components?: string[] } = {}): FieldConstraints | undefined {
  switch (type) {
    case "select":
      return { options: [{ value: "option_1", label: "Option 1" }] };
    case "reference":
      return { targets: ctx.postTypes?.length ? [ctx.postTypes[0]!] : [] };
    case "object":
      return ctx.components?.length ? { componentRef: ctx.components[0] } : { fields: [{ key: "title", label: "Title", type: "string" }] };
    case "list":
      return { of: { type: "string" } };
    default:
      return undefined;
  }
}

/** A new field of a type, with a label and a key that fits beside its siblings. */
export function newField(type: string, siblings: Field[], ctx: { postTypes?: string[]; components?: string[] } = {}, label?: string): DraftField {
  const name = label ?? FIELD_TYPES.find((t) => t.type === type)?.label ?? "Field";
  const constraints = defaultConstraints(type, ctx);
  return {
    _uid: uid(),
    _new: true,
    key: keyFor(name, type, siblings.map((f) => f.key)),
    label: name,
    type,
    required: false,
    ...(constraints ? { constraints } : {}),
  };
}

/**
 * A new label for a field. A field Core has not stored yet keeps its key in step with its label
 * until the key is typed by hand; a stored field keeps its key (and id), so its content stays.
 */
export function relabel(field: DraftField, label: string, siblings: Field[]): DraftField {
  if (field.fieldId || !field._new || field._keyTyped) return { ...field, label };
  return { ...field, label, key: keyFor(label, field.type, siblings.filter((f) => f !== field).map((f) => f.key)) };
}

/** A field's type changed: its constraints and default start over for the new type. */
export function retype(field: DraftField, type: string, ctx: { postTypes?: string[]; components?: string[] } = {}): DraftField {
  const constraints = defaultConstraints(type, ctx);
  const { constraints: _c, defaultValue: _d, ...rest } = field;
  return { ...rest, type, ...(constraints ? { constraints } : {}) };
}

export function move<T>(list: T[], from: number, to: number): T[] {
  const next = [...list];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item!);
  return next;
}

// Payloads -------------------------------------------------------------------------------------

const empty = (v: unknown) => v === undefined || v === null || (typeof v === "string" && v.trim() === "") || (typeof v === "number" && !Number.isFinite(v)) || (Array.isArray(v) && v.length === 0);

function cleanOptions(options: SelectOption[]): SelectOption[] {
  return options
    .filter((o) => o.value.trim() !== "")
    .map((o) => ({ value: o.value.trim(), label: o.label.trim() || o.value.trim(), ...(o.instruction?.trim() ? { instruction: o.instruction.trim() } : {}) }));
}

function cleanVariant(v: Variant): Variant {
  const out: Variant = { type: v.type.trim(), label: (v.label ?? "").trim() || v.type.trim() };
  if (v.instruction?.trim()) out.instruction = v.instruction.trim();
  if (v.componentRef) out.componentRef = v.componentRef;
  else if (v.fields?.length) out.fields = v.fields.map(cleanField);
  return out;
}

function cleanOf(of: NonNullable<FieldConstraints["of"]>): NonNullable<FieldConstraints["of"]> {
  if (of.variants?.length) return { variants: of.variants.map(cleanVariant) };
  if (of.componentRef) return { componentRef: of.componentRef };
  if (of.fields?.length) return { fields: of.fields.map(cleanField) };
  const out: NonNullable<FieldConstraints["of"]> = { type: of.type || "string" };
  if (of.constraints) {
    const c = cleanConstraints(out.type!, of.constraints);
    if (c) out.constraints = c;
  }
  return out;
}

/** Drops what is empty and what does not belong to the type; keeps every other constraint Core sent. */
export function cleanConstraints(type: string, c: FieldConstraints | undefined): FieldConstraints | undefined {
  if (!c) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(c)) {
    if (empty(v)) continue;
    if (v === false && ["multiple", "integer", "allowCustom", "uniqueItems", "allowRelative", "trim", "disallowHtml"].includes(k)) continue;
    out[k] = v;
  }
  if (type === "select") {
    const options = cleanOptions((c.options ?? []) as SelectOption[]);
    if (options.length) out.options = options;
    else delete out.options;
  } else delete out.options;
  if (type !== "reference") delete out.targets;
  if (type === "object") {
    if (c.componentRef) delete out.fields;
    else if (c.fields?.length) out.fields = c.fields.map(cleanField);
  } else if (type !== "list") {
    delete out.componentRef;
    delete out.fields;
  }
  if (type === "list" && c.of) out.of = cleanOf(c.of);
  else delete out.of;
  if (type !== "select" && type !== "reference" && type !== "list") {
    delete out.multiple;
    delete out.minItems;
    delete out.maxItems;
  }
  if (type !== "number") {
    delete out.min;
    delete out.max;
    delete out.integer;
    delete out.step;
  }
  if (!["string", "text", "slug", "rich_html"].includes(type)) {
    delete out.minLength;
    delete out.maxLength;
  }
  if (type !== "image") delete out.requireAlt;
  return Object.keys(out).length ? (out as FieldConstraints) : undefined;
}

/** A default Core accepts for the type, or nothing. */
export function cleanDefault(field: Field): unknown {
  const v = field.defaultValue;
  if (v === undefined || v === null || v === "") return undefined;
  switch (field.type) {
    case "string":
    case "text":
    case "slug":
    case "url":
    case "rich_html":
    case "date":
    case "datetime":
    case "time":
      return typeof v === "string" ? v : undefined;
    case "number": {
      const n = typeof v === "number" ? v : Number(v);
      return Number.isFinite(n) ? n : undefined;
    }
    case "boolean":
      return typeof v === "boolean" ? v : v === "true" ? true : v === "false" ? false : undefined;
    case "select": {
      const values = new Set((field.constraints?.options ?? []).map((o) => o.value));
      if (field.constraints?.multiple) {
        const list = (Array.isArray(v) ? v : [v]).filter((x): x is string => typeof x === "string" && (values.has(x) || Boolean(field.constraints?.allowCustom)));
        return list.length ? list : undefined;
      }
      return typeof v === "string" && (values.has(v) || field.constraints?.allowCustom) ? v : undefined;
    }
    default:
      // Media, references, groups, lists and JSON keep a default Core sent, as it was.
      return v;
  }
}

/** One field as Core takes it. */
export function cleanField(f: Field): Field {
  const { _uid: _a, _keyTyped: _b, _new: _n, ...rest } = f as DraftField;
  const out: Field = { key: rest.key.trim(), label: rest.label.trim() || rest.key.trim(), type: rest.type, required: Boolean(rest.required) };
  if (rest.fieldId) out.fieldId = rest.fieldId;
  // Everything else Core sent comes back as it was (writable, aiWritable, localized, unique...).
  for (const [k, v] of Object.entries(rest)) {
    if (["key", "label", "type", "required", "fieldId", "constraints", "ui", "defaultValue", "instruction", "description", "readOnly", "sortable"].includes(k)) continue;
    if (v !== undefined && v !== null && v !== "") (out as unknown as Record<string, unknown>)[k] = v;
  }
  if (rest.instruction?.trim()) out.instruction = rest.instruction.trim();
  if (rest.description?.trim()) out.description = rest.description.trim();
  if (rest.readOnly) out.readOnly = true;
  if (rest.sortable) out.sortable = true;
  const c = cleanConstraints(rest.type, rest.constraints);
  if (c) out.constraints = c;
  const d = cleanDefault({ ...rest, constraints: c });
  if (d !== undefined) out.defaultValue = d;
  const ui = rest.ui ?? {};
  const cleanUi: Field["ui"] = {};
  if (ui.group?.trim()) cleanUi.group = ui.group.trim();
  if (typeof ui.order === "number" && Number.isFinite(ui.order) && ui.order !== 0) cleanUi.order = Math.round(ui.order);
  if (ui.width && ui.width !== "full") cleanUi.width = ui.width;
  if (ui.placeholder?.trim()) cleanUi.placeholder = ui.placeholder.trim();
  if (Object.keys(cleanUi).length) out.ui = cleanUi;
  return out;
}

export interface ModelDraft {
  slug: string;
  singularName: string;
  pluralName: string;
  kind: "collection" | "singleton";
  instruction: string;
  urlTemplate: string;
  displayField: string;
  slugSourceField: string;
  capabilities: { draft: boolean; publish: boolean; schedule: boolean; delete: boolean; localize: boolean };
  fields: DraftField[];
}

export const DEFAULT_CAPABILITIES = { draft: true, publish: true, schedule: true, delete: true, localize: false };

export function modelDraftOf(pt: PostType | PostTypeRecord): ModelDraft {
  return {
    slug: pt.slug,
    singularName: pt.singularName,
    pluralName: pt.pluralName,
    kind: pt.kind === "singleton" ? "singleton" : "collection",
    instruction: pt.instruction ?? "",
    urlTemplate: pt.urlTemplate ?? "",
    displayField: pt.displayField ?? "",
    slugSourceField: pt.slugSourceField ?? "",
    capabilities: { ...DEFAULT_CAPABILITIES, ...(pt.capabilities ?? {}) },
    fields: pt.fields.map(draftOf),
  };
}

export function newModelDraft(kind: "collection" | "singleton" = "collection"): ModelDraft {
  return { slug: "", singularName: "", pluralName: "", kind, instruction: "", urlTemplate: "", displayField: "", slugSourceField: "", capabilities: { ...DEFAULT_CAPABILITIES }, fields: [] };
}

/** The create body for a new model. */
export function createPostTypePayload(d: ModelDraft): CreatePostTypeInput {
  const fields = d.fields.map(cleanField);
  const keys = new Set(fields.map((f) => f.key));
  return {
    slug: d.slug.trim(),
    singularName: d.singularName.trim(),
    pluralName: (d.kind === "singleton" ? d.pluralName.trim() || d.singularName.trim() : d.pluralName.trim()),
    kind: d.kind,
    instruction: d.instruction.trim(),
    capabilities: { ...d.capabilities },
    urlTemplate: d.urlTemplate.trim(),
    displayField: keys.has(d.displayField) ? d.displayField : "",
    slugSourceField: keys.has(d.slugSourceField) ? d.slugSourceField : "",
    fields,
  };
}

/** The PATCH body for a stored model: what changed, with emptied strings in clearFields. */
export function updatePostTypePayload(before: PostType | PostTypeRecord, d: ModelDraft): UpdatePostTypeInput {
  const next = createPostTypePayload(d);
  const out: UpdatePostTypeInput = { clearFields: [] };
  if (next.singularName !== before.singularName) out.singularName = next.singularName;
  if (next.pluralName !== before.pluralName) out.pluralName = next.pluralName;
  const caps = { ...DEFAULT_CAPABILITIES, ...(before.capabilities ?? {}) };
  if (JSON.stringify(next.capabilities) !== JSON.stringify(caps)) out.capabilities = next.capabilities;
  for (const k of ["instruction", "urlTemplate", "displayField", "slugSourceField"] as const) {
    const was = (before[k] ?? "") as string;
    if (next[k] === was) continue;
    if (next[k] === "") out.clearFields!.push(k);
    else out[k] = next[k];
  }
  const fieldsBefore = JSON.stringify(before.fields.map(cleanField));
  if (JSON.stringify(next.fields) !== fieldsBefore) out.fields = next.fields;
  return out;
}

export interface ComponentDraft {
  slug: string;
  label: string;
  instruction: string;
  aiWritable: boolean;
  fields: DraftField[];
}

export function componentDraftOf(c: Component | ComponentRecord): ComponentDraft {
  return { slug: c.slug, label: c.label, instruction: c.instruction ?? "", aiWritable: (c as ComponentRecord).aiWritable ?? true, fields: c.fields.map(draftOf) };
}

export function newComponentDraft(): ComponentDraft {
  return { slug: "", label: "", instruction: "", aiWritable: true, fields: [] };
}

export function createComponentPayload(d: ComponentDraft): CreateComponentInput {
  return { slug: d.slug.trim(), label: d.label.trim(), instruction: d.instruction.trim(), ...(d.aiWritable ? {} : { aiWritable: false }), fields: d.fields.map(cleanField) };
}

export function updateComponentPayload(before: Component | ComponentRecord, d: ComponentDraft): UpdateComponentInput {
  const next = createComponentPayload(d);
  const out: UpdateComponentInput = { clearFields: [] };
  if (next.label !== before.label) out.label = next.label;
  if (next.instruction !== (before.instruction ?? "")) {
    if (next.instruction === "") out.clearFields!.push("instruction");
    else out.instruction = next.instruction;
  }
  const wasAi = (before as ComponentRecord).aiWritable ?? true;
  if (d.aiWritable !== wasAi) out.aiWritable = d.aiWritable;
  if (JSON.stringify(next.fields) !== JSON.stringify(before.fields.map(cleanField))) out.fields = next.fields;
  return out;
}

/** Whether a PATCH body changes anything. */
export const changes = (body: UpdatePostTypeInput | UpdateComponentInput) => Object.keys(body).some((k) => k !== "clearFields") || (body.clearFields?.length ?? 0) > 0;

// Core's issues, on the right field ------------------------------------------------------------

/**
 * Where a Core issue belongs: `fields.hero.constraints.options[0].value` → the field `hero`
 * (its top-level key) and the rest of the path; `slug` or `displayField` → the model itself.
 */
export function issueTarget(path: string | undefined): { field: string | null; rest: string } {
  if (!path) return { field: null, rest: "" };
  const m = /^fields(?:\.([a-z][a-zA-Z0-9_]*)|\[(\d+)\])(?:\.(.*))?$/.exec(path);
  if (!m) return { field: null, rest: path };
  return { field: m[1] ?? `#${m[2]}`, rest: m[3] ?? "" };
}

/** Core's issues grouped by field key (or `#index`), and the model's own. */
export function groupIssues(issues: { field?: string; message: string }[] = []): { fields: Record<string, { rest: string; message: string }[]>; model: Record<string, string> } {
  const fields: Record<string, { rest: string; message: string }[]> = {};
  const model: Record<string, string> = {};
  for (const i of issues) {
    const t = issueTarget(i.field);
    if (t.field) (fields[t.field] ??= []).push({ rest: t.rest, message: i.message });
    else model[t.rest || "form"] ??= i.message;
  }
  return { fields, model };
}

/** Problems Studio can name before asking Core (Core still has the last word). */
export function localProblems(fields: Field[], kind: "model" | "component" = "model"): Record<string, string> {
  const out: Record<string, string> = {};
  const seen = new Set<string>();
  fields.forEach((f, i) => {
    const id = f.key || `#${i}`;
    if (!KEY_RE.test(f.key)) out[id] = "Keys start with a letter and use letters, digits and underscores.";
    else if (isReservedKey(f.key, f.type)) out[id] = `"${f.key}" is reserved.`;
    else if (seen.has(f.key)) out[id] = `Another field uses "${f.key}".`;
    seen.add(f.key);
    const c = f.constraints;
    if (out[id]) return;
    if (f.type === "select" && !c?.allowCustom && !(c?.options ?? []).some((o) => o.value.trim())) out[id] = "Add at least one option.";
    if (f.type === "reference" && !(c?.targets ?? []).length) out[id] = "Choose what it can point to.";
    if (f.type === "object" && !c?.componentRef && !(c?.fields ?? []).length) out[id] = "Choose a component or add fields.";
    if (f.type === "list" && c?.of?.variants && c.of.variants.some((v) => !SLUG_RE.test(v.type) || (!v.componentRef && !(v.fields ?? []).length))) out[id] = "Each kind of item needs a name and a component or fields.";
  });
  void kind;
  return out;
}
