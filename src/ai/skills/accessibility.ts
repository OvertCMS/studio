/** Pages that work with a keyboard, a screen reader, zoom and reduced motion: the content's share of it. */
import type { Skill } from "./index";

export const accessibility: Skill = {
  id: "accessibility",
  title: "Accessibility",
  summary: "Use when writing alt text, headings or links, or checking a page.",
  body: `Make every page usable with a keyboard, a screen reader, zoom and reduced motion. Own both semantic markup and contrast in the Astro codebase (when attached, via read_file, edit_file, and build_preview) and accessible editorial content in Core (alt text, headings, labels, and link clarity).

## Text alternatives
- Every meaningful image has alt text: what it shows and why, under 125 characters, no "Image of". Logos: the organisation's name. Decorative images: empty alt only where the field allows (imagery-and-media).
- Information never lives only in an image, a video or an animation: say it in text nearby.
- Videos with speech need captions or a transcript in the text; muted loops carry nothing essential.
- Icon-only buttons and links (dock items, social links) need their label field filled: it's what screen readers announce.

## Structure
- One top heading per page: the page or post title in most templates. In Markdown bodies, sections start at ##, then ###; never skip a level, never use a heading for size.
- Block headings run in order down the page. Don't drop a section's heading when the section changes topic, unless the template's design has no labels.
- Lists for 3 or more parallel items; tables only for tabular data, with a header row.
- Emoji never replace words, and a heading has one at most: screen readers read their names aloud ("waving hand").

## Links and actions
- Link text names the destination or the action and makes sense alone ("Read the Fieldnote case study"). Never "click here", "read more" or a bare URL.
- Same text, same destination: two links with one label go to one place.
- mailto: links name the action ("Email Theo"), not just the address.
- Say when a link downloads a file or leaves the site, if the template doesn't show it.

## Language and reading
- Plain words, sentences under 25 words, a term defined the first time it appears.
- Dates that can't be misread (14 January 2026), or the site's date setting.
- Interface words (skip link, "Present", tooltips, empty states) usually live in a labels object in settings: keep them filled, short and in the site's language.
- When the site's language changes, the interface words change with it (localization).

## Colour, contrast and motion
- Enforce strong color contrast: at least 4.5:1 for normal text and 3:1 for large text, buttons, and borders. When the Astro codebase is attached, fix contrast or focus-ring issues directly in CSS with edit_file and verify via build_preview. On headless sites, adjust exposed theme options or note the exact contrast target.
- Never carry meaning by colour alone in content ("the items in green").
- Pair every animation with prefers-reduced-motion support and never rely on motion alone to convey information (motion-and-interaction).

## Checking a page
1. get_entry the page; walk its blocks in order. list_media for the default alt of images it uses.
2. Note: missing or weak alt, skipped heading levels, vague or duplicate link text, empty labels, colour-only meaning, text inside images, sample text left in place.
3. Fix what content can fix, as drafts, in one turn. Report the rest as developer notes, worst first, one line each.

## Never
- Claim a page is accessible or compliant: you checked the content, not the code.
- Remove alt text, labels or headings to make a design look cleaner.`,
};
