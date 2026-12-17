/** How OvertCMS Core is structured: sites, models, built-in Visibility, instructions, and Delivery wiring. */
import type { Skill } from "./index";

export const overtcmsCore: Skill = {
  id: "overtcms-core-architecture",
  title: "OvertCMS Core architecture",
  summary: "Use when designing content models, components, site settings, Visibility or Delivery wiring.",
  body: `Design clean, idiomatic OvertCMS Core schemas and content that stay effortless for both human editors and AI agents. Always inspect what already exists with get_schema, get_site and get_visibility before creating models or fields.

## Leverage built-in Core features first
- Site identity and locales belong on the site record itself (update_site_details): site name, public website address, timezone, default locale, enabled locales, and site-wide editorial instruction. Never duplicate these inside a custom settings model.
- Technical SEO and AEO belong in Core Visibility (get_visibility, update_visibility, preview_visibility_artifact): default site title, title template, meta description, Open Graph image, JSON-LD organization and website schema, robots rules, sitemap switches, RSS and Atom feeds, llms.txt and llms-full.txt. Never create a duplicate site_seo object inside a settings singleton.
- Per-page SEO stays lightweight: a small optional seo object on routable collections (meta title, meta description, canonical override, noindex) that overrides Core Visibility defaults only when filled.
- Keep a settings singleton strictly for brand and chrome data Core does not own natively: navigation links, footer links, announcement bar, contact details, or theme preferences.

## Choose the right model kind
- Collection (create_post_type with kind collection): repeatable items with their own slugs and pages such as pages, posts, projects, case_studies, team_members, or testimonials.
- Singleton (create_post_type with kind singleton): one global record per site such as site_settings or homepage_config. Never model a singleton as a collection with one entry.
- Helper collections that never render standalone pages (testimonials, logos, faqs) leave urlTemplate empty so Core excludes them from sitemaps and llms.txt.
- Routable collections always set urlTemplate (for example /blog/{slug} or /work/{slug}), displayField, and slugSourceField so preview links, sitemaps, and search indexes stay accurate.

## Structure fields cleanly
- Use reusable components (create_component, update_component) for repeated structured blocks such as hero sections, feature items, pricing tiers, metric callouts, and CTA bands.
- Prefer typed list fields with component references or variants over giant unstructured HTML blobs. Use rich_html with explicit allowedComponents when editors need inline formatting alongside structured embeds.
- Use reference fields to link related collections (such as post author, category, or featured work) instead of duplicating names or slugs as plain strings.
- Use media fields for images and files so assets flow through Media (upload_media, list_media) with alt text, focal points, and responsive URLs.
- Keep field keys short, lowercase snake_case, and semantic (hero_heading, published_at, cover_image). Never invent throwaway field names or deeply nested redundant wrappers.

## Write high-signal instructions everywhere
- Every post type, component, and field should carry a crisp instruction explaining its editorial purpose, tone, target length, and formatting rules. Core surfaces these instructions in the Admin UI, Studio, and MCP schema so future edits stay on brand.
- On select fields, document when to pick each option. On media fields, specify the preferred aspect ratio and framing.
- Avoid bloat: add only the fields the site genuinely renders or needs. Unused optional fields clutter the editor.

## Content lifecycle and Delivery wiring
- Always write drafts first with create_entry, update_entry_draft, or update_singleton_draft. Verify entries and preview output before requesting approval for publish_entries or schedule_entry.
- When wiring an Astro frontend to Core, read from the Delivery API endpoints for entries, singletons, and visibility, and always provide graceful empty states so builds succeed even before collections are populated.
- When a site is headless and the person only asks to update models, entries, media, or visibility, stay strictly in Core tools without modifying frontend code.`,
};
