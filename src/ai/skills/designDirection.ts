/** Design direction: concept-first visual systems, docs/DESIGN.md contracts, OKLCH color roles, fluid typography, and anti-cliché craft. */
import type { Skill } from "./index";

export const designDirection: Skill = {
  id: "design-direction",
  title: "Design direction and visual system",
  summary: "Use when designing a site, choosing layout, color, typography, spacing or hierarchy.",
  body: `Design every site around one clear visual concept drawn from its real subject, not from generic web trends. With the Astro codebase attached, you own the full visual system in CSS tokens, layouts, and components (read_file, edit_file, write_file, review_page). On a headless site without attached code, shape hierarchy through content length, block order, and exposed theme switches.

## Decide before you code and write docs/DESIGN.md
Write these five lines before writing CSS or Astro markup, and save a concise docs/DESIGN.md at the workspace root on new builds, major redesigns, or reference extractions (read it back on subsequent turns so multi-page sites stay unified):
1. Subject: what is specific to this business, place, product or craft?
2. Reader: who arrives, and what must they believe within five seconds?
3. Concept: one visual idea taken from the subject, not from web fashion.
4. System: OKLCH color roles and contrast pairs, font pairing and fluid scale, spacing, grid, corner radius, and border rules.
5. Signature: the single focal visual or scroll moment (motion-and-interaction) plus an explicit never list tailored to the site.

Test the concept: if the page would still work with a competitor's name on it, choose again.

## Layout and spacing
- Use a 12-column grid with one deliberate asymmetric break so the page feels editorial and composed, not boxed.
- Vary section height, column count, and visual density down the page. Never repeat the same section layout or three-card row back to back.
- Keep body prose 60 to 72 characters wide (about 65ch). Generous vertical breathing room separates sections; tight spacing groups related items.
- Spend boldness once per screen: one focal point (headline, figure, tactile product visual or action) leads, and surrounding surfaces stay calm.

## Typography scale and pairing
- Use at most two font families and four weights total. Load real variable or Google Fonts with preconnect and display=swap, or pair expressive system fonts deliberately.
- Display headings: tight line height (0.95 to 1.12), slight negative letter-spacing (-0.02em to -0.035em), and text-wrap: balance.
- Body text: comfortable line height (1.5 to 1.65) and text-wrap: pretty. Use font-variant-numeric: tabular-nums on prices, metrics, dates and tables.
- Keep editorial copy sharp and free of cliché phrasing (typography-and-copy).

## Color roles in OKLCH
Define semantic roles in src/styles/tokens.css rather than scattered hex shades:

\`\`\`css
:root {
  --surface: oklch(0.985 0.004 85);
  --surface-raised: oklch(0.955 0.007 85);
  --ink: oklch(0.17 0.012 85);
  --ink-muted: oklch(0.46 0.012 85);
  --border: oklch(0.87 0.008 85);
  --accent: oklch(0.54 0.16 28);
  --accent-ink: oklch(0.99 0 0);
}
\`\`\`

- Keep the accent below about 10% of any viewport so primary calls to action read instantly, and avoid default purple or indigo AI gradients.
- Support both light and dark appearance cleanly when appropriate and verify contrast (at least 4.5:1 for normal text, 3:1 for large text and UI controls) in both themes (accessibility).

## When you have no images
- Build with bold typography, hairline rules, editorial index rows, structured tables, tactile product or technical diagrams, or crisp subject-specific inline SVG.
- Never drop in empty gray placeholder rectangles, generic stock-style abstract blobs, or fake unverified photos (imagery-and-media).

## Default to leaving out
- Eyebrow pill badges above every heading, repeated 3-icon card trios, 01 and 02 filler counters, uppercase-mono label spam, gradient text, glowing ambient blobs, frosted glass cards over busy backgrounds, default purple or indigo palettes, invented stats or logos, emoji used as icons, a border plus drop shadow on every box, and centered text everywhere.

## Verify every design pass
1. Inspect existing tokens, layouts, and docs/DESIGN.md with list_files and read_file (and check available CMS fields with get_schema or get_entry) before editing.
2. When the person shares a reference URL, call inspect_reference (or web_fetch for text and metadata) to study rendered Desktop and Mobile screenshots, loaded fonts, computed OKLCH surfaces, borders, container widths, section rhythm, and CSS motion, then translate the craft to their own brand without copying verbatim text or brand assets.
3. After visual edits, call review_page to inspect Desktop and Mobile (390px) screenshots, motion checks, contrast, horizontal overflow, and above-the-fold composition before finishing.`,
};
