/**
 * What every assistant tool is built from: the tool's shape (ToolDef, its environment and outcome,
 * the approval scope), input schema builders, Core error handling, rights checks, and the small
 * helpers receipts and outputs share. tools.ts holds the table and the original tools; the modules
 * next to this one hold the tools for Core features added later (history.ts, lifecycle.ts,
 * content.ts, media.ts, webhooks.ts, forms.ts). Nothing here imports a tool, so any module can import it.
 */
import { ApiError, type siteApi } from "../../lib/api";
import { clone, isObject, looseEqual } from "../../lib/patch";
import { allows, can, type Action } from "../../lib/permissions";
import type { Entry, Store } from "../../lib/store";
import type { AdminEntry, Data, PostType, SiteInfo, User } from "../../lib/types";
import type { Approval, ArtifactTab, EnvRequest, JsonSchema, PermissionMode, PreviewView, ToolTier, UserQuestionAnswers, UserQuestionRequest } from "../types";

// What a tool works with ------------------------------------------------------------------------

export type SiteApi = ReturnType<typeof siteApi>;

export interface ToolEnv {
  /** The site's working copy (entries, schema, undo). */
  store: Store;
  /** The site's Admin API. */
  api: SiteApi;
  /** Every site this account can see. */
  listSites: () => Promise<SiteInfo[]>;
  /** Records how to take back a draft write that is not in the store's history. */
  compensate: (label: string, undo: () => Promise<void>) => void;
  /** Pauses for an inline chat card asking the user to enter a build-time env var (value never goes to AI). */
  requestEnv?: (req: EnvRequest) => Promise<{ saved: boolean; skipped?: boolean; key: string }>;
  /** Pauses for a structured question card above the composer and returns the user's answers (or null if skipped). */
  askUser?: (req: UserQuestionRequest) => Promise<UserQuestionAnswers | null>;
  /** Current execution permission mode ("ask" or "full"). */
  permissionMode?: PermissionMode;
  /** Files and folders outside the site the person already let this chat read. */
  approvedPaths?: () => string[];
  /** Prompts the user to approve an on-demand action (such as reading a local file outside the workspace). */
  approveAction?: (approval: Approval) => Promise<boolean>;
  /** The chat this runs in: the site's undo history notes whose work a change is. */
  chatId?: string;
  /** Records a workspace commit pair so API-key turns can build a per-turn diff summary. */
  noteWorkspaceCommit?: (prevCommit?: string, commit?: string) => void;
}

export interface ToolOutcome {
  /** What the model gets back (as data). */
  output: unknown;
  /** The receipt: "Updated Home · Hero". */
  summary: string;
  /** The artifact tab to open or focus. */
  tab?: ArtifactTab;
  /** A secret Core shows once: shown to the person, never sent to the model or stored. */
  secret?: { label: string; value: string };
  /** Pictures for the model (the Canvas's screenshot). */
  images?: { mediaType: string; data: string }[];
  /** Set by load_skill so Studio's own compiled playbooks are wrapped as <skill source="studio">. */
  skillSource?: "studio" | "template" | "custom" | "mixed";
}

export interface Prepared {
  approval: Approval;
  /** A tab to show before approving (the import's dry run). */
  tab?: ArtifactTab;
  /**
   * What the card shows, resolved (entry ids and their content, the exact file, the site): after
   * the click, `run` acts on this and nothing else. Every High-Impact tool returns one.
   */
  scope?: Scope;
}

/** The resolved target of an approval. `site` is the site the card was shown for. */
export interface Scope {
  site: string;
  [key: string]: unknown;
}

export interface ToolDef {
  name: string;
  tier: ToolTier;
  description: string;
  input_schema: JsonSchema;
  /** May this account use it at all (Core's own rules, lib/permissions.ts)? */
  allowed: (user: User | null | undefined) => boolean;
  /** "Updating Home · Hero" (the running row adds "…"). */
  describe: (env: ToolEnv, input: Data) => string;
  /** What the Approval Card shows (high-impact and confirmed schema tools). */
  prepare?: (env: ToolEnv, input: Data) => Promise<Prepared>;
  /** Runs it. After an approval, `scope` is what the card showed (see Prepared.scope). */
  run: (env: ToolEnv, input: Data, scope?: Scope) => Promise<ToolOutcome>;
  /**
   * For tools that fit only some sites (the language tools: more than one language): why not, for
   * this one, or null. A tool with a reason is not offered, and refuses when called anyway.
   */
  unfit?: (store: Store) => string | null;
}

/** A tool's failure the model should read and correct. */
export class ToolError extends Error {}

