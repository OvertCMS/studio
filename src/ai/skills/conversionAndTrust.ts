/** One clear next step per page, and true reasons to take it. */
import type { Skill } from "./index";

export const conversionAndTrust: Skill = {
  id: "conversion-and-trust",
  title: "Conversion and trust",
  summary: "Use when a page must win sign-ups, sales or enquiries.",
  body: `Get the visitor to take one clear next step, and give them true reasons to take it.

## Decide the goal
- One primary action per page: book a call, email, buy, sign up, download, hire, follow. Everything else is secondary and quieter.
- These sites are static, so the action is a link: mailto:, a booking or checkout address, a newsletter or contact page. Use the address the person gives. Never invent one; never leave a sample address (.test, example.com) on a page that goes live.

## Place the ask
- First screen: what it is, who it's for, the action. Then proof. Then the action again at the end, in the block the template makes for it (contact, links or a call-to-action block).
- One primary action per section; secondary actions are plain links.
- Action labels say what happens, verb first, 2 to 5 words: "Book a 20-minute call", "Email me", "Get the template". Never "Submit", "Learn more", "Click here".
- Next to the ask, say what happens next and how soon ("I reply within two days").

## Proof
- Concrete, attributable, checkable: named clients or employers, numbers with a unit and a date, links to shipped work, quotes with a name and role. Put them close to the ask.
- Only what the person gave you or the site already says. Never invent testimonials, client names or logos, ratings, user counts, awards or press.
- Specific beats big: "cut report time from a day to an hour for 12 labs" beats "massive time savings".
- Show the work: project cards, case studies, photos of the real thing, over abstract claims.
- Availability, scarcity or deadlines only when true (an availability setting, a real date).

## Remove doubt
- Answer the top 3 objections on the page, in plain words: price or how pricing works, time, what's included, who it's not for.
- State the price when the person will; "contact us for pricing" loses people who wanted a number.
- One set of contact details everywhere: profile, contact block, social links, footer words.
- Before publishing, find sample or broken links: list_entries on the collections with links, get_singleton on settings, get_entry on the page.

## By goal
- Hire me: the kind of work wanted, availability (only if true), a starting price or rate if the person will share one, response time, a direct email.
- Product: the price, the platforms, what it costs to try (free tier, trial, refund), screenshots or a short loop of the real thing.
- Newsletter: what each issue contains, how often, a link to a past issue; subscriber numbers only if real and current.
- Event: date, place, price, what's included, the deadline if there is one.
- Agency: who it's for, typical project size or starting budget, two results with numbers, how a project starts.

## Measure honestly
- Studio has no analytics. Never claim a change will lift conversions by a number. Change one thing at a time so the person can compare in their own analytics, and say what to compare.

## Never
- Dark patterns: fake urgency or countdowns, guilt-trip decline labels, hidden costs, pre-selected extras.
- Headlines the page doesn't pay off, or proof borrowed from someone else's work.`,
};
