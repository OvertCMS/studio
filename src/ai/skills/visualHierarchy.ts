/** Contrast, density and consistency, made with content because the design itself lives in code. */
import type { Skill } from "./index";

export const visualHierarchy: Skill = {
  id: "visual-hierarchy",
  title: "Visual hierarchy",
  summary: "Use when a page looks flat, busy or inconsistent, or for theme changes.",
  body: `Make the order of importance obvious on every screen and keep the site consistent, with the levers you have: block choice, order, content length, Markdown emphasis and the options the schema exposes. Colours, type scale and spacing live in the template's code; you cannot write CSS.

## Read first
- get_singleton on the settings singleton: theme options (theme_default and similar), show_* switches, style selects.
- get_schema on the pages model: each block's display options (date styles, meta styles, shapes, show, limit).
- The template skill, if the index lists one: it names the design's memorable element. Protect it.

## Contrast through content
- Length is size. A 3-word heading reads as a headline; a 12-word one reads as a sentence. Keep headings at 2 to 7 words and intros at 1 or 2 sentences, so the template's large type stays large.
- One focal point per screen: the opener or the first section. After a loud section (badge, big heading, intro), follow with a quiet one (plain heading or none).
- Badges and small labels only where the template's own pattern uses them, never on every section: a label above every heading is noise.
- Emphasis: at most one bold phrase per paragraph, none in headings, no ALL CAPS unless the site's labels already use it. Never accent a single word of a headline.

## Spacing and density by block choice
- Spacing values are fixed. You control density: an airy block (text, image, contact) between two dense ones (lists, grids, rows) gives the page air.
- A crowded section: cut items with limit, shorten copy, or move detail to its own page. Never squeeze.
- Empty optional fields are whitespace by design; don't fill them to make a block look richer.
- Grids hold 3, 4 or 6 items; photo grids 6 or 9. Items in one list stay within ±20% of each other's length, so rows and cards align.

## Consistency
- Same job, same block, same options, site-wide: if Projects uses badge, heading and intro on one page, use that pattern on every page that shows projects.
- Same case and voice in every slot of one kind (all section headings sentence case, or all lowercase, as the site does).
- One date style across blocks unless a page has a reason; one image treatment per collection (all screenshots or all photos, one ratio).
- One name for one thing: menu label, page title and heading agree.

## Theme options
- Change themes only through fields the schema exposes (for example theme_default light, dark or system; show_theme_toggle). Then say what visitors see: "first visit in dark; the switch stays".
- Asked for a colour, font, size, radius, shadow or spacing the schema doesn't expose: say plainly it lives in the template's code. Offer the closest content lever (a stronger image, a shorter heading, a different block, a theme option) and a short developer note: the element, the change, the reason.

## Spend boldness once
- One memorable element per page: a striking photo, a big greeting, a live demo. Everything around it stays quiet.
- "Make it pop": strengthen that one element (a better image, a shorter, sharper heading, a higher position) instead of making everything louder.
- Avoid the generic tells: identical sections back to back, numbered markers on content that isn't a sequence, the same badge on every card.

## Check
- Read the page back with get_entry and scan heading lengths, badge count, block order and repeated types together before you reply.`,
};
