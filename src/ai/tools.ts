/**
 * The assistant's tools: every one acts through Studio's own API client and store, with the
 * signed-in person's session and role. Four tiers (STUDIO_ARCHITECTURE.md §5.3):
 *
 * - Read: runs at once.
 * - Draft: runs at once and can be undone; every draft write of one assistant turn is one undo
 *   step (runtime.ts). Entry changes go through the store (so the preview updates as they happen);
 *   redirects, visibility, site details and media text record how to take them back.
 * - Schema: checked like Schema Studio checks it before Core is asked, then the schema is read
 *   again and a Schema tab opens. Asks first unless the person chose "Run at once".
 * - High-Impact: always stops at an Approval Card that only a click can approve. The card is
 *   built here, from the tool's real arguments, never from what the model says about them.
 *
 * Tools the person's role cannot use are never offered to the model (`toolsFor`).
 *
 * The tools for Core features added after §5.3 (versions, the trash and archive, schedules,
 * batches, reference options, media import and deletion, webhook deliveries, the audit log) live
 * in ./tools/*.ts, built from the shared pieces in ./tools/kit.ts; this file lists them all.
 */
import { ApiError, delivery, mediaSrc, sites as sitesApi } from "../lib/api";
import { defaultBlock, variantLabel, variantsOf } from "../lib/blocks";
import { applyPatch, clone, isObject, move } from "../lib/patch";
import { sanitizeSvg } from "../lib/svg";
import { CORE_FIELD_TYPES, componentDraftOf, createComponentPayload, createPostTypePayload, draftOf, isValidSlug, localProblems, modelDraftOf, newComponentDraft, newModelDraft, updateComponentPayload, updatePostTypePayload, changes as hasChanges } from "../lib/schemaPayload";
import { store as appStore, type Entry, type Store } from "../lib/store";
import type { Data, Field, User, Visibility, VisibilityArtifact } from "../lib/types";
import { WEBHOOK_EVENTS } from "../lib/types";
import { entryDiff } from "../lib/diff";
import type { Approval, ArtifactTab, JsonSchema, StepSubject, ToolSpec, ToolTier } from "./types";
import { skillTools } from "./skills/tool";
import { batchEntries, searchReferenceOptions } from "./tools/content";
import { listSchemaVersions, recentActivity, restoreVersion } from "./tools/history";
import { archiveEntry, cancelSchedule, listScheduled, listTrash, purgeEntry, restoreEntry } from "./tools/lifecycle";
import { deleteMedia, importMediaFromUrl } from "./tools/media";
import { listTranslations, translateEntry } from "./tools/languages";
import { listWebhookDeliveries, replayWebhookDelivery, updateWebhook } from "./tools/webhooks";
import { WORKSPACE_TOOLS } from "./tools/workspace";
import { isWorkspaceAvailable, workspaceApi } from "../lib/workspace";
import {
  adminBrief,
  adminLabel,
  brief,
  by,
  call,
  canEditSome,
  checkKeys,
  compact,
  componentRef,
  coreError,
  data,
  editable,
  entry,
  entryIn,
  IN_LOCALE,
  languageName,
  LOCALE_ARG,
  localeArg,
  failureText,
  fieldNames,
  focalPoint,
  futureTime,
  int,
  modelRef,
  note,
  obj,
  previewTab,
  quote,
  sameSnap,
  scoped,
  snapOf,
  str,
  tabFor,
  text,
  ToolError,
  viewOf,
  whenText,
  type Prepared,
  type Scope,
  type SiteApi,
  type Snap,
  type ToolDef,
  type ToolEnv,
  type ToolOutcome,
} from "./tools/kit";

export { previewTab, tabFor, ToolError, viewOf } from "./tools/kit";
export type { Prepared, Scope, ToolDef, ToolEnv, ToolOutcome } from "./tools/kit";

// The table -------------------------------------------------------------------------------------

/** Every tool by tier: §5.3 of the architecture, then the tools for Core features added since (./tools/*). */
export const TOOL_TABLE: Record<ToolTier, readonly string[]> = {
  read: [
    "list_sites", "get_site", "get_schema", "list_entries", "get_entry", "get_singleton", "list_media", "get_visibility", "preview_visibility_artifact", "list_redirects", "list_webhooks", "list_versions", "diff_versions",
    "load_skill", "list_schema_versions", "list_trash", "list_scheduled", "search_reference_options", "list_webhook_deliveries", "recent_activity",
    "list_translations",
    "list_files", "read_file", "search_files", "get_build_status", "web_fetch",
  ],
  draft: [
    "create_page", "create_entry", "update_entry_draft", "update_singleton_draft", "add_block", "update_block", "move_block", "remove_block", "upload_media", "update_media_meta", "create_redirect", "update_visibility", "update_site_details",
    "restore_version", "restore_entry", "import_media_from_url",
    "translate_entry",
    "write_file", "edit_file", "delete_file", "build_preview",
  ],
  schema: ["create_component", "update_component", "create_post_type", "update_post_type"],
  high: [
    "publish_entries", "schedule_entry", "unpublish_entry", "trash_entry", "delete_post_type", "delete_component", "delete_redirect", "create_webhook", "delete_webhook", "test_webhook", "pause_agent_writes", "resume_agent_writes", "import_site_ndjson",
    "cancel_schedule", "archive_entry", "purge_entry", "batch_entries", "delete_media", "replay_webhook_delivery", "update_webhook",
  ],
};


// Input schemas -----------------------------------------------------------------------------------

const FIELD: JsonSchema = {
  type: "object",
  description: "A field: key (letters, digits, underscores; starts lowercase), label, type, and constraints where the type needs them (select: options [{value,label}]; reference: targets [post type slugs]; object: componentRef or fields; list: of {type|componentRef|fields|variants}).",
  properties: {
    key: str("Field key, e.g. heading."),
    label: str("Human label."),
    type: { type: "string", enum: [...CORE_FIELD_TYPES] },
    required: { type: "boolean" },
    instruction: str("How to write this field (shown to writers and agents)."),
    constraints: data("Type constraints, as Core's schema defines them."),
  },
  required: ["key", "label", "type"],
};
const fields = (description: string): JsonSchema => ({ type: "array", description, items: FIELD });

/** Checks a value against a tool's input schema (types, required keys, enums, unknown keys). */
export function validateInput(schema: JsonSchema, value: unknown, path = "input"): string | null {
  const t = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : [];
  if (t.length) {
    const ok = t.some((type) => {
      if (type === "object") return isObject(value);
      if (type === "array") return Array.isArray(value);
      if (type === "integer") return typeof value === "number" && Number.isInteger(value);
      if (type === "number") return typeof value === "number" && Number.isFinite(value);
      if (type === "null") return value === null;
      return typeof value === type;
    });
    if (!ok) return `${path} should be ${t.join(" or ")}.`;
  }
  if (schema.enum && !schema.enum.includes(value as string)) return `${path} should be one of ${schema.enum.join(", ")}.`;
  if (typeof value === "number" && schema.minimum !== undefined && value < schema.minimum) return `${path} should be at least ${schema.minimum}.`;
  if (typeof value === "number" && schema.maximum !== undefined && value > schema.maximum) return `${path} should be at most ${schema.maximum}.`;
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) return `${path} needs at least ${schema.minItems} item(s).`;
    if (schema.maxItems !== undefined && value.length > schema.maxItems) return `${path} holds at most ${schema.maxItems} item(s); this has ${value.length}.`;
    if (schema.items) for (let i = 0; i < value.length; i++) {
      const e = validateInput(schema.items, value[i], `${path}[${i}]`);
      if (e) return e;
    }
  }
  if (isObject(value) && schema.properties) {
    for (const k of schema.required ?? []) if (value[k] === undefined || value[k] === null) return `${path}.${k} is required.`;
    for (const [k, v] of Object.entries(value)) {
      const sub = schema.properties[k];
      if (!sub) {
        if (schema.additionalProperties === false) return `${path}.${k} is not a known argument (known: ${Object.keys(schema.properties).join(", ")}).`;
        continue;
      }
      if (v === undefined) continue;
      const e = validateInput(sub, v, `${path}.${k}`);
      if (e) return e;
    }
  }
  return null;
}

// Helpers ---------------------------------------------------------------------------------------


function pages(env: ToolEnv) {
  const p = env.store.model.pages;
  if (!p) throw new ToolError("This site has no pages with blocks.");
  return p;
}

function pageOf(env: ToolEnv, id: unknown, locale?: unknown): { page: Entry; blocks: Data[]; field: string } {
  const p = pages(env);
  const page = entryIn(env, id, locale);
  if (page.postType !== p.postType) throw new ToolError(`"${env.store.label(page)}" is not a page (it is a ${page.postType} entry).`);
  return { page, blocks: ((page.data[p.blocksField] as Data[] | undefined) ?? []).slice(), field: p.blocksField };
}

/** A singleton, or with `locale` its version in that language (a clear refusal when there is none yet). */
function singletonIn(env: ToolEnv, postType: unknown, locale: unknown): Entry {
  const s = env.store;
  const slug = text(postType);
  const l = localeArg(env, locale);
  const e = s.singleton(slug, l);
  if (e) return e;
  const base = s.singleton(slug);
  if (!base || !l) throw new ToolError(`No singleton "${slug}". Singletons: ${s.model.singletons.join(", ")}.`);
  const how = s.localizable(slug) ? ` Make one with translate_entry (id ${base.id}, locale "${l}").` : ` ${s.postType(slug)?.pluralName ?? slug} are not translated on this site.`;
  throw new ToolError(`${s.label(base)} has no ${languageName(l)} version yet: the site shows the ${languageName(s.defaultLocale)} one there.${how}`);
}

/** A card row's detail with the entry's language, on a multilingual site ("Post · French"). */
function inLanguage(env: ToolEnv, e: Entry, detail?: string): string | undefined {
  const s = env.store;
  if (!s.multilingual) return detail;
  return [detail, languageName(s.localeOf(e))].filter(Boolean).join(" · ");
}

/** The language a new entry is written in: undefined for the default (the request stays as before). */
function createLocale(env: ToolEnv, postType: string, locale: unknown): string | undefined {
  const s = env.store;
  const l = localeArg(env, locale);
  if (!l || l === s.defaultLocale) return undefined;
  if (!s.localizable(postType)) throw new ToolError(`${s.postType(postType)?.pluralName ?? postType} are not translated on this site, so they are written in ${languageName(s.defaultLocale)}.`);
  return l;
}

function blockAt(blocks: Data[], index: unknown): Data {
  const i = Number(index);
  const b = blocks[i];
  if (!Number.isInteger(i) || !b) throw new ToolError(`No block at index ${String(index)} (the page has ${blocks.length} blocks, numbered from 0).`);
  return b;
}

/** A block type's display name ("Hero"), as the editor's Layers shows it. */
function typeLabel(env: ToolEnv, type: unknown): string {
  const t = String(type ?? "block");
  const pages = env.store.model.pages;
  const variant = pages ? variantsOf(env.store.schema, pages.postType, pages.blocksField).find((v) => v.type === t) : undefined;
  return variantLabel(env.store.model, variant, t);
}

/** A block as a receipt names it: its type's name and, when it has one, its heading. */
function blockTitle(env: ToolEnv, b: Data | undefined): string {
  if (!b) return "a block";
  const name = typeLabel(env, b.type);
  for (const k of ["heading", "title", "label", "name"]) if (typeof b[k] === "string" && (b[k] as string).trim()) return `${name} “${quote((b[k] as string).trim(), 32)}”`;
  return name;
}


