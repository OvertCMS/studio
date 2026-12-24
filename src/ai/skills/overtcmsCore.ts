/** Idiomatic OvertCMS Core schemas: native feature ownership, exact field/reference/variant shapes, and Delivery pagination. */
import type { Skill } from "./index";

export const overtcmsCore: Skill = {
  id: "overtcms-core-architecture",
  title: "OvertCMS Core architecture",
  summary: "Use when designing content models, components, forms, site settings, Visibility or Delivery wiring.",
  body: `Design clean, idiomatic OvertCMS Core setups that leverage every native Core capability instead of reinventing them in custom collections or hardcoded files. Always inspect the digest's Core status and Models (or call get_schema, get_site, get_visibility, list_forms) before adding models or fields.

## Native Core feature ownership
- Site identity and locales: update_site_details (name, baseUrl, timezone, defaultLocale, locales, site instruction). Never duplicate site name or baseUrl inside a custom model.
- Technical SEO & AEO: get_visibility, update_visibility, preview_visibility_artifact (allowIndexing, titleTemplate, defaultDescription, defaultOgImageUrl/Asset, twitterHandle, robots, sitemap, RSS, llms.txt, llms-full.txt, crawlerPolicy, JSON-LD entity, per-model rules; see seo-and-aeo). Never create a duplicate site_seo singleton.
- Visitor forms: list_forms, get_form, create_form, update_form (headless-forms). Never model visitor submissions as a CMS collection.
- URL redirects: list_redirects, create_redirect whenever a published path moves.
- Media assets: list_media, view_media, upload_media, update_media_meta (alt text, caption, credit, focalPoint).
- Custom singletons are strictly for brand/chrome content Core does not own natively (homepage sections, header/footer links, announcement bar).

## Exact schema shapes (collections, singletons, components, references, variants)
- Collection (create_post_type, kind: "collection"): repeatable items (posts, projects, authors, case_studies). Set urlTemplate (e.g. "/blog/{slug}"), displayField, and slugSourceField for routable models; leave urlTemplate empty for helper collections (testimonials, faqs) and exclude them from sitemap/llms in Visibility.
- Singleton (create_post_type, kind: "singleton"): one global record per site (homepage, navigation).
- Reusable component (create_component): repeated structured objects (seo, cta_banner, pricing_tier, faq_item).
- Example create_post_type call showing exact reference, component, select, and polymorphic block list shapes:

\`\`\`json
{
  "slug": "posts",
  "singularName": "Post",
  "pluralName": "Posts",
  "kind": "collection",
  "displayField": "title",
  "slugSourceField": "title",
  "urlTemplate": "/blog/{slug}",
  "fields": [
    { "key": "title", "label": "Title", "type": "string", "required": true, "instruction": "Clear article headline under 65 chars." },
    { "key": "summary", "label": "Summary", "type": "string", "required": true, "instruction": "1-2 factual sentences for cards and meta description." },
    { "key": "author", "label": "Author", "type": "reference", "constraints": { "targets": ["authors"] } },
    { "key": "category", "label": "Category", "type": "select", "constraints": { "options": [{ "value": "guide", "label": "Guide" }, { "value": "release", "label": "Release" }] } },
    { "key": "seo", "label": "SEO", "type": "object", "constraints": { "componentRef": "seo" } },
    { "key": "body", "label": "Body", "type": "markdown", "required": true }
  ]
}
\`\`\`

- For polymorphic page sections, use a list field with constraints.of.variants: [{ type, label, componentRef | fields }].
- Keep every site, model, component, and field documented with a crisp instruction explaining editorial purpose and target length.

## Delivery API pagination & drafts
- Core Delivery defaults to 20 items per page (limit=20, max 100) and returns { items, hasMore, nextCursor }. Always use src/lib/cms.ts getCollection() (which follows nextCursor automatically) or getCollectionPage() for paginated archives — never assume one GET returns every item.
- Draft entries created via create_entry or update_entry_draft appear immediately in Studio's local Canvas preview; publish_entries remains behind the user's approval card.
- On pure headless content/schema requests, stay strictly in Core tools without touching Astro files.`,
};
