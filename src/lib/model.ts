/**
 * What Studio knows about the site it edits, from two sources only: Core's schema, and the
 * optional canvas manifest the site's canvas page sends (admins/studio/CANVAS.md §9). Nothing
 * about any particular template lives in Studio's code; where the manifest is silent, the shape of
 * the schema decides:
 *
 *   pages        the first collection with a list field whose items are `variants` (blocks)
 *   home         a singleton's single reference to the page post type
 *   navigation   a singleton's list field with `variants`
 *   order        a number field named `order`; hidden: a boolean named `hidden`
 *   long-form    a collection with a required Markdown or rich-text body
 *   settings     one section per singleton, plus one per object field
 *   publishing   referenced post types before the ones that point at them, singletons last
 */
import type { BlockHint, BuiltInRoute, CanvasManifest, CollectionHint, FieldHint, ItemRoute, SettingsSection } from "../../canvas/bridge";
import type { Field, PostType, Schema, Variant } from "./types";

export type { BlockHint, CanvasManifest, CollectionHint, FieldHint, SettingsSection };

export interface PagesModel {
  postType: string;
  blocksField: string;
  slugField?: string;
  titleField?: string;
  hiddenField?: string;
  /** URL pattern of a page, "/{slug}" unless the manifest says otherwise. */
  path: string;
}

export interface NavigationModel {
  singleton: string;
  field: string;
  label: string;
  icon: string;
  itemLabel: string;
}

export interface CollectionModel {
  postType: string;
  icon: string;
  title?: string;
  subtitle: string[];
  thumbnail: string[];
  orderField?: string;
  hiddenField?: string;
  sort?: { field: string; direction: "asc" | "desc" };
  longForm?: { title?: string; body: string; kind: "markdown" | "rich" };
  defaults?: Record<string, unknown>;
}

export interface SiteModel {
  manifest: CanvasManifest;
  pages: PagesModel | null;
  home: { singleton: string; field: string } | null;
  navigation: NavigationModel | null;
  /** Collections shown under Content, in schema order (the page post type excluded). */
  collections: string[];
  singletons: string[];
  publishOrder: string[];
  settings: SettingsSection[];
  builtIn: BuiltInRoute[];
  itemRoutes: ItemRoute[];
  reserved: Set<string>;
  collection(postType: string): CollectionModel;
  block(type: string): BlockHint;
  variant(type: string): BlockHint;
  field(postType: string, path: (string | number)[]): FieldHint;
}

const isList = (f: Field) => f.type === "list";
const variantsOfField = (f: Field | undefined): Variant[] => f?.constraints?.of?.variants ?? [];

export function postTypeOf(schema: Schema, slug: string): PostType | undefined {
  return schema.postTypes.find((p) => p.slug === slug);
}

/** The variants of a variant list field (page blocks, navigation items). */
export function variantsOf(schema: Schema, postType: string, key: string): Variant[] {
  return variantsOfField(postTypeOf(schema, postType)?.fields.find((f) => f.key === key));
}

/** A variant's fields: inline, or those of the component it points at. */
export function variantFields(schema: Schema, variant: Variant | undefined): Field[] {
  if (!variant) return [];
  if (variant.fields?.length) return variant.fields;
  return schema.components.find((c) => c.slug === variant.componentRef)?.fields ?? [];
}

/** The fields of an object field (a component or inline fields). */
export function objectFields(schema: Schema, field: Field): Field[] {
  const c = field.constraints ?? {};
  if (c.fields?.length) return c.fields;
  if (c.componentRef) return schema.components.find((x) => x.slug === c.componentRef)?.fields ?? [];
  return [];
}

/** The fields of each item of a list of objects. */
/** Post types a field tree points at, through components, variants and inline fields. */
export function referencedTypes(schema: Schema, fields: Field[], seen = new Set<string>()): Set<string> {
  const out = new Set<string>();
  const walk = (list: Field[]) => {
    for (const f of list) {
      const c = f.constraints ?? {};
      if (f.type === "reference") for (const t of c.targets ?? []) out.add(t);
      if (c.of?.type === "reference") for (const t of c.of.constraints?.targets ?? []) out.add(t);
      const comps = [c.componentRef, c.of?.componentRef, ...variantsOfField(f).map((v) => v.componentRef)].filter(Boolean) as string[];
      for (const ref of comps) {
        if (seen.has(ref)) continue;
        seen.add(ref);
        walk(schema.components.find((x) => x.slug === ref)?.fields ?? []);
      }
      if (c.fields) walk(c.fields);
      if (c.of?.fields) walk(c.of.fields);
      for (const v of variantsOfField(f)) if (v.fields) walk(v.fields);
    }
  };
  walk(fields);
  return out;
}