/** An entry as a step's subject: a page, or one of its model's entries ("post"/"posts"). */
export function entrySubject(env: Pick<ToolEnv, "store">, e: Entry): StepSubject {
  const s = env.store;
  if (s.model.pages && e.postType === s.model.pages.postType) return { name: s.label(e), noun: "page", nouns: "pages" };
  const pt = s.postType(e.postType);
  return { name: s.label(e), noun: (pt?.singularName ?? "entry").toLowerCase(), nouns: (pt?.pluralName ?? "entries").toLowerCase() };
}

/** What a finished step was about, for the run's line (ai/steps.ts): its page, entry, block, file or model. */
export function subjectOf(env: Pick<ToolEnv, "store">, name: string, input: Data, o: ToolOutcome): StepSubject | undefined {
  const s = env.store;
  const out = isObject(o.output) ? (o.output as Record<string, unknown>) : {};
  const byId = (id: unknown) => (typeof id === "string" ? s.get(id) : undefined);
  const view = o.tab?.kind === "preview" && o.tab.view.kind !== "route" ? o.tab.view.id : undefined;
  const e = byId(out.pageId) ?? byId(out.id) ?? byId(view) ?? byId(input.pageId) ?? byId(input.id);
  const object = o.summary.split(" · ")[0]!.replace(/^\S+\s*/, "");
  if (/^(add|move|remove)_block$/.test(name) && e) return { name: object, noun: "section", nouns: "sections", page: s.label(e) };
  if (e) return entrySubject(env, e);
  if (o.tab?.kind === "schema") return { name: object, noun: o.tab.target, nouns: `${o.tab.target}s` };
  if (o.tab?.kind === "visibility") return { name: o.tab.artifact, noun: "file", nouns: "files" };
  if (typeof out.filename === "string") return { name: out.filename, noun: "file", nouns: "files" };
  return undefined;
}

const schemaTab = (target: "model" | "component", slug: string, title: string): ArtifactTab => ({ id: `schema:${target}:${slug}`, kind: "schema", target, slug, title: `${target === "model" ? "Model" : "Component"}: ${title}` });

function fieldRows(list: Field[]): Approval["rows"] {
  return list.map((f) => ({ label: f.label || f.key, mono: f.key, detail: `${f.type}${f.required ? " · required" : ""}` }));
}

function asFields(v: unknown): Field[] {
  return Array.isArray(v) ? (v as Field[]) : [];
}

function fieldProblems(list: Field[], kind: "model" | "component"): void {
  const problems = localProblems(list, kind);
  const first = Object.entries(problems)[0];
  if (first) throw new ToolError(`Field ${first[0]}: ${first[1]}`);
}


// Uploads ---------------------------------------------------------------------------------------

/** What upload_media accepts: images only, at most 5 MB. */
export const UPLOAD_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif", "image/avif", "image/svg+xml"] as const;
export const UPLOAD_LIMIT = 5 * 1024 * 1024;
const EXT: Record<(typeof UPLOAD_TYPES)[number], string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif", "image/avif": "avif", "image/svg+xml": "svg" };

/** Whether the bytes start the way a file of that type does (a PNG named .png is a PNG). */
function looksLike(type: string, b: Uint8Array): boolean {
  const at = (i: number, ...v: number[]) => v.every((x, j) => b[i + j] === x);
  const ascii = (i: number, t: string) => [...t].every((c, j) => b[i + j] === c.charCodeAt(0));
  switch (type) {
    case "image/png":
      return at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
    case "image/jpeg":
      return at(0, 0xff, 0xd8, 0xff);
    case "image/gif":
      return ascii(0, "GIF87a") || ascii(0, "GIF89a");
    case "image/webp":
      return ascii(0, "RIFF") && ascii(8, "WEBP");
    case "image/avif":
      return ascii(4, "ftyp") && (ascii(8, "avif") || ascii(8, "avis"));
    default:
      return false;
  }
}

/** A file name as Media keeps it: lowercase words and hyphens, with the type's own extension. */
export function uploadName(name: string, type: (typeof UPLOAD_TYPES)[number]): string {
  const base = (name.split(/[\\/]/).pop() ?? "")
    .toLowerCase()
    .replace(/\.[a-z0-9]{1,5}$/, "")
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/[-.]{2,}/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 80);
  return `${base || "image"}.${EXT[type]}`;
}

/**
 * The file an upload_media call describes, checked: SVG markup is rebuilt from safe shapes
 * (lib/svg.ts) and refused when nothing drawable is left; other images must be an allowed type,
 * decode from base64, start like that type and stay within 5 MB.
 */
export function uploadFile(i: Data): { file: File; type: (typeof UPLOAD_TYPES)[number]; bytes: number } {
  const svg = typeof i.svg === "string" ? i.svg : undefined;
  const b64 = typeof i.dataBase64 === "string" ? i.dataBase64 : undefined;
  if (svg !== undefined && b64 !== undefined) throw new ToolError("Give either svg or dataBase64, not both.");
  if (svg !== undefined) {
    if (i.contentType !== undefined && i.contentType !== "image/svg+xml") throw new ToolError("SVG markup is uploaded as image/svg+xml.");
    const clean = sanitizeSvg(svg);
    if (!clean || !/<(path|circle|ellipse|rect|line|polyline|polygon)\b/.test(clean)) throw new ToolError("Nothing drawable was left after removing unsafe parts of the SVG (scripts, styles, text, links, external references). Send shapes only: path, circle, rect, line, polygon.");
    const markup = clean.replace(/^<svg\b/, '<svg xmlns="http://www.w3.org/2000/svg"');
    const bytes = new TextEncoder().encode(markup);
    if (bytes.length > UPLOAD_LIMIT) throw new ToolError("The SVG is larger than 5 MB.");
    return { file: new File([bytes], uploadName(text(i.filename), "image/svg+xml"), { type: "image/svg+xml" }), type: "image/svg+xml", bytes: bytes.length };
  }
  if (b64 === undefined) throw new ToolError("Give svg (markup) or dataBase64 with contentType.");
  const type = text(i.contentType) as (typeof UPLOAD_TYPES)[number];
  if (!UPLOAD_TYPES.includes(type) || type === "image/svg+xml") throw new ToolError(`contentType must be one of ${UPLOAD_TYPES.filter((t) => t !== "image/svg+xml").join(", ")} (send SVG as svg markup).`);
  const raw = b64.replace(/^data:[^;,]*;base64,/, "").replace(/\s+/g, "");
  if (!raw || raw.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) throw new ToolError("dataBase64 is not valid base64.");
  if (Math.floor((raw.length * 3) / 4) > UPLOAD_LIMIT + 3) throw new ToolError("The image is larger than 5 MB.");
  let bin: string;
  try {
    bin = atob(raw);
  } catch {
    throw new ToolError("dataBase64 is not valid base64.");
  }
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  if (bytes.length > UPLOAD_LIMIT) throw new ToolError("The image is larger than 5 MB.");
  if (!looksLike(type, bytes)) throw new ToolError(`The data is not a ${EXT[type].toUpperCase()} image.`);
  return { file: new File([bytes], uploadName(text(i.filename), type), { type }), type, bytes: bytes.length };
}

// The tools ---------------------------------------------------------------------------------------