// Input schemas ---------------------------------------------------------------------------------

export const obj = (properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema => ({ type: "object", properties, required, additionalProperties: false });
export const str = (description: string): JsonSchema => ({ type: "string", description });
export const int = (description: string, minimum?: number): JsonSchema => ({ type: "integer", description, ...(minimum !== undefined ? { minimum } : {}) });
export const data = (description: string): JsonSchema => ({ type: "object", description });

/**
 * The `locale` argument. Offered only on multilingual sites (`toolsFor` drops it elsewhere, so a
 * single-language site's tools read exactly as before).
 */
export const LOCALE_ARG = (description = "The language (one of the site's locales, e.g. fr). Default: the site's default language."): JsonSchema => ({ type: "string", description });
/** `locale` on tools that take an entry id: that entry's version in another language. */
export const IN_LOCALE = LOCALE_ARG("Act on this entry's version in that language (one of the site's locales, e.g. fr): its translation.");

// Helpers ---------------------------------------------------------------------------------------

export const MAX_TEXT = 2000;
/** A value for the model, with very long strings and lists shortened. */
export function compact(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return value.length > MAX_TEXT ? `${value.slice(0, MAX_TEXT)}… (${value.length} characters)` : value;
  if (Array.isArray(value)) return depth > 6 ? `[${value.length} items]` : value.slice(0, 60).map((v) => compact(v, depth + 1));
  if (isObject(value)) return depth > 6 ? "{…}" : Object.fromEntries(Object.entries(value).map(([k, v]) => [k, compact(v, depth + 1)]));
  return value;
}

export const text = (v: unknown) => (typeof v === "string" ? v : "");
export const quote = (s: string, max = 40) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

export function entry(env: ToolEnv, id: unknown): Entry {
  const e = env.store.get(text(id));
  if (!e || e.removed) throw new ToolError(`No entry with id "${text(id)}". Use list_entries to find it.`);
  return e;
}

// Languages -----------------------------------------------------------------------------------------

const names = (() => {
  try {
    return new Intl.DisplayNames(["en"], { type: "language" });
  } catch {
    return null;
  }
})();

/** "fr" → "French", "pt-BR" → "Brazilian Portuguese"; the code itself when the browser does not know it. */
export function languageName(code: string): string {
  try {
    return names?.of(code) ?? code;
  } catch {
    return code;
  }
}

/** The site's languages as the model reads them: "en (English, default), fr (French)". */
export function localesText(store: Store): string {
  return store.locales.map((l) => `${l} (${languageName(l)}${l === store.defaultLocale ? ", default" : ""})`).join(", ");
}

/** A `locale` argument checked against the site's languages (any letter case); undefined when not given. */
export function localeArg(env: ToolEnv, value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const s = env.store;
  const want = text(value).trim();
  if (!s.multilingual) {
    if (want.toLowerCase() === s.defaultLocale.toLowerCase()) return undefined;
    throw new ToolError(`This site has one language (${s.defaultLocale || "its default"}): leave out locale.`);
  }
  const found = s.locales.find((l) => l.toLowerCase() === want.toLowerCase());
  if (!found) throw new ToolError(`"${want}" is not one of the site's languages: ${localesText(s)}.`);
  return found;
}

/** An entry, or with `locale` its version in that language (a clear refusal when there is none yet). */
export function entryIn(env: ToolEnv, id: unknown, locale: unknown): Entry {
  const e = entry(env, id);
  const l = localeArg(env, locale);
  const s = env.store;
  if (!l || s.localeOf(e) === l) return e;
  const t = s.translation(e, l);
  if (t) return t;
  const how = s.localizable(e.postType) ? "Make one with translate_entry." : `${s.postType(e.postType)?.pluralName ?? "These entries"} are not translated on this site.`;
  throw new ToolError(`${s.label(e)} has no ${languageName(l)} version yet. ${how}`);
}

/** "Pourquoi j'ai quitté" → "pourquoi-j-ai-quitte": an address slug, accents folded. */
export function slugify(value: string, max = 80): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/, "");
}

// Approval scopes ---------------------------------------------------------------------------------

/** An entry's content as a card shows it: what must still be there when the person clicks. */
export interface Snap {
  id: string;
  kind?: string;
  data: Data;
  slug: string;
  removed: boolean;
}
export const snapOf = (e: Entry, kind?: string): Snap => ({ id: e.id, kind, data: clone(e.data), slug: e.slug, removed: e.removed });
export const sameSnap = (e: Entry | undefined, s: Snap) => Boolean(e) && e!.slug === s.slug && e!.removed === s.removed && looseEqual(e!.data, s.data);

