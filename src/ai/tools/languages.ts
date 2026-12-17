/**
 * Languages: an entry's version in another of the site's languages (translate_entry), and which
 * translations exist, are missing or are out of date (list_translations). Offered only on sites
 * with more than one language, for models whose `capabilities.localize` is on.
 *
 * Core sets `translationGroupId` only when an entry is created, so a source keeps an empty one and
 * its own id names the group (Store.groupOf): a translation is created with the source's group.
 */
import { objectFields, variantFields } from "../../lib/model";
import { applyPatch, clone, isObject } from "../../lib/patch";
import type { Entry, Store } from "../../lib/store";
import type { Data, Field, Schema } from "../../lib/types";
import { innerFields } from "./content";
import {
  brief,
  by,
  call,
  checkKeys,
  data,
  entry,
  int,
  languageName,
  LOCALE_ARG,
  localeArg,
  localesText,
  obj,
  slugify,
  str,
  tabFor,
  text,
  ToolError,
  type ToolDef,
  type ToolEnv,
} from "./kit";

/** Why the language tools do not fit a site: it has one language. */
export const oneLanguage = (s: Store): string | null => (s.multilingual ? null : "This site has one language, so there is nothing to translate. Its languages are set in Settings › Site.");

// Media stays the same file ---------------------------------------------------------------------------

const MEDIA = new Set(["image", "audio", "video", "file"]);

/**
 * The translation with the source's file at every media field (the same picture; its alt text
 * and caption may be translated), through objects, lists and blocks of the same kind at the same
 * place. Counts the files kept.
 */
function keepMedia(schema: Schema, fields: Field[], src: unknown, out: unknown, kept: { n: number }): unknown {
  if (!isObject(src) || !isObject(out)) return out;
  const next: Data = { ...out };
  const same = (a: unknown, b: unknown) => {
    if (typeof a === "string" && a) return kept.n++, a;
    if (isObject(a) && typeof a.assetId === "string") return kept.n++, isObject(b) ? { ...a, ...b, assetId: a.assetId } : a;
    return b;
  };
  for (const f of fields) {
    const a = src[f.key];
    if (a === undefined || a === null) continue;
    const b = next[f.key];
    if (MEDIA.has(f.type)) next[f.key] = same(a, b);
    else if (f.type === "object") next[f.key] = keepMedia(schema, objectFields(schema, f), a, b, kept);
    else if (f.type === "list" && Array.isArray(a) && Array.isArray(b)) {
      const of = f.constraints?.of;
      next[f.key] = b.map((item: unknown, n: number) => {
        const from = a[n];
        if (of?.type && MEDIA.has(of.type)) return same(from, item);
        if (of?.variants?.length) {
          if (!isObject(item) || !isObject(from) || item.type !== from.type) return item;
          return keepMedia(schema, variantFields(schema, of.variants.find((v) => v.type === item.type)), from, item, kept);
        }
        return keepMedia(schema, innerFields(schema, f), from, item, kept);
      });
    }
  }
  return next;
}

// translate_entry -------------------------------------------------------------------------------------

/** The field that names an entry, for its slug: the model's title field. */
function titleOf(s: Store, e: Entry, d: Data): string {
  const key = s.model.pages?.postType === e.postType ? s.model.pages.titleField : (s.model.collection(e.postType).title ?? s.postType(e.postType)?.displayField);
  const v = key ? d[key] : undefined;
  return typeof v === "string" ? v : "";
}

export const translateEntry: ToolDef = {
  name: "translate_entry",
  tier: "draft",
  description:
    "Makes an entry's version in another of the site's languages, as a draft linked to it (the same translation group): a page, post, item or singleton. `data` holds the translated field values (blocks as the whole list, in the same order); fields left out are copied from the source. Images and other files stay the same (their alt text and captions are yours to translate), and references keep pointing where they did. `slug` is the translated address, readable in that language; by default it is made from the translated title. For a language the entry already has, change that version with update_entry_draft and locale.",
  input_schema: obj(
    {
      id: str("The entry to translate."),
      locale: LOCALE_ARG("The language to translate into (one of the site's locales, e.g. fr)."),
      data: data("The translated field values, by field key."),
      slug: str("The translated address slug (lowercase words and dashes)."),
    },
    ["id", "locale", "data"],
  ),
  allowed: by("entries.create"),
  unfit: oneLanguage,
  describe: (env, i) => `Translated ${env.store.label(env.store.get(text(i.id))) || "an entry"} into ${languageName(text(i.locale))}`,
  run: async (env, i) => {
    const s = env.store;
    const source = entry(env, i.id);
    const locale = localeArg(env, i.locale);
    if (!locale) throw new ToolError(`Say which language: ${localesText(s)}.`);
    const pt = s.postType(source.postType);
    if (!pt) throw new ToolError(`No model "${source.postType}".`);
    const name = s.label(source);
    const lang = languageName(locale);
    if (!s.localizable(pt.slug)) throw new ToolError(`${pt.pluralName} are not translated on this site: the model does not have translations turned on (capabilities.localize).`);
    if (s.localeOf(source) === locale) throw new ToolError(`${name} is already in ${lang}.`);
    const existing = source.singleton ? s.singleton(pt.slug, locale) : s.translation(source, locale);
    if (existing) throw new ToolError(`${name} already has a ${lang} version (id ${existing.id}). Change it with update_entry_draft and locale "${locale}".`);
    if (!isObject(i.data)) throw new ToolError("data holds the translated field values.");
    const patch = i.data as Data;
    checkKeys(env, pt.slug, patch);

    // The source's draft, with the translated values over it; the same files where it has files.
    const kept = { n: 0 };
    const next = keepMedia(s.schema, pt.fields, source.data, applyPatch(clone(source.data), patch), kept) as Data;

    // The address: the translated slug, else one made from the translated title (slugs are per language).
    let slug: string | undefined;
    if (!source.singleton) {
      slug = slugify(text(i.slug)) || slugify(titleOf(s, source, next)) || undefined;
      if (slug) {
        const taken = s.list(pt.slug, locale).find((x) => x.slug === slug || s.pageSlug(x) === slug);
        if (taken) throw new ToolError(`The ${lang} address "${slug}" is taken by ${s.label(taken)}. Give another slug.`);
        const slugField = s.model.pages?.postType === pt.slug ? s.model.pages.slugField : undefined;
        for (const f of pt.fields) if (f.key === slugField || f.type === "slug") next[f.key] = slug;
      }
    }

    const t = await call(s.create(pt.slug, next, slug, { locale, translationGroupId: s.groupOf(source) }));
    const changed = Object.keys(patch).length;
    return {
      output: { ...brief(env, t), translationOf: source.id, group: s.groupOf(t), translated: Object.keys(patch), filesKept: kept.n },
      summary: `Translated ${name} into ${lang}${changed ? "" : " · nothing translated yet"}`,
      tab: tabFor(env, t),
    };
  },
};

