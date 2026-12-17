import type { Skill } from "./index";

export const astroStaticSite: Skill = {
  id: "astro-static-site",
  title: "Astro Static Site Engineering",
  summary: "Use when building a static site from scratch, editing Astro layout/CSS/components, or wiring pages to OvertCMS.",
  body: `## Purpose

Build fast, clean, production-grade static websites in Astro backed by OvertCMS Core. You control both the Astro codebase and the CMS schema and content, so every design, layout, styling, or structural request can be solved directly without telling the person to edit code manually.

## Inspect before editing

1. Call list_files first to see the repository layout, layouts, components, styles, and data loaders.
2. Call search_files to locate existing copy, credits, CSS tokens, or component usages before guessing file paths.
3. Call read_file on every file you plan to touch so your edits preserve existing conventions, imports, and design tokens.
4. When a request involves an external reference page or documentation URL, call web_fetch to read the public page first.

## Code vs CMS boundary

- Put repeatable or editorial content (pages, blog posts, case studies, team members, navigation links, SEO descriptions, media, translations) in OvertCMS Core using the content and schema tools so editors can manage it cleanly in Studio or Default Admin.
- Edit Astro pages, components, layouts, CSS custom properties, typography scales, animations, and hardcoded chrome directly in the codebase with edit_file or write_file.
- Never leave unremovable template credits, Lorem Ipsum, broken links, or dead placeholder cards in the footer or body.
- When adding a brand-new section that holds editable items (for example pricing tiers, FAQs, or testimonials), create the matching post type or component in OvertCMS Core and wire the Astro component to render it cleanly with a safe empty state.

## Frontend craft in Astro

- Use semantic HTML5 landmarks (header, nav, main, section, article, footer) and a single clear h1 per page.
- Organize visual tokens in CSS custom properties for surface, ink, muted text, borders, accent, spacing, and typography so light and dark themes stay cohesive.
- Design responsive layouts with CSS Grid and Flexbox using fluid clamp sizing rather than brittle fixed pixel widths.
- Ship zero unnecessary client-side JavaScript. Prefer native HTML elements, CSS transitions, and small focused scripts only for genuine interactivity such as theme toggles or mobile drawers.
- Keep data loaders resilient: read the OvertCMS Delivery API address from the environment, handle empty collections gracefully, and avoid build-time crashes when optional fields are blank.

## Verify every change

1. Prefer edit_file for surgical edits to existing files; use write_file when creating new pages or components or doing a full redesign.
2. Always call build_preview after editing code files so the Astro static build compiles and refreshes the live interactive preview browser beside the chat.
3. If build_preview reports a compiler, template, or TypeScript error, read the error output, fix the root cause in the file, and call build_preview again until the build succeeds before replying.`,
};