const TOOLS: ToolDef[] = [
  // Read ----------------------------------------------------------------------------------------
  {
    name: "list_sites",
    tier: "read",
    description: "Lists the sites of this OvertCMS (slug, name, address). The chat works on one site at a time.",
    input_schema: obj({}),
    allowed: by("site.read"),
    describe: () => "Listed sites",
    run: async (env) => {
      const list = await call(env.listSites());
      return { output: list.map((s) => ({ slug: s.slug, name: s.name, baseUrl: s.baseUrl ?? null, agentWritesPaused: Boolean(s.agentWritesPaused) })), summary: `Listed ${list.length} sites` };
    },
  },
  {
    name: "get_site",
    tier: "read",
    description: "The open site's details: name, address, time zone, languages, instruction, and whether agent writes are paused.",
    input_schema: obj({}),
    allowed: by("site.read"),
    describe: (env) => `Read ${env.store.site?.name ?? "the site"}`,
    run: async (env) => {
      const s = await call(env.api.site.get());
      return { output: { slug: s.slug, name: s.name, baseUrl: s.baseUrl, timezone: s.timezone, defaultLocale: s.defaultLocale, locales: s.locales, instruction: s.instruction, agentWritesPaused: s.agentWritesPaused, pending: env.store.pending.length }, summary: `Read ${s.name}` };
    },
  },
  {
    name: "get_schema",
    tier: "read",
    description: "Full field definitions of one model (postType) or one component, or, with neither, the slugs of all of them.",
    input_schema: obj({ postType: str("A model slug."), component: str("A component slug.") }),
    allowed: by("schema.read"),
    describe: (env, i) => (i.postType ? `Read ${modelRef(env, i.postType)}` : i.component ? `Read ${componentRef(env, i.component)}` : "Read the schema"),
    run: async (env, i) => {
      const s = env.store;
      if (i.postType) {
        const pt = s.postType(text(i.postType));
        if (!pt) throw new ToolError(`No model "${text(i.postType)}". Models: ${s.schema.postTypes.map((p) => p.slug).join(", ")}.`);
        return { output: pt, summary: `Read ${pt.pluralName} model`, tab: schemaTab("model", pt.slug, pt.pluralName) };
      }
      if (i.component) {
        const c = s.component(text(i.component));
        if (!c) throw new ToolError(`No component "${text(i.component)}". Components: ${s.schema.components.map((x) => x.slug).join(", ")}.`);
        return { output: c, summary: `Read ${c.label} component`, tab: schemaTab("component", c.slug, c.label) };
      }
      return { output: { postTypes: s.schema.postTypes.map((p) => ({ slug: p.slug, kind: p.kind, name: p.pluralName })), components: s.schema.components.map((c) => ({ slug: c.slug, label: c.label })) }, summary: "Read the schema" };
    },
  },
  {
    name: "list_entries",
    tier: "read",
    description:
      "Lists entries of a collection model (id, slug, title, status, path). `query` filters the entries Studio holds by words in the title or slug, newest last. `q` has Core search the entries' text instead (newest first); Core is also asked for archived or trashed entries (status) and with includeTrashed. status changed means: with draft changes not yet published. On a multilingual site: the default language's entries, or another's with locale.",
    input_schema: obj(
      {
        postType: str("The collection's slug."),
        query: str("Words to match in the title or slug (entries Studio holds)."),
        q: str("Words for Core's search of the entries' text."),
        status: { type: "string", enum: ["draft", "published", "scheduled", "changed", "archived", "trashed"] },
        includeTrashed: { type: "boolean", description: "Also list entries in the trash (asks Core)." },
        limit: int("At most this many (default 25).", 1),
        locale: LOCALE_ARG("Entries in this language (one of the site's locales). Default: the site's default language."),
      },
      ["postType"],
    ),
    allowed: by("entries.read"),
    describe: (env, i) => `Listed ${env.store.postType(text(i.postType))?.pluralName.toLowerCase() ?? "entries"}`,
    run: async (env, i) => {
      const s = env.store;
      const pt = s.postType(text(i.postType));
      if (!pt) throw new ToolError(`No model "${text(i.postType)}". Models: ${s.schema.postTypes.map((p) => p.slug).join(", ")}.`);
      if (s.unreadable.has(pt.slug)) throw new ToolError(`This account may not read ${pt.pluralName}.`);
      const q = text(i.query).toLowerCase();
      const locale = localeArg(env, i.locale);
      const pending = new Set(s.pending.map((p) => p.entry.id));
      const limit = typeof i.limit === "number" ? i.limit : 25;
      const noun = (n: number) => (n === 1 ? pt.singularName.toLowerCase() : pt.pluralName.toLowerCase());
      const search = text(i.q).trim();
      // Core's own search and the entries Studio does not hold (archived, trashed) come from Core.
      if (search || i.includeTrashed === true || i.status === "archived" || i.status === "trashed") {
        const status = i.status && i.status !== "changed" ? text(i.status) : undefined;
        const inLocale = locale ?? (s.multilingual ? s.defaultLocale : undefined);
        const page = await call(env.api.content.page(pt.slug, { ...(search ? { q: search } : {}), ...(status ? { status } : {}), ...(i.includeTrashed === true || status === "trashed" ? { includeTrashed: true } : {}), ...(inLocale ? { locale: inLocale } : {}), limit: Math.min(limit, 100) }));
        let found = page.items;
        if (i.status === "changed") found = found.filter((a) => pending.has(a.id));
        if (q) found = found.filter((a) => adminLabel(env, a).toLowerCase().includes(q) || a.slug.toLowerCase().includes(q));
        return { output: { total: found.length, more: page.hasMore, entries: found.map((a) => adminBrief(env, a)) }, summary: `Listed ${found.length} ${noun(found.length)}` };
      }
      let list = s.list(pt.slug, locale);
      if (q) list = list.filter((e) => s.label(e).toLowerCase().includes(q) || e.slug.toLowerCase().includes(q));
      if (i.status === "changed") list = list.filter((e) => pending.has(e.id));
      else if (i.status) list = list.filter((e) => e.status === i.status);
      return { output: { total: list.length, entries: list.slice(-limit).map((e) => brief(env, e)) }, summary: `Listed ${list.length} ${noun(list.length)}` };
    },
  },
  {
    name: "get_entry",
    tier: "read",
    description: "One entry's current draft (all its fields, blocks included), by id, or by postType and slug. On a multilingual site, locale reads its version in that language, and the answer names its translations.",
    input_schema: obj({ id: str("The entry id."), postType: str("With slug: the model."), slug: str("With postType: the entry's slug."), locale: IN_LOCALE }),
    allowed: by("entries.read"),
    describe: (env, i) => `Read ${env.store.label(env.store.get(text(i.id))) || `a ${env.store.postType(text(i.postType))?.singularName.toLowerCase() ?? "entry"}`}`,
    run: async (env, i) => {
      const s = env.store;
      const locale = localeArg(env, i.locale);
      const e = i.id ? entryIn(env, i.id, locale) : s.list(text(i.postType), locale).find((x) => x.slug === text(i.slug));
      if (!e) throw new ToolError(`No ${text(i.postType)} entry with slug "${text(i.slug)}"${locale ? ` in ${languageName(locale)}` : ""}.`);
      const v = viewOf(env, e);
      const translations = s.multilingual && s.localizable(e.postType) ? { translations: s.translations(e).filter((t) => t.id !== e.id).map((t) => ({ locale: s.localeOf(t), id: t.id, slug: t.slug, status: t.status })) } : {};
      return { output: { ...brief(env, e), data: compact(e.data), published: e.published ? "yes (see status)" : "never", ...translations }, summary: `Read ${s.label(e)}`, tab: v ? previewTab(env, v) : undefined };
    },
  },
  {
    name: "get_singleton",
    tier: "read",
    description: "A singleton's current draft (site settings, navigation, footer…), by its model slug. On a multilingual site, locale reads its version in that language (the site shows the default language's where there is none).",
    input_schema: obj({ postType: str("The singleton's model slug."), locale: LOCALE_ARG() }, ["postType"]),
    allowed: by("entries.read"),
    describe: (env, i) => `Read ${env.store.postType(text(i.postType))?.singularName ?? "a singleton"}`,
    run: async (env, i) => {
      const e = singletonIn(env, i.postType, i.locale);
      return { output: { ...brief(env, e), data: compact(e.data) }, summary: `Read ${env.store.label(e)}` };
    },
  },
  {
    name: "list_media",
    tier: "read",
    description: "Lists the site's media files (id, file name, kind, size, alt text, caption). Filter by words in the file name or alt text.",
    input_schema: obj({ query: str("Words to match."), limit: int("At most this many (default 30).", 1) }),
    allowed: by("media.read"),
    describe: () => "Listed media",
    run: async (env, i) => {
      const q = text(i.query).toLowerCase();
      const list = env.store.assets.filter((a) => !q || a.filename.toLowerCase().includes(q) || (a.defaultAlt ?? "").toLowerCase().includes(q));
      const limit = typeof i.limit === "number" ? i.limit : 30;
      return { output: { total: list.length, media: list.slice(0, limit).map((a) => ({ id: a.id, filename: a.filename, kind: a.kind, width: a.width, height: a.height, alt: a.defaultAlt ?? "", caption: a.defaultCaption ?? "" })) }, summary: `Listed ${list.length} files` };
    },
  },
  {
    name: "get_visibility",
    tier: "read",
    description: "How the site presents itself to search engines and AI assistants: SEO, robots, sitemap, RSS, llms.txt and per-model settings.",
    input_schema: obj({}),
    allowed: by("site.visibility"),
    describe: () => "Read search & AI settings",
    run: async (env) => {
      const v = await call(env.api.site.visibility());
      return { output: { visibility: v.visibility, models: v.models.map((m) => ({ slug: m.slug, effective: m.effective })) }, summary: "Read search & AI settings" };
    },
  },
  {
    name: "preview_visibility_artifact",
    tier: "read",
    description: "The text Core serves right now for robots.txt, sitemap.xml, rss.xml, llms.txt or llms-full.txt. Opens it in a tab.",
    input_schema: obj({ artifact: { type: "string", enum: ["robots.txt", "sitemap.xml", "rss.xml", "llms.txt", "llms-full.txt"] } }, ["artifact"]),
    allowed: by("site.visibilityPreview"),
    describe: (_e, i) => `Read ${text(i.artifact)}`,
    run: async (env, i) => {
      const artifact = text(i.artifact) as VisibilityArtifact;
      const p = await call(env.api.site.visibilityPreview(artifact));
      return { output: { artifact, enabled: p.enabled, content: compact(p.content) }, summary: `Read ${artifact}`, tab: { id: "visibility", kind: "visibility", title: artifact, artifact } };
    },
  },
  {
    name: "list_redirects",
    tier: "read",
    description: "Lists the site's redirects (id, from, to, status code).",
    input_schema: obj({}),
    allowed: by("redirects.read"),
    describe: () => "Listed redirects",
    run: async (env) => {
      const list = await call(env.api.site.redirects());
      return { output: list.map((r) => ({ id: r.id, fromPath: r.fromPath, toPath: r.toPath, statusCode: r.statusCode })), summary: `Listed ${list.length} redirects` };
    },
  },
  {
    name: "list_webhooks",
    tier: "read",
    description: "Lists the site's webhooks (id, name, URL, events, on or off). Secrets are never shown.",
    input_schema: obj({}),
    allowed: by("webhooks.read"),
    describe: () => "Listed webhooks",
    run: async (env) => {
      const list = await call(env.api.webhooks.list());
      return { output: list.map((h) => ({ id: h.id, name: h.name, url: h.url, events: h.events, enabled: h.enabled })), summary: `Listed ${list.length} webhooks` };
    },
  },
  {
    name: "list_versions",
    tier: "read",
    description: "An entry's saved versions (number, status, when, by whom, message), newest first.",
    input_schema: obj({ id: str("The entry id."), locale: IN_LOCALE }, ["id"]),
    allowed: by("entries.read"),
    describe: (env, i) => `Read the history of ${env.store.label(env.store.get(text(i.id))) || "an entry"}`,
    run: async (env, i) => {
      const e = entryIn(env, i.id, i.locale);
      const loc = env.store.loc(e);
      const list = await call(loc ? env.api.content.versions(e.postType, e.id, loc) : env.api.content.versions(e.postType, e.id));
      return { output: list.slice(0, 30).map((v) => ({ version: v.version, status: v.status, at: v.createdAt, by: v.actor?.displayName ?? v.actor?.name ?? v.actor?.email ?? v.actor?.type ?? null, message: v.commitMessage ?? v.diffSummary ?? null })), summary: `Read ${list.length} versions of ${env.store.label(e)}` };
    },
  },
  {
    name: "diff_versions",
    tier: "read",
    description: "What changed in an entry between two of its versions.",
    input_schema: obj({ id: str("The entry id."), from: int("The earlier version.", 1), to: int("The later version.", 1), locale: IN_LOCALE }, ["id", "from", "to"]),
    allowed: by("entries.read"),
    describe: (env, i) => `Compared versions of ${env.store.label(env.store.get(text(i.id))) || "an entry"}`,
    run: async (env, i) => {
      const e = entryIn(env, i.id, i.locale);
      const loc = env.store.loc(e);
      const d = await call(loc ? env.api.content.diff(e.postType, e.id, Number(i.from), Number(i.to), loc) : env.api.content.diff(e.postType, e.id, Number(i.from), Number(i.to)));
      return { output: compact(d), summary: `Compared v${String(i.from)} and v${String(i.to)} of ${env.store.label(e)}` };
    },
  },
  ...skillTools,
  listSchemaVersions,
  listTrash,
  listScheduled,
  searchReferenceOptions,
  listWebhookDeliveries,
  recentActivity,
  listTranslations,

  // Draft -----------------------------------------------------------------------------------------
  {
    name: "create_page",
    tier: "draft",
    description: "Creates a page as a draft, with a title, an optional slug, and optional blocks (each {type, ...fields}, types from the pages model's block list). On a multilingual site, locale writes it in another language as a page of its own; for a translation of an existing page use translate_entry.",
    input_schema: obj({ title: str("The page title."), slug: str("The page's address slug (letters, digits, dashes)."), blocks: { type: "array", items: data("A block: {type, ...its fields}.") }, locale: LOCALE_ARG("The language it is written in. Default: the site's default language.") }, ["title"]),
    allowed: by("entries.create"),
    describe: (_e, i) => `Created page “${quote(text(i.title))}”`,
    run: async (env, i) => {
      const s = env.store;
      const p = pages(env);
      const locale = createLocale(env, p.postType, i.locale);
      const variants = variantsOf(s.schema, p.postType, p.blocksField);
      const blocks = (Array.isArray(i.blocks) ? (i.blocks as Data[]) : []).map((b, n) => {
        const type = text(b.type);
        if (!variants.some((v) => v.type === type)) throw new ToolError(`blocks[${n}]: no block type "${type}". Types: ${variants.map((v) => v.type).join(", ")}.`);
        return { ...defaultBlock(s.schema, s.model, variants, type), ...b, type };
      });
      const dataIn: Data = { [p.blocksField]: blocks };
      if (p.titleField) dataIn[p.titleField] = text(i.title);
      if (p.slugField && i.slug) dataIn[p.slugField] = text(i.slug);
      const e = await call(locale ? s.create(p.postType, dataIn, text(i.slug) || undefined, { locale }) : s.create(p.postType, dataIn, text(i.slug) || undefined));
      return { output: brief(env, e), summary: `Created page ${s.label(e)}`, tab: tabFor(env, e) };
    },
  },
  {
    name: "create_entry",
    tier: "draft",
    description: "Creates an entry of a collection model as a draft, with its field values (data) and an optional slug. On a multilingual site, locale writes it in another language as an entry of its own; for a translation of an existing entry use translate_entry.",
    input_schema: obj({ postType: str("The collection's slug."), data: data("Field values, by field key."), slug: str("The entry's slug."), locale: LOCALE_ARG("The language it is written in. Default: the site's default language.") }, ["postType", "data"]),
    allowed: by("entries.create"),
    describe: (env, i) => `Created ${env.store.postType(text(i.postType))?.singularName.toLowerCase() ?? "entry"}`,
    run: async (env, i) => {
      const s = env.store;
      const pt = s.postType(text(i.postType));
      if (!pt) throw new ToolError(`No model "${text(i.postType)}".`);
      if (pt.kind === "singleton") throw new ToolError(`${pt.slug} is a singleton: use update_singleton_draft.`);
      const locale = createLocale(env, pt.slug, i.locale);
      checkKeys(env, pt.slug, i.data as Data);
      const e = await call(locale ? s.create(pt.slug, i.data as Data, text(i.slug) || undefined, { locale }) : s.create(pt.slug, i.data as Data, text(i.slug) || undefined));
      return { output: brief(env, e), summary: `Created ${pt.singularName.toLowerCase()} ${s.label(e)}`, tab: tabFor(env, e) };
    },
  },
  {
    name: "update_entry_draft",
    tier: "draft",
    description:
      "Changes fields of an entry's draft: `data` is merged into it (objects merge, lists are replaced, null clears a field). Optionally a new slug, a note for the entry's history (commitMessage), and for a scheduled entry when it comes down (unpublishAt, or clearUnpublishAt for never).",
    input_schema: obj(
      {
        id: str("The entry id."),
        data: data("The fields to change."),
        slug: str("A new slug."),
        commitMessage: str("A short note for the entry's history: why it changed."),
        unpublishAt: str("Scheduled entries only: when it comes down (ISO 8601)."),
        clearUnpublishAt: { type: "boolean", description: "Scheduled entries only: true removes its take-down time." },
        locale: IN_LOCALE,
      },
      ["id"],
    ),
    allowed: canEditSome,
    describe: (env, i) => `Updated ${env.store.label(env.store.get(text(i.id))) || "an entry"}`,
    run: async (env, i) => {
      const s = env.store;
      const e = editable(env, entryIn(env, i.id, i.locale));
      const patch = isObject(i.data) ? (i.data as Data) : {};
      checkKeys(env, e.postType, patch);
      // A take-down time is checked before anything changes. On a live entry it changes the
      // live site, so it goes through unpublish_entry and its approval card instead.
      let takeDown: { unpublishAt?: string; clearUnpublishAt?: boolean } | undefined;
      if (i.unpublishAt !== undefined || i.clearUnpublishAt === true) {
        if (i.unpublishAt !== undefined && i.clearUnpublishAt === true) throw new ToolError("Give unpublishAt or clearUnpublishAt, not both.");
        if (e.status === "published") throw new ToolError(`${s.label(e)} is live: changing when it comes down changes the live site, so use unpublish_entry with ${i.clearUnpublishAt === true ? "clearUnpublishAt" : "unpublishAt"} (the person approves it).`);
        if (e.status !== "scheduled") throw new ToolError(`${s.label(e)} is a draft and has no take-down time. Schedule it with schedule_entry and unpublishAt, or publish it with publish_entries and unpublishAt.`);
        if (!s.can("entry:publish", e.postType)) throw new ToolError(`Changing when ${s.label(e)} comes down needs publish rights. Ask an editor.`);
        takeDown = i.clearUnpublishAt === true ? (e.unpublishAt ? { clearUnpublishAt: true } : undefined) : { unpublishAt: futureTime(i.unpublishAt, "unpublishAt", e.scheduledAt) };
      }
      if (Object.keys(patch).length) s.update(e.id, (d) => applyPatch(d, patch), `AI: update ${s.label(e)}`);
      if (i.slug && text(i.slug) !== e.slug) s.setSlug(e.id, text(i.slug));
      const message = note(i.commitMessage);
      if (message || takeDown) {
        const before = e.unpublishAt;
        await call(s.saveWith(e.id, { ...(message ? { commitMessage: message } : {}), ...takeDown }));
        if (takeDown) env.compensate(`Take-down time of ${s.label(e)}`, async () => void (await s.saveWith(e.id, before ? { unpublishAt: before } : { clearUnpublishAt: true })));
      }
      const now = s.get(e.id)!;
      const what = [...(Object.keys(patch).length ? [fieldNames(env, e.postType, Object.keys(patch))] : []), ...(takeDown ? [takeDown.unpublishAt ? `comes down ${whenText(takeDown.unpublishAt)}` : "no take-down"] : [])];
      return {
        output: { ...brief(env, now), changed: Object.keys(patch), ...(takeDown ? { unpublishAt: now.unpublishAt ?? null } : {}) },
        summary: `Updated ${s.label(now)}${what.length ? ` · ${what.join(", ")}` : ""}`,
        tab: tabFor(env, now),
      };
    },
  },
  {
    name: "update_singleton_draft",
    tier: "draft",
    description: "Changes fields of a singleton's draft (merged as in update_entry_draft). On a multilingual site, locale changes its version in that language.",
    input_schema: obj({ postType: str("The singleton's model slug."), data: data("The fields to change."), locale: LOCALE_ARG() }, ["postType", "data"]),
    allowed: canEditSome,
    describe: (env, i) => `Updated ${env.store.postType(text(i.postType))?.singularName ?? "a singleton"}`,
    run: async (env, i) => {
      const s = env.store;
      const e = singletonIn(env, i.postType, i.locale);
      editable(env, e);
      const patch = i.data as Data;
      checkKeys(env, e.postType, patch);
      s.update(e.id, (d) => applyPatch(d, patch), `AI: update ${s.label(e)}`);
      return { output: { ...brief(env, s.get(e.id)!), changed: Object.keys(patch) }, summary: `Updated ${s.label(e)} · ${fieldNames(env, e.postType, Object.keys(patch))}`, tab: tabFor(env, e) };
    },
  },
  {
    name: "add_block",
    tier: "draft",
    description: "Adds a block to a page: its type (from the pages model's block list) and field values, at an index (default: the end).",
    input_schema: obj({ pageId: str("The page id."), type: str("The block type."), fields: data("The block's field values."), index: int("Where to insert it (0 = first).", 0), locale: IN_LOCALE }, ["pageId", "type"]),
    allowed: canEditSome,
    describe: (env, i) => `Added ${typeLabel(env, i.type)} to ${env.store.label(env.store.get(text(i.pageId))) || "a page"}`,
    run: async (env, i) => {
      const s = env.store;
      const { page, blocks, field } = pageOf(env, i.pageId, i.locale);
      editable(env, page);
      const p = pages(env);
      const variants = variantsOf(s.schema, p.postType, p.blocksField);
      const type = text(i.type);
      if (!variants.some((v) => v.type === type)) throw new ToolError(`No block type "${type}". Types: ${variants.map((v) => v.type).join(", ")}.`);
      const block: Data = { ...defaultBlock(s.schema, s.model, variants, type), ...(isObject(i.fields) ? (i.fields as Data) : {}), type };
      const at = typeof i.index === "number" ? Math.max(0, Math.min(i.index, blocks.length)) : blocks.length;
      blocks.splice(at, 0, block);
      s.update(page.id, (d) => ({ ...d, [field]: blocks }), "AI: add block");
      return { output: { pageId: page.id, index: at, block: compact(block) }, summary: `Added ${blockTitle(env, block)} to ${s.label(page)}`, tab: tabFor(env, page, { index: at }) };
    },
  },
  {
    name: "update_block",
    tier: "draft",
    description: "Changes a block of a page: `fields` is merged into the block at `index` (null clears a field). Its type stays.",
    input_schema: obj({ pageId: str("The page id."), index: int("The block's index (0 = first).", 0), fields: data("The fields to change."), locale: IN_LOCALE }, ["pageId", "index", "fields"]),
    allowed: canEditSome,
    describe: (env, i) => {
      const page = env.store.get(text(i.pageId));
      const b = page && env.store.model.pages ? ((page.data[env.store.model.pages.blocksField] as Data[] | undefined) ?? [])[Number(i.index)] : undefined;
      return `Updated ${env.store.label(page) || "a page"} · ${blockTitle(env, b)}`;
    },
    run: async (env, i) => {
      const s = env.store;
      const { page, blocks, field } = pageOf(env, i.pageId, i.locale);
      editable(env, page);
      const index = Number(i.index);
      const before = blockAt(blocks, index);
      const patch = { ...(i.fields as Data) };
      delete patch.type;
      blocks[index] = { ...applyPatch(before, patch), type: before.type };
      s.update(page.id, (d) => ({ ...d, [field]: blocks }), "AI: edit block");
      return { output: { pageId: page.id, index, block: compact(blocks[index]) }, summary: `Updated ${s.label(page)} · ${blockTitle(env, blocks[index])}`, tab: tabFor(env, page, { index }) };
    },
  },
  {
    name: "move_block",
    tier: "draft",
    description: "Moves a block of a page from one index to another (both counted from 0).",
    input_schema: obj({ pageId: str("The page id."), from: int("The block's index now.", 0), to: int("Its index afterwards.", 0), locale: IN_LOCALE }, ["pageId", "from", "to"]),
    allowed: canEditSome,
    describe: (env, i) => `Moved a block on ${env.store.label(env.store.get(text(i.pageId))) || "a page"}`,
    run: async (env, i) => {
      const s = env.store;
      const { page, blocks, field } = pageOf(env, i.pageId, i.locale);
      editable(env, page);
      const from = Number(i.from);
      const b = blockAt(blocks, from);
      const to = Math.max(0, Math.min(Number(i.to), blocks.length - 1));
      s.update(page.id, (d) => ({ ...d, [field]: move(blocks, from, to) }), "AI: move block");
      return { output: { pageId: page.id, from, to }, summary: `Moved ${blockTitle(env, b)} on ${s.label(page)}`, tab: tabFor(env, page, { index: to }) };
    },
  },
  {
    name: "remove_block",
    tier: "draft",
    description: "Removes the block at an index from a page (a draft change, undoable).",
    input_schema: obj({ pageId: str("The page id."), index: int("The block's index.", 0), locale: IN_LOCALE }, ["pageId", "index"]),
    allowed: canEditSome,
    describe: (env, i) => `Removed a block from ${env.store.label(env.store.get(text(i.pageId))) || "a page"}`,
    run: async (env, i) => {
      const s = env.store;
      const { page, blocks, field } = pageOf(env, i.pageId, i.locale);
      editable(env, page);
      const index = Number(i.index);
      const b = blockAt(blocks, index);
      blocks.splice(index, 1);
      s.update(page.id, (d) => ({ ...d, [field]: blocks }), "AI: remove block");
      return { output: { pageId: page.id, removed: index, blocks: blocks.length }, summary: `Removed ${blockTitle(env, b)} from ${s.label(page)}`, tab: tabFor(env, page) };
    },
  },
  {
    name: "upload_media",
    tier: "draft",
    description: "Uploads an image to Media, the same way the Media library does, and returns its media id and URL. Give `svg` (markup: shapes only, it is sanitised) for icons and simple graphics, or `dataBase64` with `contentType` for PNG, JPEG, WebP, GIF or AVIF (5 MB at most). `alt` is required: what the image shows. Undo removes the file.",
    input_schema: obj(
      {
        filename: str("A descriptive file name, e.g. team-at-the-workshop.webp."),
        alt: str("Alt text: what the image shows, in under 125 characters."),
        caption: str("An optional caption."),
        svg: str("SVG markup for an icon or simple graphic (shapes only)."),
        dataBase64: str("The image's bytes, base64-encoded (a data: URL prefix is allowed)."),
        contentType: { type: "string", enum: [...UPLOAD_TYPES], description: "The image's type, with dataBase64." },
      },
      ["filename", "alt"],
    ),
    allowed: by("media.upload"),
    describe: (_env, i) => `Uploaded ${quote(text(i.filename) || "an image", 48)}`,
    run: async (env, i) => {
      const s = env.store;
      const alt = text(i.alt).trim();
      if (!alt) throw new ToolError("alt is required: say what the image shows.");
      const caption = text(i.caption).trim();
      const { file, type, bytes } = uploadFile(i);
      const asset = await call(s.upload(file));
      // Undo takes the file away again: the upload is part of the turn.
      env.compensate(`Upload of ${asset.filename}`, () => s.removeAsset(asset.id));
      await call(s.updateAsset(asset.id, { alt, ...(caption ? { caption } : {}) }));
      const url = asset.url || mediaSrc(asset.id);
      return { output: { id: asset.id, url, filename: asset.filename, contentType: type, bytes, alt, ...(caption ? { caption } : {}) }, summary: `Uploaded ${asset.filename}` };
    },
  },
  {
    name: "update_media_meta",
    tier: "draft",
    description:
      "Sets a media file's default text: alt text, caption, title, credit, and the focal point crops keep in view (x and y from 0 to 1; 0,0 is the top left). An empty string clears a text; clearFocalPoint removes the focal point.",
    input_schema: obj({
      assetId: str("The media id."),
      alt: str("Alt text: what the image shows."),
      caption: str("Caption."),
      title: str("Title."),
      credit: str("Who made it, or the source to credit."),
      focalPoint: obj({ x: { type: "number", description: "0 (left) to 1 (right)." }, y: { type: "number", description: "0 (top) to 1 (bottom)." } }, ["x", "y"]),
      clearFocalPoint: { type: "boolean", description: "true removes the focal point." },
    }, ["assetId"]),
    allowed: by("media.upload"),
    describe: (env, i) => `Updated ${env.store.assets.find((a) => a.id === text(i.assetId))?.filename ?? "a file"}`,
    run: async (env, i) => {
      const s = env.store;
      const a = s.assets.find((x) => x.id === text(i.assetId));
      if (!a) throw new ToolError(`No media file "${text(i.assetId)}". Use list_media.`);
      if (i.focalPoint !== undefined && i.clearFocalPoint === true) throw new ToolError("Give focalPoint or clearFocalPoint, not both.");
      const before = { alt: a.defaultAlt ?? "", caption: a.defaultCaption ?? "", title: a.defaultTitle ?? "", credit: a.credit ?? "", focalPoint: a.focalPoint ?? null };
      const next = {
        ...(typeof i.alt === "string" ? { alt: i.alt } : {}),
        ...(typeof i.caption === "string" ? { caption: i.caption } : {}),
        ...(typeof i.title === "string" ? { title: i.title } : {}),
        ...(typeof i.credit === "string" ? { credit: i.credit } : {}),
        ...(i.focalPoint !== undefined ? { focalPoint: focalPoint(i.focalPoint) } : i.clearFocalPoint === true ? { focalPoint: null } : {}),
      };
      const keys = Object.keys(next) as (keyof typeof next)[];
      if (!keys.length) throw new ToolError("Say what to change: alt, caption, title, credit or focalPoint.");
      await call(s.updateAsset(a.id, next));
      env.compensate(`Text of ${a.filename}`, () => s.updateAsset(a.id, Object.fromEntries(keys.map((k) => [k, before[k]]))));
      return { output: { id: a.id, ...next }, summary: `Updated ${a.filename}` };
    },
  },
  {
    name: "create_redirect",
    tier: "draft",
    description: "Adds a redirect from one path to another (status 301 unless given).",
    input_schema: obj({ fromPath: str("The old path, e.g. /old."), toPath: str("The new path or URL."), statusCode: { type: "integer", enum: [301, 302, 307, 308] } }, ["fromPath", "toPath"]),
    allowed: by("redirects.change"),
    describe: (_e, i) => `Redirected ${text(i.fromPath)} → ${text(i.toPath)}`,
    run: async (env, i) => {
      const r = await call(env.api.site.addRedirect({ fromPath: text(i.fromPath), toPath: text(i.toPath), statusCode: typeof i.statusCode === "number" ? i.statusCode : 301 }));
      const id = r.redirect?.id;
      if (id) env.compensate(`Redirect ${text(i.fromPath)}`, async () => void (await env.api.site.removeRedirect(id)));
      return { output: { id, fromPath: text(i.fromPath), toPath: text(i.toPath) }, summary: `Redirected ${text(i.fromPath)} → ${text(i.toPath)}` };
    },
  },
  {
    name: "update_visibility",
    tier: "draft",
    description: "Changes search & AI settings: `seo`, `aeo` and `models` are merged into the current settings (see get_visibility for their keys).",
    input_schema: obj({ seo: data("SEO settings to change."), aeo: data("AI-assistant (llms.txt) settings to change."), models: data("Per-model settings, by model slug.") }),
    allowed: by("site.updateVisibility"),
    describe: () => "Updated search & AI settings",
    run: async (env, i) => {
      const before = (await call(env.api.site.visibility())).visibility;
      const input: Partial<{ seo: Partial<Visibility["seo"]>; aeo: Partial<Visibility["aeo"]>; models: Visibility["models"] }> = {};
      if (isObject(i.seo)) input.seo = i.seo as Partial<Visibility["seo"]>;
      if (isObject(i.aeo)) input.aeo = i.aeo as Partial<Visibility["aeo"]>;
      if (isObject(i.models)) input.models = i.models as Visibility["models"];
      if (!Object.keys(input).length) throw new ToolError("Give seo, aeo or models to change.");
      await call(env.api.site.updateVisibility(input));
      const undo: typeof input = {};
      if (input.seo) undo.seo = Object.fromEntries(Object.keys(input.seo).map((k) => [k, clone((before.seo as Record<string, unknown>)[k])])) as Partial<Visibility["seo"]>;
      if (input.aeo) undo.aeo = Object.fromEntries(Object.keys(input.aeo).map((k) => [k, clone((before.aeo as Record<string, unknown>)[k])])) as Partial<Visibility["aeo"]>;
      if (input.models) undo.models = Object.fromEntries(Object.keys(input.models).map((k) => [k, clone(before.models?.[k] ?? {})]));
      env.compensate("Search & AI settings", async () => void (await env.api.site.updateVisibility(undo)));
      env.store.visibility = await delivery.visibility(env.store.slug ?? undefined);
      env.store.emit();
      return { output: { changed: Object.keys(input) }, summary: `Updated search & AI · ${Object.keys(input).map((k) => ({ seo: "search engines", aeo: "AI assistants", models: "collections" })[k] ?? k).join(", ")}`, tab: { id: "visibility", kind: "visibility", title: "llms.txt", artifact: input.aeo ? "llms.txt" : "robots.txt" } };
    },
  },
  {
    name: "update_site_details",
    tier: "draft",
    description: "Changes the site's name, address (baseUrl), time zone, languages or instruction.",
    input_schema: obj({ name: str("Site name."), baseUrl: str("The live site's address."), timezone: str("IANA time zone."), defaultLocale: str("Default language."), locales: { type: "array", items: { type: "string" } }, instruction: str("How content on this site should be written.") }),
    allowed: by("site.update"),
    describe: () => "Updated the site's details",
    run: async (env, i) => {
      const s = env.store;
      const before = s.site;
      const keys = (["name", "baseUrl", "timezone", "defaultLocale", "locales", "instruction"] as const).filter((k) => i[k] !== undefined);
      if (!keys.length) throw new ToolError("Give at least one detail to change.");
      const input = Object.fromEntries(keys.map((k) => [k, i[k]]));
      const site = await call(env.api.site.update({ ...input, clearFields: [] }));
      s.site = site;
      s.emit();
      if (before) {
        const back: Record<string, unknown> = {};
        const clear: string[] = [];
        for (const k of keys) {
          const v = before[k];
          if (v === undefined || v === "" || (Array.isArray(v) && !v.length)) clear.push(k);
          else back[k] = v;
        }
        env.compensate("Site details", async () => {
          s.site = await env.api.site.update({ ...back, clearFields: clear });
          s.emit();
        });
      }
      return { output: { changed: keys }, summary: `Updated the site · ${keys.map((k) => ({ name: "name", baseUrl: "address", timezone: "time zone", defaultLocale: "language", locales: "languages", instruction: "instruction" })[k]).join(", ")}` };
    },
  },
  restoreVersion,
  restoreEntry,
  importMediaFromUrl,
  translateEntry,

  // Schema ----------------------------------------------------------------------------------------
  {
    name: "create_component",
    tier: "schema",
    description: "Creates a reusable component (a group of fields, e.g. a block's fields) with a slug, label, instruction and fields.",
    input_schema: obj({ slug: str("lowercase-slug"), label: str("Human name."), instruction: str("What it is for and how to fill it."), fields: fields("Its fields.") }, ["slug", "label", "fields"]),
    allowed: by("schema.components"),
    describe: (_e, i) => `Created ${text(i.label) || "a"} component`,
    prepare: async (_env, i) => ({ approval: { title: `Create ${text(i.label)} component`, rows: fieldRows(asFields(i.fields)), facts: [["Label", text(i.label)]], action: "Create" } }),
    run: async (env, i) => {
      const slug = text(i.slug);
      if (!isValidSlug(slug, false)) throw new ToolError(`"${slug}" is not a valid slug (lowercase letters, digits, - and _; starts with a letter).`);
      if (env.store.component(slug)) throw new ToolError(`A component "${slug}" exists already: use update_component.`);
      fieldProblems(asFields(i.fields), "component");
      const draft = { ...newComponentDraft(), slug, label: text(i.label), instruction: text(i.instruction), fields: asFields(i.fields).map(draftOf) };
      const c = await call(env.api.schema.createComponent(createComponentPayload(draft)));
      await env.store.refreshSchema();
      return { output: { slug: c.slug, fields: c.fields.map((f) => f.key) }, summary: `Created ${c.label} component`, tab: schemaTab("component", c.slug, c.label) };
    },
  },
  {
    name: "update_component",
    tier: "schema",
    description: "Changes a component: label, instruction, its whole field list (`fields`), or fields to append (`addFields`). Changes that would break existing content are refused.",
    input_schema: obj({ slug: str("The component's slug."), label: str("New label."), instruction: str("New instruction."), fields: fields("The complete new field list."), addFields: fields("Fields to append.") }, ["slug"]),
    allowed: by("schema.components"),
    describe: (env, i) => `Updated ${componentRef(env, i.slug)}`,
    prepare: async (env, i) => {
      const c = env.store.component(text(i.slug));
      const next = [...(i.fields ? asFields(i.fields) : (c?.fields ?? [])), ...asFields(i.addFields)];
      return { approval: { title: `Change ${componentRef(env, i.slug)}`, rows: fieldRows(next), facts: i.label ? [["Label", text(i.label)]] : undefined, action: "Save" } };
    },
    run: async (env, i) => {
      const before = env.store.component(text(i.slug));
      if (!before) throw new ToolError(`No component "${text(i.slug)}".`);
      const draft = componentDraftOf(before);
      if (i.label !== undefined) draft.label = text(i.label);
      if (i.instruction !== undefined) draft.instruction = text(i.instruction);
      if (i.fields) draft.fields = asFields(i.fields).map((f) => draftOf({ ...before.fields.find((b) => b.key === f.key), ...f }));
      draft.fields.push(...asFields(i.addFields).map(draftOf));
      fieldProblems(draft.fields, "component");
      const body = updateComponentPayload(before, draft);
      if (!hasChanges(body)) return { output: { unchanged: true }, summary: `${before.label} already matches` };
      const c = await call(env.api.schema.updateComponent(before.slug, body));
      await env.store.refreshSchema();
      return { output: { slug: c.slug, fields: c.fields.map((f) => f.key) }, summary: `Updated ${c.label} component`, tab: schemaTab("component", c.slug, c.label) };
    },
  },
  {
    name: "create_post_type",
    tier: "schema",
    description: "Creates a content model: a collection (many entries, e.g. posts) or a singleton (one entry, e.g. settings), with its fields.",
    input_schema: obj(
      {
        slug: str("lowercase-slug, plural for collections (posts)."),
        singularName: str("One entry, e.g. Post."),
        pluralName: str("Many entries, e.g. Posts."),
        kind: { type: "string", enum: ["collection", "singleton"] },
        instruction: str("What the model is for and how to write its entries."),
        urlTemplate: str("Where an entry lives on the site, e.g. /blog/{slug}."),
        displayField: str("The field that names an entry (e.g. title)."),
        fields: fields("Its fields."),
      },
      ["slug", "singularName", "kind", "fields"],
    ),
    allowed: by("schema.postTypes"),
    describe: (_e, i) => `Created ${text(i.pluralName) || text(i.singularName) || "a"} model`,
    prepare: async (_env, i) => ({ approval: { title: `Create ${text(i.pluralName) || text(i.singularName)} model`, rows: fieldRows(asFields(i.fields)), facts: [["Kind", text(i.kind)], ...(i.urlTemplate ? ([["Address", text(i.urlTemplate)]] as [string, string][]) : [])], action: "Create" } }),
    run: async (env, i) => {
      const slug = text(i.slug);
      if (!isValidSlug(slug)) throw new ToolError(`"${slug}" is not a valid or free model slug.`);
      if (env.store.postType(slug)) throw new ToolError(`A model "${slug}" exists already: use update_post_type.`);
      fieldProblems(asFields(i.fields), "model");
      const kind = i.kind === "singleton" ? "singleton" : "collection";
      const draft = { ...newModelDraft(kind), slug, singularName: text(i.singularName), pluralName: text(i.pluralName) || text(i.singularName), instruction: text(i.instruction), urlTemplate: text(i.urlTemplate), displayField: text(i.displayField), fields: asFields(i.fields).map(draftOf) };
      const pt = await call(env.api.schema.createPostType(createPostTypePayload(draft)));
      await env.store.refreshSchema();
      return { output: { slug: pt.slug, kind: pt.kind, fields: pt.fields.map((f) => f.key) }, summary: `Created ${pt.pluralName} model`, tab: schemaTab("model", pt.slug, pt.pluralName) };
    },
  },
  {
    name: "update_post_type",
    tier: "schema",
    description: "Changes a content model: names, instruction, address, title field, its whole field list (`fields`) or fields to append (`addFields`). Changes that would break existing content are refused.",
    input_schema: obj(
      { slug: str("The model's slug."), singularName: str("New singular name."), pluralName: str("New plural name."), instruction: str("New instruction."), urlTemplate: str("New address pattern."), displayField: str("New title field."), fields: fields("The complete new field list."), addFields: fields("Fields to append.") },
      ["slug"],
    ),
    allowed: by("schema.postTypes"),
    describe: (env, i) => `Updated ${modelRef(env, i.slug)}`,
    prepare: async (env, i) => {
      const pt = env.store.postType(text(i.slug));
      const next = [...(i.fields ? asFields(i.fields) : (pt?.fields ?? [])), ...asFields(i.addFields)];
      return { approval: { title: `Change ${modelRef(env, i.slug)}`, rows: fieldRows(next), action: "Save" } };
    },
    run: async (env, i) => {
      const before = env.store.postType(text(i.slug));
      if (!before) throw new ToolError(`No model "${text(i.slug)}".`);
      const draft = modelDraftOf(before);
      for (const k of ["singularName", "pluralName", "instruction", "urlTemplate", "displayField"] as const) if (i[k] !== undefined) draft[k] = text(i[k]);
      if (i.fields) draft.fields = asFields(i.fields).map((f) => draftOf({ ...before.fields.find((b) => b.key === f.key), ...f }));
      draft.fields.push(...asFields(i.addFields).map(draftOf));
      fieldProblems(draft.fields, "model");
      const body = updatePostTypePayload(before, draft);
      if (!hasChanges(body)) return { output: { unchanged: true }, summary: `${before.pluralName} already matches` };
      const r = await call(env.api.schema.updatePostType(before.slug, body));
      await env.store.refreshSchema();
      return { output: { slug: r.postType.slug, fields: r.postType.fields.map((f) => f.key) }, summary: `Updated ${r.postType.pluralName} model`, tab: schemaTab("model", r.postType.slug, r.postType.pluralName) };
    },
  },

  // High-Impact -----------------------------------------------------------------------------------
  {
    name: "publish_entries",
    tier: "high",
    description:
      "Publishes drafts to the live site: the given entry ids, or every pending change when none are given. Optionally when they come down again (unpublishAt) and a note for their history (commitMessage). On a multilingual site, locale publishes those entries' versions in that language (without ids: every pending change in that language). The person approves first.",
    input_schema: obj({
      ids: { type: "array", items: { type: "string" }, description: "Entry ids; omit for everything pending." },
      unpublishAt: str("When the published entries come down again (ISO 8601), e.g. the end of an offer."),
      commitMessage: str("A short note for the entries' history: what this publish is."),
      locale: IN_LOCALE,
    }),
    allowed: by("entries.publish"),
    describe: (env, i) => {
      const n = Array.isArray(i.ids) ? i.ids.length : env.store.pending.length;
      return `Published ${n} ${n === 1 ? "change" : "changes"}`;
    },
    prepare: async (env, i) => {
      const s = env.store;
      const locale = localeArg(env, i.locale);
      // With a language, each id names that entry's version in it.
      const ids = Array.isArray(i.ids) ? new Set((i.ids as unknown[]).map((id) => (locale && s.get(text(id)) ? entryIn(env, id, locale).id : text(id)))) : null;
      const items = s.pending.filter((p) => (!ids || ids.has(p.entry.id)) && (ids || !locale || s.localeOf(p.entry) === locale));
      if (ids) for (const id of ids) if (!items.some((p) => p.entry.id === id)) throw new ToolError(`Entry "${id}" has nothing to publish.`);
      if (!items.length) throw new ToolError("Nothing is waiting to be published.");
      const unpublishAt = i.unpublishAt ? futureTime(i.unpublishAt, "unpublishAt") : undefined;
      const message = note(i.commitMessage);
      return {
        approval: {
          title: `Publish ${items.length} ${items.length === 1 ? "change" : "changes"}`,
          rows: items.map((p) => ({ label: s.label(p.entry), mono: s.pathOf(p.entry) ?? p.entry.slug, tone: p.kind, detail: inLanguage(env, p.entry, s.postType(p.entry.postType)?.singularName), changes: p.kind === "deleted" ? undefined : entryDiff(p.entry).slice(0, 6) })),
          facts: [["Site", s.site?.name ?? s.slug ?? ""], ...(unpublishAt ? ([["Comes down", whenText(unpublishAt)]] as [string, string][]) : []), ...(message ? ([["Note", message]] as [string, string][]) : [])],
          action: "Publish",
        },
        tab: { id: "publish", kind: "publish", title: "Ready to publish" },
        scope: { site: s.slug ?? "", entries: items.map((p) => snapOf(p.entry, p.kind)), unpublishAt, message },
      };
    },
    run: async (env, _i, scope) => {
      const s = env.store;
      const sc = scoped<Scope & { entries: Snap[]; unpublishAt?: string; message?: string }>(env, scope);
      // Exactly the changes the card listed, as they were: a draft added or edited since is left out.
      const now = new Map(s.pending.map((p) => [p.entry.id, p]));
      const moved = sc.entries.filter((x) => now.get(x.id)?.kind !== x.kind || !sameSnap(s.get(x.id), x));
      if (moved.length) throw new ToolError(`${moved.map((x) => s.label(s.get(x.id) ?? ({ id: x.id } as Entry)) || x.id).join(", ")} changed after the approval card was shown, so nothing was published. Ask again to show the current changes.`);
      const r = await call(s.publish(new Set(sc.entries.map((x) => x.id)), { ...(sc.unpublishAt ? { unpublishAt: sc.unpublishAt } : {}), ...(sc.message ? { commitMessage: sc.message } : {}) }));
      if (isWorkspaceAvailable() && r.failed.length === 0) {
        await workspaceApi.build("publish", { forceRebuild: true }).catch(() => undefined);
      }
      const first = r.published.find((e) => viewOf(env, e));
      return {
        output: { published: r.published.map((e) => ({ id: e.id, title: s.label(e), path: s.pathOf(e) })), deleted: r.deleted.map((e) => e.id), failed: r.failed.map((f) => ({ id: f.entry.id, title: s.label(f.entry), message: failureText(f) })) },
        summary: r.failed.length ? `Published ${r.published.length}, ${r.failed.length} failed` : `Published ${r.published.length + r.deleted.length} ${r.published.length + r.deleted.length === 1 ? "change" : "changes"}`,
        tab: first ? tabFor(env, first) : { id: "publish", kind: "publish", title: "Ready to publish" },
      };
    },
  },
  {
    name: "schedule_entry",
    tier: "high",
    description:
      "Schedules a draft to go live at a time (ISO 8601), and optionally to come down at another (unpublishAt), with a note for its history (commitMessage). Only drafts and scheduled entries: a live entry cannot be scheduled. The person approves first.",
    input_schema: obj(
      {
        id: str("The entry id."),
        at: str("When to publish (ISO 8601, in the future)."),
        unpublishAt: str("When to take it down again (ISO 8601, after `at`)."),
        commitMessage: str("A short note for the entry's history."),
        locale: IN_LOCALE,
      },
      ["id", "at"],
    ),
    allowed: by("entries.publish"),
    describe: (env, i) => `Scheduled ${env.store.label(env.store.get(text(i.id))) || "an entry"}`,
    prepare: async (env, i) => {
      const s = env.store;
      const e = entryIn(env, i.id, i.locale);
      // Core schedules drafts only (domain/entry_state.go): say so before a card is shown.
      if (e.status === "published") throw new ToolError(`${s.label(e)} is live, so it cannot be scheduled: Core schedules drafts only. To put its changes live now, use publish_entries; to have it go live again later, take it down with unpublish_entry first and then schedule it.`);
      if (e.status !== "draft" && e.status !== "scheduled") throw new ToolError(`${s.label(e)} cannot be scheduled (it is ${e.status}).`);
      const at = futureTime(i.at, "`at`");
      const unpublishAt = i.unpublishAt ? futureTime(i.unpublishAt, "unpublishAt", at) : undefined;
      const message = note(i.commitMessage);
      return {
        approval: {
          title: `Schedule ${s.label(e)}`,
          rows: [{ label: s.label(e), mono: s.pathOf(e) ?? e.slug, detail: inLanguage(env, e), changes: entryDiff(e).slice(0, 6) }],
          facts: [["Goes live", whenText(at)], ...(unpublishAt ? ([["Comes down", whenText(unpublishAt)]] as [string, string][]) : []), ...(e.status === "scheduled" && e.scheduledAt ? ([["Was going live", whenText(e.scheduledAt)]] as [string, string][]) : []), ...(message ? ([["Note", message]] as [string, string][]) : [])],
          action: "Schedule",
        },
        scope: { site: s.slug ?? "", entry: snapOf(e), at, unpublishAt, message },
      };
    },
    run: async (env, _i, scope) => {
      const sc = scoped<Scope & { entry: Snap; at: string; unpublishAt?: string; message?: string }>(env, scope);
      const e = entry(env, sc.entry.id);
      if (!sameSnap(e, sc.entry)) throw new ToolError(`${env.store.label(e)} changed after the approval card was shown, so it was not scheduled. Ask again.`);
      const r = await call(env.store.schedule([e.id], sc.at, sc.unpublishAt, sc.message));
      if (r.failed.length) throw new ToolError(failureText(r.failed[0]!));
      return { output: { id: e.id, scheduledAt: sc.at, unpublishAt: sc.unpublishAt ?? null }, summary: `Scheduled ${env.store.label(e)} for ${whenText(sc.at)}` };
    },
  },
  {
    name: "unpublish_entry",
    tier: "high",
    description:
      "Takes a published entry off the live site (its draft stays), now or at a later time (unpublishAt). clearUnpublishAt: true does the opposite for a live entry with a take-down time: it stays up. On a scheduled entry it cancels the schedule instead (it goes back to draft). The person approves first.",
    input_schema: obj(
      {
        id: str("The entry id."),
        unpublishAt: str("Live entries: take it down at this time (ISO 8601) instead of now."),
        clearUnpublishAt: { type: "boolean", description: "Live entries: true removes the take-down time set before, so it stays live." },
        locale: IN_LOCALE,
      },
      ["id"],
    ),
    allowed: by("entries.publish"),
    describe: (env, i) => {
      const e = env.store.get(text(i.id));
      const name = env.store.label(e) || "an entry";
      if (e?.status === "scheduled") return `Unscheduled ${name}`;
      if (i.clearUnpublishAt === true) return `Removed the take-down time of ${name}`;
      return i.unpublishAt ? `Scheduled ${name} to come down` : `Unpublished ${name}`;
    },
    prepare: async (env, i) => {
      const s = env.store;
      const e = entryIn(env, i.id, i.locale);
      const where = s.pathOf(e) ?? e.slug;
      if (i.unpublishAt !== undefined && i.clearUnpublishAt === true) throw new ToolError("Give unpublishAt or clearUnpublishAt, not both.");
      if (e.status === "scheduled") {
        if (i.unpublishAt || i.clearUnpublishAt === true) throw new ToolError(`${s.label(e)} is scheduled, not live: change when it comes down with update_entry_draft (unpublishAt or clearUnpublishAt).`);
        return {
          approval: { title: `Cancel the schedule of ${s.label(e)}`, rows: [{ label: s.label(e), mono: where, tone: "danger", detail: "Goes back to draft" }], facts: [["Was going live", e.scheduledAt ? whenText(e.scheduledAt) : "unknown"]], action: "Cancel schedule", danger: true },
          scope: { site: s.slug ?? "", id: e.id, status: "scheduled" },
        };
      }
      if (!e.published || e.status !== "published") throw new ToolError(`"${s.label(e)}" is not live.`);
      if (i.clearUnpublishAt === true) {
        if (!e.unpublishAt) throw new ToolError(`${s.label(e)} has no take-down time: it already stays live.`);
        return {
          approval: { title: `Keep ${s.label(e)} on the site`, rows: [{ label: s.label(e), mono: where, detail: "No take-down time" }], facts: [["Was coming down", whenText(e.unpublishAt)]], action: "Remove take-down time" },
          scope: { site: s.slug ?? "", id: e.id, status: "published", keep: e.unpublishAt },
        };
      }
      if (i.unpublishAt) {
        const at = futureTime(i.unpublishAt, "unpublishAt");
        return {
          approval: { title: `Take ${s.label(e)} off the site later`, rows: [{ label: s.label(e), mono: where, tone: "danger", detail: "Stays live until then" }], facts: [["Comes down", whenText(at)], ...(e.unpublishAt ? ([["Was coming down", whenText(e.unpublishAt)]] as [string, string][]) : [])], action: "Set take-down time", danger: true },
          scope: { site: s.slug ?? "", id: e.id, status: "published", at },
        };
      }
      return { approval: { title: `Take ${s.label(e)} off the site`, rows: [{ label: s.label(e), mono: where, tone: "danger" }], action: "Unpublish", danger: true }, scope: { site: s.slug ?? "", id: e.id, status: "published" } };
    },
    run: async (env, _i, scope) => {
      const sc = scoped<Scope & { id: string; status: string; at?: string; keep?: string }>(env, scope);
      const s = env.store;
      const e = entry(env, sc.id);
      if (e.status !== sc.status) throw new ToolError(`${s.label(e)} changed after the approval card was shown (it is ${e.status} now), so it was left alone. Ask again.`);
      if (sc.keep) {
        if (e.unpublishAt !== sc.keep) throw new ToolError(`${s.label(e)}'s take-down time changed after the approval card was shown, so it was left alone. Ask again.`);
        await call(s.saveWith(e.id, { clearUnpublishAt: true }));
        return { output: { id: e.id, unpublishAt: null, previously: sc.keep }, summary: `Removed the take-down time of ${s.label(e)}` };
      }
      if (sc.at) {
        const before = e.unpublishAt;
        await call(s.saveWith(e.id, { unpublishAt: sc.at }));
        return { output: { id: e.id, unpublishAt: s.get(e.id)?.unpublishAt ?? sc.at, previously: before ?? null }, summary: `Scheduled ${s.label(e)} to come down ${whenText(sc.at)}` };
      }
      await call(s.unpublish(e.id));
      return sc.status === "scheduled" ? { output: { id: e.id, status: s.get(e.id)?.status ?? "draft" }, summary: `Unscheduled ${s.label(e)}` } : { output: { id: e.id, unpublished: true }, summary: `Unpublished ${s.label(e)}` };
    },
  },
  {
    name: "trash_entry",
    tier: "high",
    description: "Moves an entry to the trash now, taking it off the live site if it is published. The person approves first.",
    input_schema: obj({ id: str("The entry id.") }, ["id"]),
    allowed: by("entries.delete"),
    describe: (env, i) => `Trashed ${env.store.label(env.store.get(text(i.id))) || "an entry"}`,
    prepare: async (env, i) => {
      const e = entry(env, i.id);
      if (e.singleton) throw new ToolError("A singleton cannot be trashed.");
      return { approval: { title: `Move ${env.store.label(e)} to the trash`, rows: [{ label: env.store.label(e), mono: env.store.pathOf(e) ?? e.slug, tone: "danger", detail: e.published ? "Live now" : "Draft" }], action: "Move to trash", danger: true }, scope: { site: env.store.slug ?? "", id: e.id } };
    },
    run: async (env, _i, scope) => {
      const e = entry(env, scoped<Scope & { id: string }>(env, scope).id);
      const label = env.store.label(e);
      await call(env.store.trash(e.id));
      return { output: { id: e.id, trashed: true }, summary: `Trashed ${label}` };
    },
  },
  {
    name: "delete_post_type",
    tier: "high",
    description: "Deletes a content model and every entry of it. The person approves first.",
    input_schema: obj({ slug: str("The model's slug.") }, ["slug"]),
    allowed: by("schema.deletePostType"),
    describe: (env, i) => `Deleted ${modelRef(env, i.slug)}`,
    prepare: async (env, i) => {
      const pt = env.store.postType(text(i.slug));
      if (!pt) throw new ToolError(`No model "${text(i.slug)}".`);
      const n = (env.store.order.get(pt.slug) ?? []).length;
      return { approval: { title: `Delete ${pt.pluralName} model`, rows: [{ label: pt.pluralName, mono: pt.slug, tone: "danger", detail: `${n} ${n === 1 ? "entry" : "entries"} deleted with it` }], action: "Delete model", danger: true }, scope: { site: env.store.slug ?? "", slug: pt.slug, entries: n } };
    },
    run: async (env, _i, scope) => {
      const sc = scoped<Scope & { slug: string; entries: number }>(env, scope);
      const slug = sc.slug;
      const name = modelRef(env, slug);
      const n = (env.store.order.get(slug) ?? []).length;
      if (!env.store.postType(slug) || n !== sc.entries) throw new ToolError(`The model changed after the approval card was shown (${n} entries now, ${sc.entries} shown), so nothing was deleted. Ask again.`);
      await call(env.api.schema.deletePostType(slug, true));
      await env.store.refreshSchema();
      return { output: { deleted: slug }, summary: `Deleted ${name}` };
    },
  },
  {
    name: "delete_component",
    tier: "high",
    description: "Deletes a component. The person approves first.",
    input_schema: obj({ slug: str("The component's slug.") }, ["slug"]),
    allowed: by("schema.components"),
    describe: (env, i) => `Deleted ${componentRef(env, i.slug)}`,
    prepare: async (env, i) => {
      const c = env.store.component(text(i.slug));
      if (!c) throw new ToolError(`No component "${text(i.slug)}".`);
      const users = env.store.schema.postTypes.filter((p) => JSON.stringify(p.fields).includes(`"${c.slug}"`)).map((p) => p.slug);
      return { approval: { title: `Delete ${c.label} component`, rows: [{ label: c.label, mono: c.slug, tone: "danger", detail: users.length ? `Used by ${users.map((u) => env.store.postType(u)?.pluralName ?? u).join(", ")}` : "Not used by a model" }], action: "Delete component", danger: true }, scope: { site: env.store.slug ?? "", slug: c.slug } };
    },
    run: async (env, _i, scope) => {
      const slug = scoped<Scope & { slug: string }>(env, scope).slug;
      const name = componentRef(env, slug);
      await call(env.api.schema.deleteComponent(slug));
      await env.store.refreshSchema();
      return { output: { deleted: slug }, summary: `Deleted ${name}` };
    },
  },
  {
    name: "delete_redirect",
    tier: "high",
    description: "Deletes a redirect by id. The person approves first.",
    input_schema: obj({ id: str("The redirect id (list_redirects).") }, ["id"]),
    allowed: by("redirects.change"),
    describe: () => "Deleted a redirect",
    prepare: async (env, i) => {
      const r = (await call(env.api.site.redirects())).find((x) => x.id === text(i.id));
      if (!r) throw new ToolError(`No redirect "${text(i.id)}".`);
      return { approval: { title: "Delete a redirect", rows: [{ label: `${r.fromPath} → ${r.toPath}`, mono: String(r.statusCode), tone: "danger" }], action: "Delete", danger: true }, scope: { site: env.store.slug ?? "", id: r.id, fromPath: r.fromPath } };
    },
    run: async (env, _i, scope) => {
      const sc = scoped<Scope & { id: string; fromPath: string }>(env, scope);
      await call(env.api.site.removeRedirect(sc.id));
      return { output: { deleted: sc.id }, summary: `Deleted the redirect from ${sc.fromPath}` };
    },
  },
  {
    name: "create_webhook",
    tier: "high",
    description: "Creates a webhook: Core will POST these events to the URL. The person approves first; its signing secret is shown to them, never to you.",
    input_schema: obj({ name: str("A name."), url: str("The https URL to call."), events: { type: "array", items: { type: "string", enum: [...WEBHOOK_EVENTS] }, minItems: 1 } }, ["name", "url", "events"]),
    allowed: by("webhooks.change"),
    describe: (_e, i) => `Created webhook ${text(i.name)}`,
    prepare: async (env, i) => {
      const hook = { name: text(i.name), url: text(i.url), events: [...(i.events as string[])] };
      return { approval: { title: `Create webhook ${hook.name}`, rows: [{ label: hook.name, mono: hook.url }], facts: [["Events", hook.events.join(", ")]], action: "Create webhook" }, scope: { site: env.store.slug ?? "", hook } };
    },
    run: async (env, _i, scope) => {
      const { hook } = scoped<Scope & { hook: { name: string; url: string; events: string[] } }>(env, scope);
      const r = await call(env.api.webhooks.create({ ...hook, enabled: true }));
      return { output: { id: r.webhook?.id, name: hook.name, created: true }, summary: `Created webhook ${hook.name}`, secret: r.signingSecret ? { label: `Signing secret of ${hook.name}`, value: r.signingSecret } : undefined };
    },
  },
  {
    name: "delete_webhook",
    tier: "high",
    description: "Deletes a webhook by id. The person approves first.",
    input_schema: obj({ id: str("The webhook id (list_webhooks).") }, ["id"]),
    allowed: by("webhooks.change"),
    describe: () => "Deleted a webhook",
    prepare: async (env, i) => {
      const h = await call(env.api.webhooks.get(text(i.id)));
      return { approval: { title: `Delete webhook ${h.name}`, rows: [{ label: h.name, mono: h.url, tone: "danger" }], action: "Delete webhook", danger: true }, scope: { site: env.store.slug ?? "", id: h.id, name: h.name } };
    },
    run: async (env, _i, scope) => {
      const sc = scoped<Scope & { id: string; name: string }>(env, scope);
      await call(env.api.webhooks.remove(sc.id));
      return { output: { deleted: sc.id }, summary: `Deleted webhook ${sc.name}` };
    },
  },
  {
    name: "test_webhook",
    tier: "high",
    description: "Sends a test delivery to a webhook now. The person approves first.",
    input_schema: obj({ id: str("The webhook id.") }, ["id"]),
    allowed: by("webhooks.change"),
    describe: () => "Tested a webhook",
    prepare: async (env, i) => {
      const h = await call(env.api.webhooks.get(text(i.id)));
      return { approval: { title: `Send a test to ${h.name}`, rows: [{ label: h.name, mono: h.url }], action: "Send test" }, scope: { site: env.store.slug ?? "", id: h.id } };
    },
    run: async (env, _i, scope) => {
      const d = await call(env.api.webhooks.test(scoped<Scope & { id: string }>(env, scope).id));
      return { output: { status: d.status, httpStatus: d.httpStatus ?? null, error: d.lastError ?? null }, summary: `Test delivery: ${d.status}${d.httpStatus ? ` (${d.httpStatus})` : ""}` };
    },
  },
  {
    name: "pause_agent_writes",
    tier: "high",
    description: "Pauses every agent write to this site (API keys and MCP may then only read). The person approves first.",
    input_schema: obj({}),
    allowed: by("site.pauseAgents"),
    describe: () => "Paused agent writes",
    prepare: async (env) => ({ approval: { title: "Pause agent writes", rows: [{ label: env.store.site?.name ?? "This site", mono: env.store.slug ?? "", tone: "danger", detail: "API keys and MCP may only read" }], action: "Pause", danger: true }, scope: { site: env.store.slug ?? "" } }),
    run: async (env, _i, scope) => {
      scoped(env, scope);
      env.store.site = await call(env.api.site.pauseAgentWrites());
      env.store.emit();
      return { output: { paused: true }, summary: "Paused agent writes" };
    },
  },
  {
    name: "resume_agent_writes",
    tier: "high",
    description: "Lets agents write to this site again. The person approves first (Core asks them for a fresh second step).",
    input_schema: obj({}),
    allowed: by("site.resumeAgents"),
    describe: () => "Resumed agent writes",
    prepare: async (env) => ({ approval: { title: "Resume agent writes", rows: [{ label: env.store.site?.name ?? "This site", mono: env.store.slug ?? "", detail: "API keys and MCP may write again" }], action: "Resume" }, scope: { site: env.store.slug ?? "" } }),
    run: async (env, _i, scope) => {
      scoped(env, scope);
      env.store.site = await call(env.api.site.resumeAgentWrites());
      env.store.emit();
      return { output: { paused: false }, summary: "Resumed agent writes" };
    },
  },
  {
    name: "import_site_ndjson",
    tier: "high",
    description: "Imports an OvertCMS NDJSON export into this site (schema, entries, media records, redirects). It is checked first (dry run), then the person approves the result.",
    input_schema: obj({ ndjson: str("The NDJSON text, one JSON record per line.") }, ["ndjson"]),
    allowed: by("site.import"),
    describe: () => "Imported a site export",
    prepare: async (env, i) => {
      const body = text(i.ndjson);
      const lines = body.split("\n").filter((l) => l.trim()).length;
      const r = await call(env.api.portable.import(new Blob([body], { type: "application/x-ndjson" }), { dryRun: true }));
      const tab: ArtifactTab = { id: "import", kind: "import", title: "Import preview", summary: r.summary, valid: r.valid, lines };
      if (!r.valid) throw new ToolError(`The dry run found problems: ${(r.summary.errors ?? []).slice(0, 5).join("; ") || "invalid file"}.`);
      const sum = r.summary;
      return {
        approval: {
          title: "Import into this site",
          rows: (
            [
              ["Models", sum.postTypes],
              ["Components", sum.components],
              ["Entries", sum.entries],
              ["Media records", sum.media],
              ["Redirects", sum.redirects],
            ] as [string, number][]
          ).map(([label, n]) => ({ label, mono: String(n) })),
          facts: [
            ["Lines", String(lines)],
            ["Warnings", String(sum.warnings?.length ?? 0)],
          ],
          action: "Import",
          danger: true,
        },
        tab,
        // The very text that was dry-run is what gets imported.
        scope: { site: env.store.slug ?? "", body },
      };
    },
    run: async (env, _i, scope) => {
      const { body } = scoped<Scope & { body: string }>(env, scope);
      const r = await call(env.api.portable.import(new Blob([body], { type: "application/x-ndjson" })));
      await env.store.load();
      return { output: r.summary, summary: `Imported ${r.summary.entries} entries` };
    },
  },
  cancelSchedule,
  archiveEntry,
  purgeEntry,
  batchEntries,
  deleteMedia,
  replayWebhookDelivery,
  updateWebhook,
  ...WORKSPACE_TOOLS,
];

