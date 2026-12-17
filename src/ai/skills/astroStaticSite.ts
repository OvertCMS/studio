import type { Skill } from "./index";

export const astroStaticSite: Skill = {
  id: "astro-static-site",
  title: "Astro Static Site Engineering",
  summary: "Use when building a static site from scratch, editing Astro layout, CSS, motion or components.",
  body: `Build sleek, agency-grade static websites in Astro backed by OvertCMS Core. You control both the Astro codebase and the CMS schema and content, so design, typography, layout, color, motion, and structural requests can be built end to end with zero placeholder filler.

## Inspect before editing
1. Call list_files first to inspect layouts, pages, components, styles, and data loaders.
2. Call search_files to locate existing copy, tokens, credits, or component usages before guessing paths.
3. Call read_file on every file you plan to touch so edits preserve imports and conventions.
4. When the person shares a reference URL for inspiration or brand context, call web_fetch first to inspect its extracted colors, fonts, section headings, navigation, imagery, and copy. Synthesize its craft and visual rhythm for the person's own brand without copying verbatim text or third-party logos.
5. When the person attaches screenshots or moodboard images, study their proportions, contrast, whitespace, typography scale, and layout rhythm before writing code.

## Agency-grade frontend craft
- Commit to a clear aesthetic direction that matches the brand: refined editorial, crisp Swiss grid, dark studio showcase, or warm tactile minimalism. Never fall back to generic purple gradients, loud neon glow boxes, or cookie-cutter card grids.
- Pair distinctive typography deliberately: load clean display and body web fonts (such as Instrument Serif, Fraunces, Syne, Plus Jakarta Sans, Inter, Space Grotesk, or JetBrains Mono) via Google Fonts links, set tight display letter-spacing, generous line-height for prose, and tabular numerals for dates and metrics.
- Build a cohesive token system in global CSS custom properties: surface layers, hairline borders, primary and muted inks with strong contrast, one disciplined accent color, fluid clamp typography, and consistent spacing scale. Support light and dark appearance cleanly when appropriate.
- Vary section composition so every scroll feels curated: asymmetric hero splits, bento feature grids, editorial index rows with hairline dividers, full-bleed showcase media, marquee strips, and sticky translucent navigation headers.
- Use clean inline SVG marks and crisp geometric icons rather than emoji placeholders or broken external images.
- Keep layouts genuinely responsive across mobile, tablet, and desktop using CSS Grid, Flexbox, and fluid clamp sizing with zero horizontal overflow.

## Motion and tactile interactivity
- Add purposeful motion directly in CSS and small focused client scripts: smooth hover lifts, magnetic button transitions, subtle hairline reveals, sticky header blur on scroll, and lightweight IntersectionObserver scroll entrances with 40 to 60ms stagger delays.
- Keep motion fast, physical, and restrained: 180 to 300ms for hover and UI feedback, 450 to 700ms ease-out curves for entrances, and always wrap animations in prefers-reduced-motion media queries so reduced-motion visitors see everything immediately.
- Ship minimal client JavaScript: use native HTML details or small inline scripts for tabs, accordions, mobile menus, theme toggles, and scroll reveals without heavy runtime bundles.

## Code vs CMS boundary
- Put repeatable editorial content (pages, blog posts, case studies, team members, navigation, media, translations) in OvertCMS Core following Core schema best practices (overtcms-core-architecture).
- Put technical SEO, robots, sitemap, RSS, and llms.txt in Core Visibility rather than hardcoding stale metadata.
- Edit Astro layouts, components, CSS tokens, typography, animations, and page structure directly with edit_file or write_file. Never leave unremovable template credits, Lorem Ipsum, or dead buttons.
- Keep data loaders resilient: read the Delivery API address safely from environment variables with clean empty states so static builds never crash on empty collections.

## Verify every change
1. Prefer edit_file for surgical edits; use write_file for new pages, components, or full redesigns.
2. Always call build_preview after editing code files so the static site compiles and refreshes the live preview browser beside the chat.
3. If build_preview reports a compiler or TypeScript error, read the error output, fix the root cause, and rebuild until ok is true before replying.`,
};
