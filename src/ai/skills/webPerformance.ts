/** Core Web Vitals, zero-JS-by-default Astro rendering, numeric budgets, and local lab verification. */
import type { Skill } from "./index";

export const webPerformance: Skill = {
  id: "web-performance",
  title: "Web performance and Core Web Vitals",
  summary: "Use when building or optimizing pages for speed, Core Web Vitals, images, fonts or Astro bundles.",
  body: `Ship static pages that load fast and stay rock-steady: fast Largest Contentful Paint, zero Cumulative Layout Shift, and instant interaction. Astro outputs zero client JavaScript by default; protect that advantage on every page.

## Numeric budgets
- Client JS per marketing/editorial page: 0 KB on static pages, under 15 KB gzipped when interactive forms or dialogs are present.
- Total font files: at most 2 families, 4 weights total, always with preconnect and display=swap.
- Raster images: warn the user if any uploaded hero or card image exceeds 300 KB (Core Delivery serves original uploaded files without server-side resizing, so right-sized WebP/AVIF uploads matter directly).
- Layout shift: target 0.00 CLS in local lab review (review_page).

## Zero JavaScript by default in Astro
- Always keep output: "static" in astro.config.mjs (pre-render every page to pure static HTML at build time; never switch to SSR or server adapters).
- Enable Astro's built-in link prefetching (prefetch: { prefetchAll: true } in astro.config.mjs or data-astro-prefetch on internal links) so page-to-page navigation feels instant without adding a client router.
- Render headers, grids, pricing tables, testimonials, footers, and articles as pure static HTML and CSS.
- Use native HTML elements first: details/summary for FAQs and disclosures, dialog for modals, CSS scroll-snap for carousels, and plain CSS for hover states and sticky nav transitions.
- When genuine client interactivity is required (such as CoreForm submission or a lightweight mobile menu toggle), ship a tiny scoped script; defer any framework island with client:visible or client:idle.
- Never install heavy icon packs, animation libraries, or client routers when inline SVG, CSS Grid, and @view-transition solve the job cleanly (motion-and-interaction).

## Hero LCP and zero CLS
- Identify the single above-the-fold LCP element (hero headline or hero visual) and render it directly in static HTML with zero JS gating and zero opacity: 0 delay.
- Render images through src/components/Picture.astro: pass priority={true} (loading="eager", decoding="sync", fetchpriority="high") ONLY on the hero image; keep every below-the-fold image lazy with explicit width and height (or fixed CSS aspect-ratio).
- Reserve space for sticky headers and form status containers before content loads.
- Apply CSS content-visibility: auto with contain-intrinsic-size on long below-the-fold sections when pages are tall.

## Build-time data discipline
- Fetch CMS content at build time through src/lib/cms.ts (which caches getVisibility() once per production build and follows pagination cursors in getCollection()).
- Keep third-party embeds, maps, and videos behind click-to-load facades with a static poster image rather than eager iframes.

## Measure honestly
1. Inspect layouts, scripts, and assets with list_files and search_files (and check uploaded image file sizes via list_media) before optimizing.
2. Call review_page after edits to check local lab CLS, LCP, broken images, missing dimensions, and images over 300 KB.
3. Call build_preview at the end of larger code changes and check pageCount and jsBytes in its output.
4. Local lab numbers from the Canvas WebView are diagnostic only — never promise a specific Lighthouse score or real-user CrUX metric.

## Never
- Hide hero content behind an opacity-zero reveal script, ship eager iframes or heavy JS bundles on static pages, or omit image dimensions.`,
};
