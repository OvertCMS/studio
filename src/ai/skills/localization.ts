/** Multilingual sites in Core + Astro: translations, natural slugs, route generation, lang/dir, and bidirectional hreflang. */
import type { Skill } from "./index";

export const localization: Skill = {
  id: "localization",
  title: "Localization",
  summary: "Use when the site has more than one language.",
  body: `Use this when the site lists more than one language. Keep every locale accurate, idiomatic, properly routed in Astro, and linked with valid bidirectional hreflang.

## How OvertCMS Core locales work
- The digest lists the site's locales (default first). Models marked "translated" accept per-locale entries linked by a shared translationGroupId; each translation has its own id, slug, draft, versions, and publish state.
- Default locale lives at the root (/, /blog/{slug}); additional locales live under /{locale}/ (/fr/, /fr/blog/{slug}) using each translation's own natural slug.
- Singletons (navigation, settings) fall back to the default locale until translated.

## Core translation workflow
1. Call list_translations (for an entry id or whole model) to see existing, missing, and outdated translations.
2. Call get_entry on the default-locale source to read every field and block.
3. Call translate_entry with the source entry id, target locale, and translated fields (send full block lists in matching order; omit fields that do not change across languages like dates or numeric codes).
4. Update an existing translation via update_entry_draft (or update_singleton_draft) with locale or the translation's own id.
5. Re-check list_translations and report what was translated and what remains missing.

## Astro routing, lang/dir, and hreflang
When the Astro codebase is attached on a multilingual site, wire clean static locale routes, HTML lang and dir attributes (rtl for ar, he, fa, ur; ltr otherwise), and bidirectional hreflang tags ONLY for published translations:

\`\`\`astro
---
import { getCollection, getVisibility, resolveCanonical } from "../lib/cms";
const vis = await getVisibility();
const locales = vis.site.locales ?? [vis.site.defaultLocale ?? "en"];
const defaultLocale = vis.site.defaultLocale ?? "en";
const rtl = /^(ar|he|fa|ur)(-|$)/i.test(currentLocale);
// Build alternates only from real translations of this entry:
// <link rel="alternate" hreflang={loc} href={resolveCanonical(vis.site.baseUrl, urlFor(loc))} />
// <link rel="alternate" hreflang="x-default" href={resolveCanonical(vis.site.baseUrl, urlFor(defaultLocale))} />
---
\`\`\`

- Always pass the active locale to Base.astro / <html lang={locale} dir={rtl ? "rtl" : "ltr"}> and query Core Delivery with ?locale={locale}.
- Translate interface chrome (skip link, nav labels, form labels, 404 copy, button labels) alongside CMS entries so no mixed-language chrome leaks onto translated pages.

## Translating well
- Translate meaning, idiom, tone, units, and date/number formats like a native writer — never literal word-for-word translation.
- Always translate from the current default-locale text, never chaining translations.
- Expect French, German, and Spanish copy to run 15 to 35% longer than English; tighten gracefully to fit slots without cutting mid-sentence.
- Give each translation a natural lowercase hyphenated slug in its language (dropping accents, never prefixing the locale code twice). If a published translation's slug changes, add a 301 via create_redirect.

## Never
- Add "(translated)" or "[FR]" tags into visitor-facing copy, emit hreflang links to unpublished/404 locales, or change site locales/defaultLocale via update_site_details without explicit user confirmation.`,
};
