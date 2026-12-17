/** Several languages, kept accurate, consistent and reachable, through Studio's language tools. */
import type { Skill } from "./index";

export const localization: Skill = {
  id: "localization",
  title: "Localization",
  summary: "Use when the site has more than one language.",
  body: `Use this only when the site lists more than one language. Keep every language accurate, consistent and reachable.

## How this site's languages work
- The digest's first lines name the languages (the default first) and the one the canvas shows. Models marked "translated" take translations; others exist in the default language only.
- The default language lives at the site root. Every other language lives under /{locale}/ with the same shape (/fr/, /fr/blog/{slug}, /fr/{page}), at the translated entry's own slug.
- A page or post with no translation has no address in that language. Settings, navigation and other singletons fall back to the default language's until they are translated.
- A translation is its own entry, linked to the original by a translation group. It has its own id, draft, versions and publish state.

## The workflow
1. Check first: list_translations (for one entry with id, or a whole model) shows which languages each entry has, which are missing and which are out of date (the original was saved after the translation).
2. Read the original in the default language with get_entry, every field and block.
3. Make the translation with translate_entry: the entry id, the target locale, and data with every translated field. Blocks go as the whole list, same order, same types. Fields you leave out are copied as they are, so leave out only what reads the same in every language (numbers, dates, choices).
4. To change a translation that exists, use update_entry_draft or the block tools with locale (or with the translation's own id). translate_entry refuses a language the entry already has.
5. Check again: list_translations, then tell the person what was translated and what is still missing or out of date.

Other tools take locale too: get_entry, list_entries, get_singleton, update_singleton_draft, publish_entries, schedule_entry and batch_entries. Without it they work in the default language.

## Translating well
- Translate meaning, not words. Write as a native writer of that language would for this site: idioms, tone, sentence rhythm, units, date and number formats. Keep facts, numbers, names and links.
- Translate from the default language's current text, never from another translation.
- Brand, product and personal names stay as they are unless the site already translates them.
- Stay within each field's limits: French and German often run 15 to 35% longer than English. Rewrite shorter; never cut mid-sentence.
- Translate everything a visitor reads: headings, body, buttons, image alt text and captions, search titles and descriptions, menu labels, and interface words in settings.
- Images and files stay the same: translate_entry keeps them. References keep pointing where they did; navigation finds each target's translation itself.

## Addresses
- Give the translation a slug that reads naturally in its language: lowercase words and dashes, accents dropped ("pourquoi-j-ai-quitte", "uber-uns"). Never keep the English slug, and never add a language code to it: the /{locale}/ prefix already says it.
- Changing a published translation's slug changes its address: create a redirect from the old one.

## Never
- Mark the copy as machine-made: no "(translated)", "[FR]" or notes about how it was written inside the content. If it helps, suggest in your reply that a native speaker reads it before it goes live.
- Publish a half-translated page, or a translation the person has not seen.
- Translate a model that is not marked "translated", or guess a visitor's language or country.
- Add or remove a site language or change the default (update_site_details: locales, defaultLocale) without asking first: it changes addresses, feeds and search for the whole site. Act only on the person's clear yes.`,
};
