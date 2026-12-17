/** Proven first-page structures for common kinds of site, mapped onto whatever blocks the site has. */
import type { Skill } from "./index";

export const landingPatterns: Skill = {
  id: "landing-patterns",
  title: "Landing patterns",
  summary: "Use when planning a home or landing page, or a new site.",
  body: `Proven structures for the first page of common kinds of site. Each is a list of section jobs, top to bottom. Map each job to the closest block in this site's pages model (get_schema), skip jobs that have no block or no true content, and keep the template skill's patterns. Never add a section just to complete a pattern.

## How to use
1. Work out the kind of site and the visitor's main question from the person, the profile and the existing pages (get_entry).
2. Pick a pattern and map each job to a block type. Build in one pass with create_page, or add_block and move_block on an existing page (page-composition).
3. 4 to 8 visible sections on a home page, one primary action (conversion-and-trust).

## Personal
1. Who you are: name, a one-line headline, a portrait.
2. About: 2 or 3 specific sentences in the first person, with one or two links.
3. Now: current work, or experience rows.
4. Selected proof: 3 to 6 projects, posts or talks.
5. Contact: one sentence, one link.

## Portfolio (designer, photographer, developer)
1. Name, discipline, and one line on the kind of work and for whom.
2. Selected work first: 4 to 6 projects, strongest first, with images of the real work.
3. A short about with clients or employers named.
4. Experience or services, if the person wants work.
5. Contact, with availability if true.
- Case studies: the problem, the constraint, what was done, the result with numbers, what you'd do differently.

## Product (app, tool, physical product)
1. What it does for whom, one supporting line, the primary action, an image or a short loop of the real product.
2. Proof right under it: customers, numbers, a quote.
3. 3 benefits, each with a concrete example or screenshot, not a feature list.
4. How it works in 3 steps, only if it is a real sequence.
5. Pricing, or how to get it.
6. 4 to 6 questions buyers really ask, answered.
7. The action again, with the same label as the first.

## Agency or studio
1. What you do and for whom in one line; the action ("Start a project", "Book a call").
2. Client names (real ones only).
3. 3 or 4 case studies with results.
4. Services: 3 to 5, one sentence each on the outcome.
5. Process (if it is a real sequence) and the team, then contact with a response time.

## Blog or publication
1. The name and one line on what you write about and how often.
2. Latest or featured posts: 3 to 6, titles and dates.
3. Topics (categories) as ways in.
4. The author in 2 sentences.
5. Subscribe: the RSS feed or a newsletter address.

## Event
1. Name, date, place (or online) and the action (register, buy a ticket) on the first screen.
2. What happens and who it's for, in 2 or 3 sentences.
3. Programme or speakers, in time order.
4. Practical details: venue, access, price, what's included.
5. Questions, then the action again. When scheduling the page (schedule_entry), set unpublishAt to the day after the event so it comes down by itself, or plan a recap.

## Docs or knowledge base
1. What the product is in one line, and the fastest path ("Get started").
2. 3 to 6 ways in by task (install, configure, deploy), not by internal module.
3. Popular or recently updated pages.
4. Where to get help.
- Each docs page: one task, titled as the task ("Deploy to a VPS"), prerequisites first, then numbered steps.

## Never
- Pad a pattern with invented content: a section without true content is cut, not faked.
- Override the template's own structure: where the template skill describes how its pages are built, it wins.`,
};
