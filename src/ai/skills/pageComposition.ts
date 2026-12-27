/** Pages built from structured sections: what goes on a page, in what order, and how to build it. */
import type { Skill } from "./index";

export const pageComposition: Skill = {
  id: "page-composition",
  title: "Page composition",
  summary: "Use when creating a page or changing its sections.",
  body: `Compose pages so every section reads as deliberately designed, not assembled. With the Astro codebase attached, you own both the Core content structure and the Astro section components (write_file, edit_file, review_page). Without attached code, work strictly through the existing CMS blocks and note any missing frontend section cleanly.

## Read first
1. Call get_schema on the pages model (if the site has one) to inspect block types, required fields, maxLength limits, and display options.
2. Call get_entry on two existing pages, the home page first, to preserve established patterns when editing an existing site.
3. If the index lists a template skill, load it; on the blank starter, read or establish docs/DESIGN.md first and design the page structure freely (design-direction).

## Plan
- One job per page, one job per section. If you cannot name a section's job in five words, cut it.
- Order sections by the visitor's questions: who or what this is, proof (real work, rows, metrics, photos), depth (details, posts, timeline, pricing, FAQ), next step (form, contact, action). The last section always offers a clear next step.
- Home pages: 4 to 8 visible sections. Inner pages: 1 to 4. Past 8, move a group to its own page and link to it.
- Open with one clear hero or opener per page. Never stack two hero sections or two primary actions in one band.
- Alternate density and rhythm: after a dense list (rows, posts, cards, table), place an airy editorial split or tactile showcase. Never repeat the exact same grid layout or three-card trio back to back.
- Keep motion restrained to roughly one third to one half of sections, with at most one signature scroll moment per page (motion-and-interaction).
- Repeat a collection block only with a distinct filter and its own heading. On the home page, show 3 to 6 featured items with a link to the full archive.
- For an open-ended redesign or new site, commit to the section plan and build it end to end in one cohesive pass instead of stopping after an outline.

## Build
- With attached Astro code: create dedicated semantic section components under src/components/ hydrated from OvertCMS Core singletons, collections, and forms via src/lib/cms.ts. When a new section needs editable CMS fields, add the component or model in Core (create_component, create_post_type) and render it in Astro in the same turn.
- With block-based CMS pages: create a new page in one create_page call with all blocks in order, or use add_block and move_block on an existing page. Indexes count from 0 and shift after every insert or removal: call get_entry again before the next positional change.
- Blocks that list a collection show nothing until entries exist: create_entry the draft items first (drafts appear right away in the local Canvas), then render or add the block.
- Fill required fields; leave optional ones empty instead of padding them. Stay within about 70% of maxLength.
- Prefer references to typed paths in link fields, and set clean lowercase hyphenated anchors (#pricing, #contact) for jump links.
- To stage a section or retire one temporarily, use a hidden toggle rather than deleting content the person may want back.

## Verify
- After content edits, read the page back with get_entry; after Astro code edits, call review_page to check Desktop and Mobile layout, contrast, and visual rhythm before replying.

## Never
- Tell the user to ask a developer for a layout or section when the site's Astro codebase is attached — build the section component and schema cleanly yourself.
- Put two primary actions in one section, spam eyebrow pills above every heading, or exceed two sentences in a hero opener.
- Leave a visible section whose source collection or filter is empty.
- Duplicate content across pages: keep one authoritative source in Core and render it where needed.`,
};
