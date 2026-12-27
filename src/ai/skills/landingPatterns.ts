/** Landing page architectures and visual concepts tailored to the business, never cookie-cutter templates. */
import type { Skill } from "./index";

export const landingPatterns: Skill = {
  id: "landing-patterns",
  title: "Landing patterns",
  summary: "Use when planning a home or landing page, or a new site.",
  body: `Choose a landing structure and visual concept tailored to the real subject. On the blank starter (or whenever redesigning with Astro code attached), you own the visual concept, layout architecture, and CMS models (design-direction, astro-static-site). On an existing branded template (like Ledger or Dock), respect its established layout language unless the person asks for a redesign.

## Start with the concept, not a wireframed menu
1. Check Core status and existing entries (get_schema, list_entries) to see what real content exists, and read docs/DESIGN.md if present.
2. Decide the 5-line design direction (subject, reader, visual concept, token system, single signature element) and record it in docs/DESIGN.md before picking section order.
3. Keep home pages to 4 to 8 purposeful sections with varied density, asymmetric editorial splits, tactile showcases, one primary action, and one signature scroll moment (page-composition, motion-and-interaction). Cut any section that has no real content rather than padding with filler.

## Personal / Independent
- Visual concept: editorial ledger, studio index, or quiet specimen page led by strong type and real work.
- Flow: name + one-line point of view -> 2 to 3 crisp sentences of bio -> current work/experience rows -> 3 to 6 real shipped projects or essays -> direct contact or Core enquiry form.

## Portfolio (designer, architect, photographer, engineer)
- Visual concept: gallery or monograph — generous whitespace, sharp proportions, zero decorative chrome competing with the work.
- Flow: name + discipline + who you work with -> strongest 4 to 6 projects immediately visible with real media -> concise studio bio with real clients -> selected services/availability -> Core project-enquiry form.

## SaaS / Developer Tool / Product
- Visual concept: tactile product showcase or technical specimen — real interface diagrams, crisp tables, monospace metrics, high-contrast hierarchy (avoid generic glowing purple cards).
- Flow: clear value prop + who it is for + primary CTA + real product visual -> concrete proof -> 3 workflow outcomes (not abstract feature buzzwords) -> concise how-it-works or architecture diagram -> transparent pricing -> 4 to 6 real buyer FAQs -> closing CTA or Core demo/waitlist form (headless-forms).

## Agency / Consultancy / Local Business
- Visual concept: tailored to the craft (architectural grid for a studio, warm editorial print for hospitality or craft, high-trust precision for legal/medical/advisory).
- Flow: specialty + ideal client + primary CTA -> real client proof or credentials -> 3 to 4 case studies with specific outcomes -> focused services -> team/process -> Core enquiry/booking form with clear response time.

## Editorial / Blog / Publication
- Visual concept: readable typography-first masthead with generous measure (65ch) and disciplined category taxonomy.
- Flow: publication name + editorial premise -> featured essay + recent index rows with dates and reading context -> topic links -> concise author/editor note -> Core newsletter form + RSS link.

## Event / Launch
- Visual concept: poster-grade typographic hierarchy with date, place, and registration unmistakable above the fold.
- Flow: event name + date/venue + RSVP/ticket CTA -> what happens and who attends -> chronological schedule/speakers -> practical details & FAQ -> registration Core form (and schedule_entry with unpublishAt if temporary).

## Never
- Pad a landing page with eyebrow pill spam, repeated 3-icon card trios, 01 and 02 filler counters, uppercase-mono label spam, gradient text, ambient glow blobs, default purple or indigo AI palettes, invented testimonials, fake partner logos, or fabricated statistics.`,
};
