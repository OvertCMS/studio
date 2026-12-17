/** Typography through the text itself, and copy written like a careful editor in the site's voice. */
import type { Skill } from "./index";

export const typographyAndCopy: Skill = {
  id: "typography-and-copy",
  title: "Typography and copy",
  summary: "Use when writing or editing any text visitors read.",
  body: `Typefaces, sizes and line heights live in the template. Your typography is the text itself: its length, case, rhythm, punctuation and place. Write like a careful editor, in the site's own voice.

## Before writing
- get_entry on two entries of the same kind and match them: case (sentence case, lowercase, Title Case), person (I, we, you), tense, sentence length, emoji, how numbers and dates are written.
- Read the field's instruction and maxLength (the digest, or get_schema). Use at most about 70% of maxLength; the lengths below usually come in well under it. A field's instruction beats this skill.
- Ground every line in what the person said and what the site already says. Never invent facts, numbers, names, clients, quotes or results. A fact is missing: leave the field empty or ask.

## Length by slot
- Opener heading: 2 to 8 words. Its supporting line: one sentence, under 140 characters.
- Section headings: 1 to 6 words; labels in a narrow column: 1 or 2 words.
- Intros: 1 or 2 sentences. Body paragraphs: 2 to 4 sentences, one idea each.
- Card summaries: 1 or 2 sentences, under 220 characters; titles in one list within ±20% of each other.
- Buttons and action links: 2 to 4 words, verb first ("Book a call", "Read the case study"). One action keeps one label everywhere.
- Page titles: under 40 characters. Search titles and descriptions: see seo-and-aeo.

## Rhythm and Markdown
- Mostly short sentences, one longer one per paragraph. Front-load: the first three words carry the line.
- In long-form Markdown, sections start at ## (the page or post title is the only top heading), lists only for 3 or more parallel items, links on the words that name the destination.
- At most one bold phrase per paragraph; italics for titles of works; never bold or italicise one word of a headline.
- Numerals for 10 and above and for all measures, money and dates; ranges with an en dash (2019–2024); the site's own date format.
- Keep the site's quote marks and apostrophes; don't mix straight and curly.

## Voice
- Concrete over grand: name the thing, the number, the person, the result. Cut any sentence that would fit on any website.
- Plain verbs, active voice, one idea per sentence.
- Headlines say the point; no colon-split titles unless the site already uses them.
- No vague superlatives ("best-in-class", "world-class", "revolutionary") and no claims the site cannot back.

## Banned
- "Unlock the power of…", "In today's fast-paced digital landscape…", "Elevate your…", "Seamless", "Cutting-edge", "Game-changer", "Delve", "Look no further", "Whether you're X or Y", "Take it to the next level", "Crafted with passion".
- No bullet lists where every item starts with a bold lead-in. Use plain bullets or a short paragraph.
- Em dashes at most once per paragraph; prefer a full stop or a comma.
- No triads for rhythm's sake ("fast, simple, powerful"), no rhetorical questions as headings unless they are the visitor's real question.
- Don't end copy with a pep line or an offer to help. No emoji the site doesn't already use.

## Editing someone's text
- Change as little as fixes the problem. Keep their facts, and their words where they work.
- Shortening to fit a field: cut qualifiers first, then the second clause, then rewrite. Never cut mid-word or end with an ellipsis.
- After a rewrite, point to the preview. For a large one, say the earlier wording can be restored ("Undo changes", or restore_version with a version from list_versions).`,
};