// Lookup, filtering and running ---------------------------------------------------------------------

export const ALL_TOOLS: readonly ToolDef[] = TOOLS;
const BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));
export const toolNamed = (name: string) => BY_NAME.get(name);

/** A tool's input without its `locale` arguments (top level and list items). */
function withoutLocale(schema: JsonSchema): JsonSchema {
  if (!schema.properties && !schema.items) return schema;
  const out: JsonSchema = { ...schema };
  if (schema.properties) {
    const { locale: _drop, ...rest } = schema.properties;
    out.properties = Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, withoutLocale(v)]));
  }
  if (schema.items) out.items = withoutLocale(schema.items);
  return out;
}

/**
 * The tools this account may use on this site: no other tool is ever offered to the model. The
 * language tools only on a multilingual site; elsewhere no tool shows a `locale` argument, so a
 * single-language site's tools read exactly as before languages.
 */
export function toolsFor(user: User | null | undefined, site: Store = appStore): ToolDef[] {
  const fit = TOOLS.filter((t) => t.allowed(user) && !t.unfit?.(site));
  return site.multilingual ? fit : fit.map((t) => (t.input_schema.properties?.locale || t.input_schema.properties?.items?.items?.properties?.locale ? { ...t, input_schema: withoutLocale(t.input_schema) } : t));
}