/** Referenced post types first, singletons last; cycles keep schema order. */
export function publishOrder(schema: Schema): string[] {
  const types = schema.postTypes;
  const deps = new Map(types.map((pt) => [pt.slug, referencedTypes(schema, pt.fields)]));
  const out: string[] = [];
  const state = new Map<string, 1 | 2>();
  const visit = (slug: string) => {
    if (state.get(slug)) return;
    state.set(slug, 1);
    for (const d of deps.get(slug) ?? []) if (d !== slug && state.get(d) !== 1) visit(d);
    state.set(slug, 2);
    out.push(slug);
  };
  for (const pt of types) if (pt.kind !== "singleton") visit(pt.slug);
  for (const pt of types) if (pt.kind === "singleton") visit(pt.slug);
  return out;
}

const ICON_GUESSES: [RegExp, string][] = [
  [/post|article|blog|note|essay|writing/, "pen"],
  [/project|work|case/, "code"],
  [/photo|image|gallery|picture/, "camera"],
  [/categor|tag|topic|group/, "list"],
  [/social|link|bookmark/, "link"],
  [/experience|job|role|position|career/, "briefcase"],
  [/milestone|event|timeline|history/, "flag"],
  [/series|collection|course/, "layers"],
  [/row|ledger|entry|record/, "table"],
  [/page/, "pages"],
  [/author|person|people|team|profile|member/, "user"],
  [/setting|config|site/, "settings"],
  [/text|copy|label|word/, "type"],
];

export function guessIcon(slug: string): string {
  const s = slug.toLowerCase();
  for (const [re, icon] of ICON_GUESSES) if (re.test(s)) return icon;
  return "content";
}

const isMarkdownKey = (key: string) => /markdown|(^|_)md$/.test(key);

/** The field that holds formatted text: Markdown or rich text. */
export function textKind(field: Field, hint?: FieldHint): "markdown" | "rich" | "plain" {
  if (hint?.widget === "markdown") return "markdown";
  if (field.type === "rich_html") return "rich";
  if (field.type === "text" && isMarkdownKey(field.key)) return "markdown";
  return "plain";
}

function inferCollection(schema: Schema, pt: PostType, hint: CollectionHint | undefined): CollectionModel {
  const fields = pt.fields;
  const byKey = (k: string) => fields.find((f) => f.key === k);
  const order = fields.find((f) => f.type === "number" && /^(order|position|sort_order|sort)$/.test(f.key));
  const hidden = fields.find((f) => f.type === "boolean" && /^(hidden|is_hidden)$/.test(f.key));
  const images: string[] = [];
  for (const f of fields) {
    if (f.type === "image") images.push(f.key);
    else if (f.type === "url" && /_url$/.test(f.key) && byKey(f.key.slice(0, -4))?.type === "image") images.push(f.key);
  }
  for (const f of fields) {
    if (f.type !== "object") continue;
    for (const sub of objectFields(schema, f)) {
      if (sub.type === "image") images.push(`${f.key}.${sub.key}`);
      else if (sub.type === "url" && /_url$/.test(sub.key) && sub.key.startsWith("image")) images.push(`${f.key}.${sub.key}`);
    }
  }
  const title = hint?.title ?? pt.displayField ?? fields.find((f) => f.type === "string" && f.required)?.key;
  const date = fields.find((f) => (f.type === "date" || f.type === "datetime") && f.required) ?? fields.find((f) => f.type === "date" || f.type === "datetime");
  const subtitle: string[] = [];
  if (date) subtitle.push(date.key);
  else {
    const s = fields.find((f) => (f.type === "string" || f.type === "url" || f.type === "select") && f.key !== title && !f.key.endsWith("_url"));
    if (s) subtitle.push(s.key);
  }
  let longForm: CollectionModel["longForm"];
  if (hint?.longForm !== false) {
    if (hint?.longForm) {
      const f = byKey(hint.longForm.body);
      longForm = { title: hint.longForm.title ?? title, body: hint.longForm.body, kind: f?.type === "rich_html" ? "rich" : "markdown" };
    } else {
      const body = fields.find((f) => f.required && (f.type === "rich_html" || (f.type === "text" && isMarkdownKey(f.key) && /body|content|text/.test(f.key))));
      if (body) longForm = { title, body: body.key, kind: body.type === "rich_html" ? "rich" : "markdown" };
    }
  }
  const orderField = hint?.orderField ?? order?.key;
  return {
    postType: pt.slug,
    icon: hint?.icon ?? guessIcon(pt.slug),
    title,
    subtitle: hint?.subtitle ?? subtitle,
    thumbnail: hint?.thumbnail ?? images,
    orderField,
    hiddenField: hint?.hiddenField ?? hidden?.key,
    sort: hint?.sort ?? (orderField ? { field: orderField, direction: "asc" } : date ? { field: date.key, direction: "desc" } : undefined),
    longForm,
    defaults: hint?.defaults,
  };
}