// list_translations ---------------------------------------------------------------------------------

interface Row {
  id: string;
  title: string;
  locale: string;
  translations: { locale: string; id: string; slug: string; status: string; stale: boolean }[];
  missing: string[];
  stale: string[];
}

/** One translation group: its source (the default language's entry, else the oldest) and the rest. */
function rowOf(s: Store, group: Entry[], only?: string): Row {
  const def = s.defaultLocale;
  const source = group.find((e) => s.localeOf(e) === def) ?? group[0]!;
  const time = (e: Entry) => Date.parse(e.updatedAt) || 0;
  const others = group.filter((e) => e !== source && (!only || s.localeOf(e) === only));
  const translations = others.map((e) => ({ locale: s.localeOf(e), id: e.id, slug: e.slug, status: e.status, stale: time(source) > time(e) }));
  const have = new Set(group.map((e) => s.localeOf(e)));
  return {
    id: source.id,
    title: s.label(source),
    locale: s.localeOf(source),
    translations,
    missing: s.locales.filter((l) => !have.has(l) && (!only || l === only)),
    stale: translations.filter((t) => t.stale).map((t) => t.locale),
  };
}

/** Every entry of a model, by translation group (a singleton's languages are one group). */
function groupsOf(s: Store, postType: string): Entry[][] {
  const groups = new Map<string, Entry[]>();
  for (const id of s.order.get(postType) ?? []) {
    const e = s.get(id);
    if (!e || e.removed) continue;
    const key = e.singleton ? `singleton:${postType}` : s.groupOf(e);
    groups.set(key, [...(groups.get(key) ?? []), e]);
  }
  return [...groups.values()];
}

export const listTranslations: ToolDef = {
  name: "list_translations",
  tier: "read",
  description:
    "Which languages each entry has: per entry (in the default language), its translations (id, slug, status), the site's languages it is missing, and those out of date (stale: the source was saved after the translation). For one entry (id), one model (postType) or every model that takes translations. Check it before translating and after.",
  input_schema: obj({
    id: str("One entry (any of its languages)."),
    postType: str("One model."),
    locale: LOCALE_ARG("Only this language's translations and gaps."),
    limit: int("At most this many entries (default 50).", 1),
  }),
  allowed: by("entries.read"),
  unfit: oneLanguage,
  describe: () => "Listed translations",
  run: async (env: ToolEnv, i) => {
    const s = env.store;
    const only = localeArg(env, i.locale);
    let groups: Entry[][];
    let models: string[];
    if (i.id) {
      const e = entry(env, i.id);
      if (!s.localizable(e.postType)) throw new ToolError(`${s.postType(e.postType)?.pluralName ?? e.postType} are not translated on this site.`);
      groups = [s.translations(e)];
      models = [e.postType];
    } else {
      const want = text(i.postType);
      const pts = want ? [s.postType(want)] : s.schema.postTypes.filter((p) => s.localizable(p.slug));
      if (want && !pts[0]) throw new ToolError(`No model "${want}".`);
      if (want && !s.localizable(want)) throw new ToolError(`${pts[0]!.pluralName} are not translated on this site.`);
      if (!pts.length) throw new ToolError("No model of this site takes translations (capabilities.localize is off everywhere).");
      models = pts.map((p) => p!.slug);
      groups = models.flatMap((m) => groupsOf(s, m));
    }
    const rows = groups.map((g) => ({ postType: g[0]!.postType, ...rowOf(s, g, only) }));
    const limit = typeof i.limit === "number" ? i.limit : 50;
    const missing = rows.reduce((n, r) => n + r.missing.length, 0);
    const stale = rows.reduce((n, r) => n + r.stale.length, 0);
    const parts = [missing ? `${missing} missing` : "", stale ? `${stale} out of date` : ""].filter(Boolean);
    return {
      output: { languages: localesText(s), models, total: rows.length, missing, stale, entries: rows.slice(0, limit) },
      summary: `Listed translations · ${parts.length ? parts.join(", ") : "all up to date"}`,
    };
  },
};
