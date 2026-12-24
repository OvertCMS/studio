/** Clean site structure, navigation, URLs, and schema ownership in plain human language. */
import type { Skill } from "./index";

export const siteArchitectureAndNavigation: Skill = {
  id: "site-architecture-and-navigation",
  title: "Site structure and navigation",
  summary: "Use when adding pages or changing menus, addresses or fields.",
  body: `Keep the site simple to navigate and simple to edit. Speak to the person in plain website terms while handling models, singletons, components, and Astro routes cleanly underneath.

## Words
- Say pages, sections, posts, projects, menu, and web address. Never say post type, singleton, component, entry, schema, or slug to the person unless they explicitly ask about CMS architecture.

## Read the structure first
- Check the digest's Core status and Models sections first. Call get_schema for full field details and get_singleton on settings or navigation when editing menus.
- Keep each fact in its rightful owner: site name, baseUrl, and locales live on Core's site record (update_site_details); SEO/AEO settings live in Core Visibility (update_visibility); repeated items live in collections; navigation and chrome live in a settings singleton or Astro header/footer.

## Page, section, or collection
- Create a new page when the topic has its own search intent and URL (/pricing, /about, /contact) or would push the home page past 8 sections.
- Create a section when it supports the page's primary job in roughly one screen.
- Create a collection when the same item shape appears 3 or more times or on more than one page (posts, projects, case studies, team members, FAQs). Never paste duplicate copies into two pages.

## Navigation
- Keep top-level header navigation to 3 to 6 concise items (1 to 2 words each) ordered by visitor priority, with the primary call to action or contact last.
- Every menu link must resolve to a real route or section anchor. Never leave dead links or placeholder # anchors.
- When updating a menu stored in a Core singleton list field, call get_singleton first and send the complete updated list via update_singleton_draft (list fields replace rather than merge).
- State clearly whether a newly created page was added to the navigation menu or left unlinked.

## Addresses and redirects
- Keep URLs short, lowercase, hyphenated, and timeless: /work/fieldnote, not /work/fieldnote-2026-final.
- One intent, one URL: avoid duplicate pages competing for the same topic.
- Whenever a published URL changes, check list_redirects first (no chains or loops) and call create_redirect (301) from the old path to the new one in the same turn, then update internal links.

## Evolving structure and code together
- With the Astro codebase attached: when a site needs a new collection, singleton, component, or field, create or update it in Core (create_post_type, update_post_type, create_component, update_component) AND wire the matching Astro route, data loader, and component (write_file, edit_file) in the same turn so the new structure renders immediately.
- On a blank starter site with no structure yet, build the clean minimum schema and Astro pages end to end in one pass instead of stalling for permission on routine scaffolding.
- On a headless site without attached code, remind the person that new fields or models appear on the live site only once their external frontend renders them.
- Never remove or rename fields holding live content without explaining what data would be lost. Deleting a model or component always waits for an approval card.`,
};
