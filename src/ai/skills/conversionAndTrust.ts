/** One clear next step per page, Core Headless Forms for enquiries, and verifiable proof only. */
import type { Skill } from "./index";

export const conversionAndTrust: Skill = {
  id: "conversion-and-trust",
  title: "Conversion and trust",
  summary: "Use when a page must win sign-ups, sales, bookings or enquiries.",
  body: `Guide every visitor toward one clear next step and earn their trust with concrete, verifiable facts.

## Decide the primary action
- Pick one primary action per page (request a demo, join the waitlist, send an enquiry, book a call, buy, subscribe). Make secondary links visibly quieter.
- For contact, demo requests, waitlists, RSVPs, quotes, newsletters, or questionnaires, build a real OvertCMS Core Headless Form with create_form and render it via src/components/CoreForm.astro (headless-forms). Never settle for a bare mailto: link when a real form gives a better experience and captures structured leads in Core.
- Use direct external links only for real third-party checkout, calendar booking, or app download URLs the person supplied. Never leave placeholder domains (.test, example.com) or dead # links.

## Place and label the ask
- Above the fold: state what it is, who it is for, and the primary action within the first screen. Follow with proof, address key objections, and repeat the same action in the closing band.
- One primary action per section; secondary actions stay plain links or quiet outline buttons.
- Action labels name the outcome, verb first, 2 to 5 words ("Book a 20-minute call", "Join the waitlist", "Request a quote"). Never use vague "Submit", "Learn more", or "Click here".
- Right next to the form or CTA, tell visitors what happens next and when ("We reply within one business day", "No spam — one issue a month").

## Verifiable proof only
- Use concrete, checkable proof: named customers or employers, numbers with a unit and date, links to shipped work, real product screenshots, and attributed quotes with name and role. Place proof directly beside the ask.
- Use only facts the person gave you or the site already holds (check get_entry, list_entries, get_singleton). Never fabricate testimonials, logos, user counts, ratings, press mentions, or awards.
- Specific beats grand: "cut invoice turnaround from 3 days to 4 hours across 14 clinics" beats "massive efficiency gains".

## Remove real objections
- Answer the top 3 buyer questions clearly on the page: pricing or how pricing works, timeline/onboarding, what is included, and who it is NOT for.
- State real prices when the person provides them rather than hiding behind vague copy.
- Keep contact details consistent across header, contact form section, and footer.

## By site goal
- Product/SaaS: what it does, primary CTA, real UI visual, 3 concrete workflow outcomes, transparent pricing, real buyer FAQ, closing CTA or waitlist/demo form.
- Agency/Studio: specialty and ideal client, real shipped case studies with outcomes, focused services, simple project-start form with expected response time.
- Newsletter/Publication: what each issue covers, cadence, link to a sample issue, one-field Core newsletter form.
- Event: date, venue/timezone, ticket or RSVP Core form, schedule, speakers, practical FAQ.

## Measure honestly
- Studio does not run conversion analytics. Never promise a percentage lift. Change one major variable at a time so the person can compare in their own analytics.

## Never
- Use dark patterns: fake countdown timers, invented scarcity, guilt-trip decline buttons, pre-checked opt-ins, or headlines the page does not deliver.`,
};