/** The scope an approval resolved, for this site; refused when the site is not the one shown. */
export function scoped<T extends Scope>(env: ToolEnv, scope: Scope | undefined): T {
  if (!scope) throw new ToolError("This action needs the person's approval of what it will do.");
  if (scope.site !== (env.store.slug ?? "")) throw new ToolError("The site changed after the approval card was shown, so nothing was done.");
  return scope as T;
}

export function editable(env: ToolEnv, e: Entry): Entry {
  if (!env.store.canEdit(e)) throw new ToolError(`This account may not edit "${env.store.label(e)}".`);
  return e;
}

/** Field keys a model takes, for a clear error on unknown keys. */
export function checkKeys(env: ToolEnv, postType: string, patch: Data) {
  const pt = env.store.postType(postType);
  if (!pt) throw new ToolError(`No post type "${postType}".`);
  const known = new Set(pt.fields.map((f) => f.key));
  const unknown = Object.keys(patch).filter((k) => !known.has(k));
  if (unknown.length) throw new ToolError(`${postType} has no field ${unknown.map((k) => `"${k}"`).join(", ")}. Its fields: ${[...known].join(", ")}.`);
}

/** Field keys as their labels ("Title, Address"), for receipts. */
export function fieldNames(env: ToolEnv, postType: string, keys: string[]): string {
  const fields = env.store.postType(postType)?.fields ?? [];
  return keys
    .slice(0, 3)
    .map((k) => fields.find((f) => f.key === k)?.label ?? k.replace(/[_-]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase())
    .join(", ");
}

/** "Case studies model" / "Hero component" by display name; "a model" when there is none. */
export function modelRef(env: ToolEnv, slug: unknown): string {
  const pt = env.store.postType(text(slug));
  return pt ? `${pt.pluralName} model` : "a model";
}
export function componentRef(env: ToolEnv, slug: unknown): string {
  const c = env.store.component(text(slug));
  return c ? `${c.label} component` : "a component";
}

/** An entry as the model sees it in lists. */
export function brief(env: ToolEnv, e: Entry) {
  const s = env.store;
  return {
    id: e.id,
    postType: e.postType,
    // The language, on multilingual sites only (a single-language site reads as before).
    ...(s.multilingual ? { locale: s.localeOf(e) } : {}),
    slug: e.slug,
    title: s.label(e),
    status: e.status,
    path: s.pathOf(e),
    draftChanges: s.pending.some((p) => p.entry.id === e.id),
    updatedAt: e.updatedAt,
  };
}

/** The view that shows an entry: its page, its own route, or the home page for site-wide data. */
export function viewOf(env: Pick<ToolEnv, "store">, e: Entry): PreviewView | null {
  const s = env.store;
  if (s.model.pages && e.postType === s.model.pages.postType) return { kind: "page", id: e.id };
  if (s.pathOf(e)) return { kind: "entry", postType: e.postType, id: e.id };
  if (e.singleton) {
    // Site-wide data shows on the home page of its language (`/fr` for French settings).
    const locale = s.localeOf(e);
    const home = s.homeId(s.multilingual ? locale : undefined);
    return home ? { kind: "page", id: home } : { kind: "route", path: s.localePath(locale, "/") };
  }
  return null;
}

export function previewTab(env: Pick<ToolEnv, "store">, view: PreviewView, focus?: { index?: number }): ArtifactTab {
  const s = env.store;
  const e = view.kind === "route" ? undefined : s.get(view.id);
  const where = view.kind === "route" ? view.path : e ? (s.pathOf(e) ?? s.label(e)) : "Page";
  const key = view.kind === "route" ? `route:${view.path}` : `${view.kind}:${view.id}`;
  const home = Boolean(e && view.kind === "page" && s.pathOf(e) === s.localePath(s.localeOf(e), "/"));
  return { id: `preview:${key}`, kind: "preview", title: `Preview: ${home ? (s.inDefaultLocale(e!) ? "Home" : `Home · ${languageName(s.localeOf(e!))}`) : where}`, view, focus };
}

export const diffTab = (ids: string[]): ArtifactTab => ({ id: "diff", kind: "diff", title: "Changes", entryIds: ids });

/** The tab for a changed entry: its preview when it has one, else the changes. */
export function tabFor(env: Pick<ToolEnv, "store">, e: Entry, focus?: { index?: number }): ArtifactTab {
  const v = viewOf(env, e);
  return v ? previewTab(env, v, focus) : diffTab([e.id]);
}

// Core and rights ---------------------------------------------------------------------------------

/** Core's answer to a refused write, for the model to read. */
export function coreError(err: unknown): never {
  if (err instanceof ApiError) {
    if (err.cancelled) throw new ToolError("The person cancelled the second sign-in step, so nothing was changed.");
    const issues = (err.issues ?? []).slice(0, 5).map((i) => `${i.field ? `${i.field}: ` : ""}${i.message}`);
    throw new ToolError(`${err.message}${issues.length ? ` (${issues.join("; ")})` : ""}`);
  }
  throw err;
}

/** A failed publish or schedule as the model reads it: Core's message, and the fields it named. */
export function failureText(f: { message: string; issues?: { field?: string; label?: string; message: string }[] }): string {
  const issues = (f.issues ?? []).slice(0, 5).map((x) => `${x.label ?? x.field ?? "a field"}: ${x.message}`);
  return issues.length ? `${f.message} (${issues.join("; ")})` : f.message;
}

export const call = async <T,>(p: Promise<T>): Promise<T> => {
  try {
    return await p;
  } catch (err) {
    return coreError(err);
  }
};

export const by = (action: Action) => (u: User | null | undefined) => allows(u, action);
export const canEditSome = (u: User | null | undefined) => can(u, "entry:edit_all") || can(u, "entry:edit_own");

export function whenText(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** The account's role is one of these (Studio's own rule where Core's is wider: purging, forcing). */
export const roleIn =
  (...roles: string[]) =>
  (u: User | null | undefined) =>
    roles.includes(String(u?.role ?? ""));

/** Core's lead time for publish and take-down times. */
export const LEAD_MS = 30_000;

/** A time at least 30 seconds ahead (and after `after`, when given), as ISO 8601; else a ToolError naming `what`. */
export function futureTime(value: unknown, what: string, after?: string): string {
  const d = new Date(text(value));
  if (!text(value) || Number.isNaN(d.getTime())) throw new ToolError(`${what} must be a time in ISO 8601, e.g. 2030-01-15T09:00:00Z.`);
  if (d.getTime() < Date.now() + LEAD_MS) throw new ToolError(`${what} must be in the future (at least 30 seconds ahead).`);
  if (after && d.getTime() <= new Date(after).getTime()) throw new ToolError(`${what} must come after ${whenText(after)}.`);
  return d.toISOString();
}

/** A change note for an entry's history (Core's commitMessage), trimmed; undefined when empty. */
export function note(value: unknown): string | undefined {
  const t = text(value).trim();
  return t ? t.slice(0, 500) : undefined;
}

/** The collection models this account may read (singletons left out). */
export function collections(env: ToolEnv, postType?: unknown): PostType[] {
  const s = env.store;
  if (postType !== undefined) {
    const pt = s.postType(text(postType));
    if (!pt) throw new ToolError(`No model "${text(postType)}". Models: ${s.schema.postTypes.map((p) => p.slug).join(", ")}.`);
    if (s.unreadable.has(pt.slug)) throw new ToolError(`This account may not read ${pt.pluralName}.`);
    return [pt];
  }
  return s.schema.postTypes.filter((p) => p.kind !== "singleton" && !s.unreadable.has(p.slug));
}

/** An entry Core returned that the store may not hold (trashed, archived), named as lists name it. */
export function adminLabel(env: ToolEnv, a: AdminEntry): string {
  const key = env.store.model.collection(a.postTypeSlug).title ?? env.store.postType(a.postTypeSlug)?.displayField;
  const d = a.draftData ?? a.publishedData ?? {};
  const v = key ? d[key] : undefined;
  return (typeof v === "string" && v.trim()) || a.displayLabel || a.slug;
}

/** An entry from Core as the model sees it in lists: the store's working copy when it has one. */
export function adminBrief(env: ToolEnv, a: AdminEntry) {
  const e = env.store.get(a.id);
  if (e && !e.removed && a.status !== "trashed" && a.status !== "archived") return brief(env, e);
  const locale = env.store.multilingual ? { locale: a.locale || env.store.defaultLocale } : {};
  return { id: a.id, postType: a.postTypeSlug, ...locale, slug: a.slug, title: adminLabel(env, a), status: a.status, ...(a.trashedAt ? { trashedAt: a.trashedAt } : {}), updatedAt: a.updatedAt };
}

/** A point of an image, 0–1 from the left and the top; else a ToolError. */
export function focalPoint(value: unknown): { x: number; y: number } {
  const p = isObject(value) ? value : {};
  const ok = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1;
  if (!ok(p.x) || !ok(p.y)) throw new ToolError("focalPoint needs x and y between 0 and 1 (0,0 is the top left, 0.5,0.5 the centre).");
  return { x: p.x as number, y: p.y as number };
}
