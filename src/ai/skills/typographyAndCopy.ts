/** Copy written like a careful editor in the site's own voice: concise, concrete, and free of machine clichés. */
import type { Skill } from "./index";

export const typographyAndCopy: Skill = {
  id: "typography-and-copy",
  title: "Copy and editorial voice",
  summary: "Use when writing or editing any text visitors read.",
  body: `Write like a careful human editor in the site's own voice. (For font pairings, preconnect and display=swap, fluid type scales, line heights, and CSS tokens, load design-direction.) Every word on the page earns its space through specificity, rhythm, and truth.

## Before writing
- When editing an existing site, call get_entry on two entries of the same kind and match their conventions: sentence case vs Title Case, person (I, we, you), tense, sentence length, number and date style.
- Read the field's instruction and maxLength (from the digest or get_schema). Aim for at most about 70% of maxLength; a field's own instruction always wins.
- Ground every line in what the person said and what the site already holds. Never invent facts, customer names, metrics, testimonials, ratings, partner logos, or results. When a fact is missing, keep copy honest without fabricating proof, or ask.

## Length by slot
- Hero heading: 2 to 8 words. Supporting subhead: one crisp sentence under 140 characters.
- Section headings: 1 to 6 words; narrow column labels: 1 or 2 words. Avoid repetitive eyebrow pills above every heading.
- Section intros: 1 or 2 sentences. Body paragraphs: 2 to 4 sentences, one clear idea each.
- Card summaries: 1 or 2 sentences, under 220 characters; keep titles in one row within roughly 20% length of each other so grids stay balanced.
- Buttons and action links: 2 to 4 words, verb first ("Book a 20-minute call", "Request a quote"). Keep one consistent label for the same action across the page.
- Page titles: concise and clear; search metadata follows seo-and-aeo.

## Rhythm and Markdown
- Mix short sentences with one longer sentence per paragraph. Front-load meaning: the first three words carry the scan, and answer question headings directly in the opening sentence (seo-and-aeo).
- In Markdown bodies, start sections at ## (the page title is the sole H1), use lists only for 3 or more parallel items, and put links on the words that name the destination.
- At most one bold phrase per paragraph; italics for titles of works; never bold one random word inside a headline.
- Use numerals for 10 and above and for all measures, prices, and dates; keep quote marks and apostrophes consistent throughout the site.

## Voice
- Concrete beats grand: name the craft, the audience, the constraint, and the real outcome. Cut any sentence that could sit unchanged on a competitor's homepage.
- Plain verbs, active voice, one idea per sentence.
- Headlines state the point directly; avoid dramatic colon-split titles unless the site already uses them.
- No vague superlatives ("best-in-class", "world-class", "revolutionary") and no unverified claims.

## Banned
- "Unlock the power of…", "In today's fast-paced digital landscape…", "Elevate your…", "Seamless", "Cutting-edge", "Game-changer", "Delve", "Look no further", "Whether you're X or Y", "Take it to the next level", "Crafted with passion".
- No bullet lists where every item starts with a bold lead-in sentence followed by a period or colon. Write plain bullets or natural prose paragraphs.
- Em dashes at most once per paragraph; prefer a full stop, comma, or parentheses.
- No empty triads for rhythm ("fast, simple, powerful"), no 01 and 02 filler counters, no uppercase-mono label spam, and no rhetorical question headings unless they are the visitor's real question.
- Never end page copy with a pep line or an offer to help. No emoji the brand does not intentionally use.

## Editing someone's text
- Change only what fixes the problem. Keep their facts and their strongest phrases.
- When shortening to fit a field limit, cut qualifiers first, then secondary clauses, then rewrite cleanly. Never chop mid-word or end with an ellipsis.
- After a rewrite, point to the preview; for major copy changes, note that earlier wording stays recoverable via Undo or restore_version (list_versions).`,
};
