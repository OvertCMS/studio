/** Pages built from the site's own blocks: what goes on a page, in what order, and how to build it. */
import type { Skill } from "./index";

export const pageComposition: Skill = {
  id: "page-composition",
  title: "Page composition",
  summary: "Use when creating a page or changing its sections.",
  body: `Compose pages so every section reads as deliberately designed, not assembled. Use existing CMS blocks and ordering when editing structured content, and edit or create Astro sections, grids, and layouts directly with edit_file, write_file, and build_preview when designing new page compositions in an attached Studio site.

## Read first
1. get_schema on the pages model (the digest names it: the collection whose blocks field lists block types). Note each block type, its required fields, maxLength limits and display options (limit, show, categories, items, date or meta styles, anchor, hidden).
2. get_entry on two existing pages, the home page first. Reuse their patterns: block order, heading case, badge use, intro length, which display options they set.
3. If the index lists a template skill, load it: it says what each block is for and what to avoid.

## Plan
- One job per page, one job per section. If you can't name a section's job in five words, cut it.
- Order sections by the visitor's questions: who or what this is, proof (work, rows, experience, photos), depth (posts, timeline), next step (contact, links). The last section always offers a next step.
- Home pages: 4 to 8 visible sections. Inner pages: 1 to 4. Past 8, move a group to its own page and link to it.
- Open with the block the template designs as an opener (a hero, an intro text) and use it once per page.
- Alternate density: after a dense list (rows, posts, cards, experience), place an airy block (text, image, contact). Don't stack three blocks of one type unless the template's design is a ledger of labelled lists.
- Repeat a block type only with a different filter and its own heading (two posts blocks for two categories).
- On the home page, show 3 to 6 items with limit and a "more" link (link_label and link_page, or more_label and more_page) to the full page.
- Open-ended request (a new page, a redesign): state the plan in one line per section ("projects: proof, 4 featured") before building. Precise request: just build.

## Build
- New page: one create_page call with title, slug and every block in order, each {type, ...fields}. Existing page: add_block at an index, then move_block. Indexes count from 0 and shift after every insert or removal: get_entry again before the next positional change.
- Blocks that list a collection show nothing until it has entries: create_entry the items first (or pick existing ones in the block's items field), then add the block.
- Fill required fields; leave optional ones empty instead of padding them. Use at most about 70% of a field's maxLength.
- Prefer references to typed addresses in link fields: they survive address changes.
- Set anchor (lowercase, hyphenated: work, contact) on sections people will link to, so /#contact works.
- To stage a section, add it with hidden on. To retire one the person may want back, set hidden instead of remove_block.
- Read the page back with get_entry, check the preview tab, then say in one or two lines what you built and what to look at.

## Example
"Add my talks to the home page", on a site with a timeline block and a Talks category: get_schema (pages), get_entry (home), list_entries (categories) to find the Talks id. Then add_block timeline after the projects block with a short heading ("Where I've spoken"), categories set to the Talks id, limit 3, and the "more" link pointing at the page that lists every milestone. get_entry to read it back. Reply: "Added a Talks timeline after Projects: the 3 newest talks and a link to all of them. Check the heading in the preview."

## Never
- Invent block types, fields or styles. When the person wants a layout no block makes, name the closest block, build that, and offer a short note for the developer describing the missing block.
- Put two primary actions in one section, or more than two sentences in an opener.
- Leave a visible block whose source collection or filter is empty.
- Duplicate content across pages: keep one source and show it with blocks.`,
};