function inferPages(schema: Schema, manifest: CanvasManifest): PagesModel | null {
  const m = manifest.pages;
  let pt = m ? postTypeOf(schema, m.postType) : undefined;
  let blocks = pt?.fields.find((f) => f.key === m?.blocksField && isList(f));
  if (!pt || !blocks) {
    pt = schema.postTypes.find((p) => p.kind !== "singleton" && p.fields.some((f) => isList(f) && variantsOfField(f).length > 0));
    blocks = pt?.fields.find((f) => isList(f) && variantsOfField(f).length > 0);
  }
  if (!pt || !blocks) return null;
  const has = (k: string | undefined) => (k && pt!.fields.some((f) => f.key === k) ? k : undefined);
  return {
    postType: pt.slug,
    blocksField: blocks.key,
    slugField: has(m?.slugField) ?? pt.fields.find((f) => f.type === "slug")?.key,
    titleField: has(m?.titleField) ?? pt.displayField ?? pt.fields.find((f) => f.type === "string")?.key,
    hiddenField: has(m?.hiddenField) ?? pt.fields.find((f) => f.type === "boolean" && f.key === "hidden")?.key,
    path: m?.path ?? "/{slug}",
  };
}

function inferHome(schema: Schema, manifest: CanvasManifest, pages: PagesModel | null) {
  const m = manifest.home;
  if (m && postTypeOf(schema, m.singleton)?.fields.some((f) => f.key === m.field)) return m;
  if (!pages) return null;
  for (const pt of schema.postTypes) {
    if (pt.kind !== "singleton") continue;
    const refs = pt.fields.filter((f) => f.type === "reference" && !f.constraints?.multiple && f.constraints?.targets?.includes(pages.postType));
    const f = refs.find((x) => /home/.test(x.key)) ?? (refs.length === 1 ? refs[0] : undefined);
    if (f) return { singleton: pt.slug, field: f.key };
  }
  return null;
}

function inferNavigation(schema: Schema, manifest: CanvasManifest, pages: PagesModel | null): NavigationModel | null {
  const m = manifest.navigation;
  const pick = (pt: PostType, f: Field): NavigationModel => ({
    singleton: pt.slug,
    field: f.key,
    label: m?.label ?? f.label,
    icon: m?.icon ?? "compass",
    itemLabel: m?.itemLabel ?? "item",
  });
  if (m) {
    const pt = postTypeOf(schema, m.singleton);
    const f = pt?.fields.find((x) => x.key === m.field);
    if (pt && f) return pick(pt, f);
  }
  for (const pt of schema.postTypes) {
    if (pt.kind !== "singleton") continue;
    const f = pt.fields.find((x) => isList(x) && variantsOfField(x).length > 0 && !(pages && pt.slug === pages.postType && x.key === pages.blocksField));
    if (f) return pick(pt, f);
  }
  return null;
}

function inferSettings(schema: Schema, manifest: CanvasManifest, home: SiteModel["home"], navigation: NavigationModel | null): SettingsSection[] {
  const given = manifest.settings?.sections?.filter((s) => postTypeOf(schema, s.singleton)?.kind === "singleton");
  if (given?.length) return given;
  const out: SettingsSection[] = [];
  if (navigation) out.push({ id: "navigation", label: navigation.label, icon: navigation.icon, singleton: navigation.singleton, fields: [...(home && home.singleton === navigation.singleton ? [home.field] : []), navigation.field], widget: "navigation", hint: "The site's menu, in order" });
  for (const pt of schema.postTypes) {
    if (pt.kind !== "singleton") continue;
    const taken = new Set<string>();
    if (navigation?.singleton === pt.slug) taken.add(navigation.field);
    if (home?.singleton === pt.slug && navigation?.singleton === pt.slug) taken.add(home.field);
    const plain = pt.fields.filter((f) => !taken.has(f.key) && f.type !== "object");
    // Fields with their own `ui.group` gather in a section of that name.
    const groups = new Map<string, Field[]>();
    for (const f of plain) {
      const g = f.ui?.group && !/^(content|display|advanced)$/i.test(f.ui.group) ? f.ui.group : "";
      groups.set(g, [...(groups.get(g) ?? []), f]);
    }
    for (const [g, list] of groups) {
      if (!list.length) continue;
      out.push({
        id: g ? `${pt.slug}:${g}` : pt.slug,
        label: g ? g.replace(/^./, (c) => c.toUpperCase()) : pt.singularName,
        icon: guessIcon(g || pt.slug),
        singleton: pt.slug,
        fields: list.map((f) => f.key),
        hint: g ? undefined : pt.instruction?.split(/(?<=\.)\s/)[0],
      });
    }
    for (const f of pt.fields) {
      if (f.type !== "object" || taken.has(f.key)) continue;
      out.push({ id: `${pt.slug}.${f.key}`, label: f.label, icon: /seo|search|share/.test(f.key) ? "globe" : /label|word|text/.test(f.key) ? "type" : /not_?found|404/.test(f.key) ? "warning" : guessIcon(f.key), singleton: pt.slug, path: f.key, hint: f.instruction?.split(/(?<=\.)\s/)[0] });
    }
  }
  return out;
}

