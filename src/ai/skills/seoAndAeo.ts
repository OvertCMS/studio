/** Technical SEO, AEO/GEO visibility, escaped JSON-LD @graph, merged sitemaps, and hreflang in Astro + Core. */
import type { Skill } from "./index";

export const seoAndAeo: Skill = {
  id: "seo-and-aeo",
  title: "Search, SEO and AI visibility",
  summary: "Use when writing titles, descriptions, JSON-LD structured data, sitemaps or llms.txt.",
  body: `Engineer every static page for search engines and AI answer engines out of the box. Combine OvertCMS Core Visibility with complete semantic HTML, canonical URLs, Open Graph cards, Twitter cards, and one escaped JSON-LD @graph per page.

## Read first
1. Check the digest's Core status block or call get_visibility to inspect allowIndexing, titleTemplate, defaultDescription, defaultOgImageUrl, robots, sitemap, RSS, llms.txt, llms-full.txt, crawlerPolicy, and per-model rules.
2. Call get_site to verify baseUrl, locales, and defaultLocale before emitting canonicals, hreflang, or absolute JSON-LD URLs.
3. Inspect src/components/SeoHead.astro and src/pages/sitemap.xml.ts with read_file so every page reuses the site's single SEO head and sitemap merge.

## HTML head, canonicals, and escaped JSON-LD @graph
- Use src/components/SeoHead.astro on every page. Pass titleMode="absolute" on the homepage so titleTemplate never doubles the site name ("Acme | Acme").
- Match canonical trailing slashes strictly to Astro's trailingSlash: "never" and Core's sitemap URLs (root ends with /, inner pages like /pricing have no trailing slash).
- Emit one JSON-LD @graph linking Organization, WebSite, WebPage, and page-specific entities (Article, Product, FAQPage) via stable @id anchors, always escaped with safeJsonLd() so </script> in user data stays inert:

\`\`\`astro
---
import Base from "../layouts/Base.astro";
import { getVisibility, resolveCanonical } from "../lib/cms";
const canonical = resolveCanonical((await getVisibility()).site.baseUrl, Astro.url.pathname) ?? "";
const articleLd = {
  "@type": "Article",
  "@id": \`\${canonical}#article\`,
  headline: post.data.title,
  description: post.data.summary,
  datePublished: post.publishedAt,
  dateModified: post.updatedAt,
  mainEntityOfPage: { "@id": \`\${canonical}#webpage\` },
};
---
<Base title={post.data.title} description={post.data.summary} ogType="article" jsonLd={articleLd}>
\`\`\`

- Core's Visibility already supplies Organization (or Person) and WebSite, and SeoHead adds WebPage: add only the page's own entity. Article or BlogPosting for posts; Product with offers { price, priceCurrency, availability } for goods; SoftwareApplication with applicationCategory, operatingSystem and offers for apps; FAQPage with mainEntity Question/acceptedAnswer for visible questions; BreadcrumbList via Breadcrumbs.astro.
- Mark up only facts visibly shown on the page. Never invent ratings, review counts, prices, or FAQ items, and never leave placeholder domains or emails such as example.com or .test in JSON-LD or meta tags.

## Sitemap, robots, RSS, and AI discovery
- Core's /delivery/v1/sitemap.xml lists published CMS entries only — static code-only routes (/, /pricing, /contact) are NOT in Core's sitemap automatically. Always add every indexable built static HTML route to STATIC_ROUTES in src/pages/sitemap.xml.ts.
- Never replace a disabled Core artifact (404) with an empty placeholder file: keep the starter's 404 pass-through in sitemap.xml.ts, rss.xml.ts, llms.txt.ts, and llms-full.txt.ts, and ensure robots.txt never disallows / while indexing is enabled.
- Treat llms.txt and llms-full.txt as helpful machine-readable summaries when enabled, never as guaranteed ranking factors; do not promise rich results or AI citations.

## On-page SEO, AEO, and hreflang
- Exactly one H1 per page matching the visible topic, followed by strict H2 and H3 hierarchy (never skip heading levels) inside header, nav, main, article, and footer landmarks.
- Answer-first prose: put the direct, factual answer in the first sentence under each question-shaped heading, followed by concrete evidence, dates, and definitions so answer engines can extract clean facts.
- Output rel="alternate" hreflang links only for translations that are actually published, always bidirectional, plus x-default pointing to the default locale (localization).
- Call update_visibility to configure titleTemplate, defaultDescription, aeo.summary (2 to 4 plain factual sentences), and per-collection sitemap/llms inclusion (exclude utility collections). Confirm with preview_visibility_artifact.
- Whenever a published URL changes, add a 301 redirect via create_redirect (site-architecture-and-navigation).

## Verify
- Call review_page to confirm exactly one H1, strict heading order, title, meta description, canonical matching trailingSlash: "never", OG and Twitter tags, and zero JSON-LD parse errors. Run build_preview after head or route changes: its problems list names missing or repeated titles, placeholder domains, and HTML routes omitted from sitemap.xml.

## Never
- Emit unescaped JSON.stringify() inside script tags, hardcode localhost/127.0.0.1 in canonicals or OG images, leave example.com/.test placeholders, or turn off allowIndexing without explicit user confirmation.`,
};
