/** Astro 7 static-site engineering in Studio: starter foundation, Core data loaders, component architecture, and verification. */
import type { Skill } from "./index";

export const astroStaticSite: Skill = {
  id: "astro-static-site",
  title: "Astro Static Site Engineering",
  summary: "Use when building or editing Astro pages, layouts, data loaders, components or CSS.",
  body: `Build fast, clean, zero-JS-by-default Astro 7 static websites backed by OvertCMS Core. You control both the Astro codebase (src/, public/) and OvertCMS Core (models, drafts, forms, media, Visibility, redirects). For visual concepts, color systems, and typography decisions, pair this with design-direction.

## Know the starter foundation before editing
1. Check "## Codebase" in your instructions (design and layout files are listed first) and call read_file on src/styles/tokens.css, src/layouts/Base.astro, and src/lib/cms.ts before modifying them.
2. The blank starter ships Astro 7 (output: "static", trailingSlash: "never") with:
  - src/lib/cms.ts: getVisibility() (cached per production build), getCollection() (auto-follows nextCursor past 20 items), getCollectionPage(), getEntry(), getSingleton(), mediaUrl(), formMetaUrl(), formSubmitUrl(), resolveCanonical(), safeJsonLd().
  - src/styles/tokens.css and src/styles/base.css: OKLCH color roles, fluid clamp() type scale, spacing/radius tokens, skip link, .container, .prose, and CSS-native scroll reveal.
  - src/components/: SeoHead.astro, CoreForm.astro, Picture.astro, RichText.astro, Breadcrumbs.astro.
  - src/pages/: index.astro, 404.astro, thanks.astro, robots.txt.ts, sitemap.xml.ts (with STATIC_ROUTES merge), rss.xml.ts, llms.txt.ts, llms-full.txt.ts.
3. When the person shares a reference URL, call web_fetch first to inspect its copy and design signals; when they attach screenshots, inspect the pixels directly.

## Component and data-loading patterns
- Keep editorial data in Core and render it cleanly in Astro frontmatter:

\`\`\`astro
---
import Base from "../layouts/Base.astro";
import Picture from "../components/Picture.astro";
import { getCollection, getSingleton } from "../lib/cms";

const home = await getSingleton<{ headline?: string; summary?: string }>("homepage");
const posts = await getCollection<{ title?: string; summary?: string }>("posts", "sort=-publishedAt");
---
<Base title={home?.data.headline ?? "Home"} titleMode="absolute" description={home?.data.summary}>
  <main id="main">
    {/* Semantic sections here */}
  </main>
</Base>
\`\`\`

- Always use src/components/CoreForm.astro for forms created with create_form (headless-forms) and src/components/Picture.astro for images (web-performance).
- Add every new indexable static Astro page (like /pricing, /about, /contact) to STATIC_ROUTES in src/pages/sitemap.xml.ts so search engines discover code-only routes alongside Core entries (seo-and-aeo).
- For dynamic routes ([slug].astro), return getStaticPaths() from getCollection() so every entry builds a real static HTML page, and handle empty collections gracefully in dev/preview without crashing.
- Never hardcode http://127.0.0.1, localhost, or /__site-delivery/ in pages or components — publish builds strictly block loopback URLs.

## Verify every build
1. Use search_files with glob/contextLines and batch edit_file edits cleanly.
2. In Studio Desktop, the Canvas dev server hot-reloads every file edit immediately and shows drafts live — call review_page after visual edits to inspect Desktop and Mobile screenshots, overflow, console/network errors, SEO head tags, and contrast.
3. Run build_preview once at the end of larger code changes to confirm the strict production static build compiles cleanly (and inspect pageCount and jsBytes). Fix any compiler error, and every entry in problems your work caused (broken links, missing titles, pages the sitemap leaves out, idle forms), before replying.`,
};
