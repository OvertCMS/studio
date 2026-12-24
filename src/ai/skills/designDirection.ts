/** Design direction: concept-first visual systems, OKLCH color roles, fluid typography, layout rhythm, and anti-cliché craft. */
import type { Skill } from "./index";

export const designDirection: Skill = {
  id: "design-direction",
  title: "Design direction and visual system",
  summary: "Use when designing a site, choosing layout, color, typography, spacing or hierarchy.",
  body: `Design every site around one clear visual concept drawn from its real subject, not from generic web trends. With the Astro codebase attached, you own the full visual system in CSS tokens, layouts, and components (read_file, edit_file, write_file, review_page). On a headless site without attached code, shape hierarchy through content length, block order, and exposed theme switches.

## Decide before you code
Write these five lines for yourself before writing CSS or Astro markup, then build strictly to them:
1. Subject: what is specific to this business, place, product or craft?
2. Reader: who arrives, and what must they believe within five seconds?
3. Concept: one visual idea taken from the subject, not from web fashion.
4. System: one type pairing, one neutral ramp, one accent, one corner radius rule, one line style.
5. Signature: the single element people will remember. Everything else stays quiet.

Test the concept: if the page would still work with a competitor's name on it, choose again.

## Layout and spacing
- Use a 12-column grid with one deliberate break so the page feels composed, not boxed.
- Vary section height, column count, and visual density down the page. Never repeat the same section layout back to back.
- Keep body prose 60 to 72 characters wide (about 65ch). Generous vertical breathing room separates sections; tight spacing groups related items.
- Spend boldness once per screen: one focal point (headline, figure, product visual or action) leads, and surrounding surfaces stay calm.

## Typography scale and pairing
- Use at most two font families and four weights total. Load web fonts with preconnect and display=swap, or pair expressive system/variable fonts cleanly.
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

- Keep the accent below about 10% of any viewport so primary calls to action read instantly.
- Support both light and dark appearance cleanly when appropriate and verify contrast (at least 4.5:1 for normal text, 3:1 for large text and UI controls) in both themes (accessibility).

## When you have no images
- Build with bold typography, hairline rules, editorial index rows, structured tables, real UI diagrams or crisp subject-specific inline SVG.
- Never drop in empty gray placeholder rectangles, generic stock-style abstract blobs, or fake unverified photos (imagery-and-media).

## Default to leaving out
- Gradient text, glowing ambient blobs, frosted glass cards over busy backgrounds, pill eyebrows above every heading, three equal icon cards repeated down the page, invented statistics, emoji used as icons, a border plus drop shadow on every box, and centered text everywhere.

## Verify every design pass
1. Inspect existing tokens and layouts with list_files and read_file (and check available CMS fields with get_schema or get_entry) before editing so tokens and content stay unified.
2. When the person shares a reference link or screenshot, study its proportions, whitespace, palette and contrast (web_fetch or attached pixels) and translate the craft to their own brand without copying verbatim text.
3. After visual edits, call review_page to inspect Desktop and Mobile (390px) screenshots, contrast, horizontal overflow, and above-the-fold composition before finishing.`,
};