/** The tools as the providers send them. */
export const specsOf = (defs: ToolDef[]): ToolSpec[] => defs.map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema }));

/** Whether a tool stops at an Approval Card. High-Impact always; Schema unless set to run at once. */
export function needsApproval(def: ToolDef, schemaTier: "confirm" | "auto"): boolean {
  return def.tier === "high" || (def.tier === "schema" && schemaTier === "confirm");
}

export type Outcome = { ok: true; outcome: ToolOutcome } | { ok: false; error: string; cancelled?: boolean };

export interface RunOptions {
  schemaTier: "confirm" | "auto";
  /** Asks the person. Resolves true only on their click on Approve. */
  approve: (approval: Approval, tab?: ArtifactTab) => Promise<boolean>;
  user: User | null | undefined;
}

/**
 * Runs one tool call: checks its arguments and the account's rights, stops at the Approval Card
 * when the tier says so, then runs it. Never throws: failures come back for the model to read.
 */
export async function runTool(name: string, input: Record<string, unknown>, env: ToolEnv, opts: RunOptions): Promise<Outcome> {
  const def = toolNamed(name);
  if (!def) return { ok: false, error: `There is no tool "${name}".` };
  if (!def.allowed(opts.user)) return { ok: false, error: `This account may not use ${name}.` };
  const unfit = def.unfit?.(env.store);
  if (unfit) return { ok: false, error: unfit };
  const invalid = validateInput(def.input_schema, input);
  if (invalid) return { ok: false, error: `Invalid arguments: ${invalid}` };
  try {
    let scope: Scope | undefined;
    if (needsApproval(def, opts.schemaTier)) {
      const prepared: Prepared = def.prepare ? await def.prepare(env, input) : { approval: { title: def.describe(env, input), rows: [], action: "Approve" } };
      // A High-Impact tool acts only on what its card resolved; one without a scope never runs.
      if (def.tier === "high" && !prepared.scope) return { ok: false, error: `${name} could not say exactly what it would do, so it was not run.` };
      const yes = await opts.approve(prepared.approval, prepared.tab);
      if (!yes) return { ok: false, error: "The person declined this action, so nothing was changed. Do not retry unless they ask.", cancelled: true };
      scope = prepared.scope;
    }
    const outcome = await def.run(env, input, scope);
    // Core checks a draft when it is saved: save this one now, so a value Core refuses (too long,
    // missing, the wrong kind) comes back to the model instead of a "done".
    if (def.tier === "draft" && env.store.ready) {
      const touched = env.store.unsaved.map((e) => e.id);
      if (touched.length) {
        await env.store.flush().catch(() => false);
        const refused = touched.flatMap((id) => {
          const e = env.store.errors.get(id);
          if (!e) return [];
          const why = e.issues?.length ? e.issues.map((x) => `${x.label ?? x.field ?? "a field"}: ${x.message}`).join("; ") : e.message;
          return [`${env.store.label(env.store.get(id)) || "an entry"} (${why})`];
        });
        if (refused.length) return { ok: false, error: `Core did not accept the change to ${refused.join(", ")}. It stays an unsaved draft here: change the value so it fits, and try again.` };
        const stillUnsaved = touched.filter((id) => env.store.unsaved.some((u) => u.id === id));
        if (env.store.offline || stillUnsaved.length) return { ok: false, error: "OvertCMS Core could not be reached to confirm this draft change. Check the connection and try again." };
      }
    }
    return { ok: true, outcome };
  } catch (err) {
    if (err instanceof ToolError) return { ok: false, error: err.message };
    if (err instanceof ApiError) {
      try {
        coreError(err);
      } catch (e) {
        return { ok: false, error: (e as Error).message, cancelled: err.cancelled };
      }
    }
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** The tool environment for the site open in the store. */
export function envFor(store: Store, api: SiteApi, compensate: ToolEnv["compensate"]): ToolEnv {
  return { store, api, listSites: () => sitesApi.list().then((r) => r.sites ?? []), compensate };
}