function compileHint(pattern: string): RegExp {
  const parts = pattern.split(".").map((p) => (p === "**" ? "(?:[^.]+\\.)*?" : p === "*" ? "[^.]+\\." : `${p.replace(/[$()+?[\\\]^{|}]/g, "\\$&")}\\.`));
  return new RegExp(`^${parts.join("")}$`);
}

export function buildSiteModel(schema: Schema, manifest: CanvasManifest = {}): SiteModel {
  const pages = inferPages(schema, manifest);
  const home = inferHome(schema, manifest, pages);
  const navigation = inferNavigation(schema, manifest, pages);
  const collections = schema.postTypes.filter((p) => p.kind !== "singleton" && p.slug !== pages?.postType).map((p) => p.slug);
  const singletons = schema.postTypes.filter((p) => p.kind === "singleton").map((p) => p.slug);
  const itemRoutes: ItemRoute[] =
    manifest.routes?.items?.filter((r) => postTypeOf(schema, r.postType)) ??
    schema.postTypes.filter((p) => p.urlTemplate && p.slug !== pages?.postType).map((p) => ({ postType: p.slug, path: p.urlTemplate!.replace(/\{\{?\s*slug\s*\}?\}/g, "{slug}"), label: p.singularName }));
  const hints = Object.entries(manifest.fields ?? {}).map(([k, v]) => [compileHint(k), v] as const);
  const collectionCache = new Map<string, CollectionModel>();
  return {
    manifest,
    pages,
    home,
    navigation,
    collections,
    singletons,
    publishOrder: publishOrder(schema),
    settings: inferSettings(schema, manifest, home, navigation),
    builtIn: manifest.routes?.builtIn ?? [],
    itemRoutes,
    reserved: new Set(["studio-canvas", ...(manifest.routes?.reserved ?? [])]),
    collection(postType) {
      let c = collectionCache.get(postType);
      if (!c) {
        const pt = postTypeOf(schema, postType);
        c = pt ? inferCollection(schema, pt, manifest.collections?.[postType]) : { postType, icon: "content", subtitle: [], thumbnail: [] };
        collectionCache.set(postType, c);
      }
      return c;
    },
    block: (type) => manifest.blocks?.[type] ?? {},
    variant: (type) => manifest.variants?.[type] ?? manifest.blocks?.[type] ?? {},
    field(postType, path) {
      if (hints.length === 0) return {};
      const key = `${postType}.${path.join(".")}.`;
      for (const [re, hint] of hints) if (re.test(key)) return hint;
      return {};
    },
  };
}

/** Content / Display / Advanced: where a field goes in the properties panel. */
export type Group = "content" | "display" | "advanced";

export function groupOf(field: Field, hint: FieldHint): Group {
  if (hint.group) return hint.group;
  const g = field.ui?.group?.toLowerCase();
  if (g === "display" || g === "advanced" || g === "content") return g;
  if (/^(anchor|hidden|css_class|id)$/.test(field.key) || field.readOnly) return "advanced";
  return "content";
}

/** Fields in the order to show them: `ui.order` / hint order first, then schema order. */
export function orderedFields(fields: Field[], hintOf: (f: Field) => FieldHint): Field[] {
  const rank = (f: Field, i: number) => hintOf(f).order ?? f.ui?.order ?? 1000 + i;
  return fields.map((f, i) => [f, rank(f, i)] as const).sort((a, b) => a[1] - b[1]).map(([f]) => f);
}

/** Fills a URL pattern ("/blog/{slug}") from an entry. */
export function fillPath(pattern: string, slug: string, data: Record<string, unknown>): string {
  return pattern.replace(/\{([a-z0-9_]+)\}/gi, (_, key: string) => encodeURIComponent(key === "slug" ? slug : String(data[key] ?? "")));
}

/** Matches a URL path against a pattern; returns the placeholder values. */
export function matchPath(pattern: string, path: string): Record<string, string> | null {
  const names: string[] = [];
  const re = new RegExp(`^${pattern.replace(/\/+$/, "").replace(/[.+?^$()[\]\\|]/g, "\\$&").replace(/\{([a-z0-9_]+)\}/gi, (_, n: string) => (names.push(n), "([^/]+)"))}/?$`, "i");
  const m = re.exec(path);
  if (!m) return null;
  return Object.fromEntries(names.map((n, i) => [n, decodeURIComponent(m[i + 1]!)]));
}
