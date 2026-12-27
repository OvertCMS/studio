/** Motion and interaction: starter motion kit, scroll choreography, spring physics, view transitions, and reduced-motion safety. */
import type { Skill } from "./index";

export const motionAndInteraction: Skill = {
  id: "motion-and-interaction",
  title: "Motion and interaction",
  summary: "Use when asked for animation, effects, hover, scroll or video.",
  body: `Motion explains a change, gives tactile feedback, or guides attention; it is never random decoration. Know when to use no motion at all: reference docs, legal pages, dense tables, and calm editorial prose often read better with zero entrance animation. With the Astro codebase attached, use the blank starter motion kit in src/styles/motion.css and src/scripts/motion.ts, or edit CSS directly with edit_file and write_file. On a headless site without code access, use only the motion switches the schema exposes and note what the frontend must implement.

## Principles (to design, judge and tune)
- Purpose first: every motion answers "what changed?" or "look here". If it answers neither, leave it out.
- Durations: 150 to 300ms for feedback (hover, press, open, toggle); 400 to 650ms for entrances and scroll reveals; longer only for calm ambient loops or marquees that pause on hover and focus.
- Easing: ease-out to enter (fast start, soft landing), ease-in to exit, ease-in-out for movement across the screen; linear only for continuous loops like marquees.
- Stagger list items or cards by 40 to 60ms and keep the whole entrance sequence under 650ms.
- One focal motion per view, and one signature scroll moment per page. Animate roughly one third to one half of sections on a page; never stamp the exact same entrance reveal onto every section.
- prefers-reduced-motion: disable transforms, reveals, marquees, and view transitions when reduced motion is requested.
- Animate GPU-composited properties only: transform, opacity, and clip-path. Never animate width, height, top, left, or margin, and never use transition: all (web-performance).
- Autoplaying video: muted, looping, under 10 seconds, with a crisp poster image, never the only carrier of essential information.

## Starter motion kit (templates/blank)
The blank starter ships src/styles/motion.css and src/scripts/motion.ts in Base.astro with zero npm dependencies, automatic reduced-motion no-op, and a zero-JS fallback gated behind html[data-motion="ready"].
- Restrained reveals: data-reveal="up | fade | clip | scale" and data-reveal="stagger" driven by IntersectionObserver with a separate data-reveal-state="in" marker so data-reveal is never overwritten.
- Hero protection: never put data-reveal on the hero or above-the-fold LCP elements, and never nest data-reveal inside data-reveal.
- Scroll choreography with data-scroll (pick at most one signature moment per page):
  - steps: sticky [data-scroll-stage] and [data-step-panel] synced to scrolling [data-scroll-step] prose; stacks cleanly on mobile.
  - pan: desktop pinned [data-scroll-pin] and [data-scroll-track] driven by vertical scroll, falling back to native horizontal scroll-snap on mobile.
  - stack: sticky cards with subtle scale-back depth as later cards overlap.
  - grow or open: inset rounded media frame expanding smoothly to full bleed on scroll.
  - gap: split headline [data-gap-left] and [data-gap-right] parting around a centered [data-gap-media] visual.
  - scrub: exposes normalized scroll progress --m-p from 0 to 1 for custom CSS scroll transforms.
  - draw: inline SVG stroke drawing on scroll with pathLength="1".
  - drift or parallax: bounded media drift inside overflow-hidden frames.
  - marquee: continuous horizontal ticker on [data-marquee-track] that pauses on hover and focus-within.
- Micro-interactions: .m-roll on buttons or nav links with data-label="Text" and a child span for label roll; data-count on real numeric metrics (never years like 2026 or currency prices); cross-document @view-transition; smooth eased anchor scrolling.

\`\`\`css
@media (prefers-reduced-motion: no-preference) {
  :root {
    --spring: linear(0, .32 12%, .78 28%, 1.03 46%, 1.01 62%, .998 80%, 1);
  }
  .button { transition: transform 280ms var(--spring); }
  .button:active { transform: scale(.98); transition-duration: 80ms; }
}
dialog { opacity: 0; transition: opacity 180ms, overlay 180ms allow-discrete, display 180ms allow-discrete; }
dialog[open] { opacity: 1; }
@starting-style { dialog[open] { opacity: 0; } }
\`\`\`

## Content-level motion switches in Core
- Inspect get_schema and get_singleton on settings to see whether the site exposes motion switches (autoplay booleans, animation selects, or video fields), and update them with update_singleton_draft, update_block, or update_entry_draft.

## Verify
- After CSS or script motion edits, call review_page to confirm desktop and mobile layout, zero elements stuck at opacity zero, and reduced-motion safety, then run build_preview once major edits finish.

## Never
- Claim you added, changed, slowed or sped up an animation without actually editing the stylesheet, script, or schema field that controls it.
- Hide hero content at opacity zero, use scale(0) to hide real content, animate layout properties, or ship a heavy animation runtime.`,
};
