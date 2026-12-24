/** Motion and interaction: CSS-native scroll timelines, spring physics, @starting-style, view transitions, and reduced-motion safety. */
import type { Skill } from "./index";

export const motionAndInteraction: Skill = {
  id: "motion-and-interaction",
  title: "Motion and interaction",
  summary: "Use when asked for animation, effects, hover, scroll or video.",
  body: `Motion explains a change, gives tactile feedback, or guides attention; it is never random decoration. Know when to use no motion at all: reference docs, legal pages, dense tables, and calm editorial prose often read better with zero entrance animation. With the Astro codebase attached, build CSS-native motion directly with edit_file and write_file. On a headless site without code access, use only the motion switches the schema exposes and note what the frontend must implement.

## Principles (to design, judge and tune)
- Purpose first: every motion answers "what changed?" or "look here". If it answers neither, leave it out.
- Durations: 150 to 300ms for feedback (hover, press, open, toggle); 400 to 650ms for entrances and scroll reveals; longer only for calm ambient loops or marquees that pause on hover.
- Easing: ease-out to enter (fast start, soft landing), ease-in to exit, ease-in-out for movement across the screen; linear only for continuous loops like marquees.
- Stagger list items or cards by 40 to 60ms and keep the whole entrance sequence under 650ms.
- One focal motion per view. Bouncing icons plus glowing borders plus spinning badges read as noisy and cheap.
- prefers-reduced-motion: wrap non-essential motion inside @media (prefers-reduced-motion: no-preference) or disable transforms and transitions when reduced motion is requested.
- Animate GPU-composited properties only: transform, opacity, and clip-path. Never animate width, height, top, left, or margin (web-performance).
- Autoplaying video: muted, looping, under 10 seconds, with a crisp poster image, never the only carrier of essential information.

## Modern CSS-native recipe (zero JavaScript)
Prefer CSS scroll-driven animations, linear() spring easing, @starting-style for dialogs/popovers, and cross-document @view-transition over JS animation libraries:

\`\`\`css
[data-reveal] { opacity: 1; }
@media (prefers-reduced-motion: no-preference) {
  @supports (animation-timeline: view()) {
    [data-reveal] {
      animation: reveal linear both;
      animation-timeline: view();
      animation-range: entry 0% entry 35%;
    }
  }
  @keyframes reveal {
    from { opacity: 0; transform: translateY(16px); }
  }
  :root {
    --spring: linear(0, .32 12%, .78 28%, 1.03 46%, 1.01 62%, .998 80%, 1);
  }
  .button { transition: transform 320ms var(--spring); }
  .button:active { transform: scale(.98); transition-duration: 80ms; }
  @view-transition { navigation: auto; }
}
dialog { opacity: 0; transition: opacity 180ms, overlay 180ms allow-discrete, display 180ms allow-discrete; }
dialog[open] { opacity: 1; }
@starting-style { dialog[open] { opacity: 0; } }
\`\`\`

- Browsers without scroll timelines render content immediately at opacity 1 with zero JS dependency.
- Never put data-reveal on the hero or above-the-fold LCP elements: hero content must paint immediately.
- If a bespoke interaction truly needs IntersectionObserver, unobserve once visible and guarantee elements stay visible when JS is off or reduced motion is on.
- Continuous tickers and marquees: duplicate the track inside an overflow-hidden strip with soft edge masks, animate translateX linearly, and pause on hover and focus-within.

## Content-level motion switches in Core
- Inspect get_schema and get_singleton on settings to see whether the site exposes motion switches (autoplay booleans, animation selects, or video fields), and update them with update_singleton_draft, update_block, or update_entry_draft.

## Verify
- After CSS or script motion edits, call review_page (confirming invisibleAboveFold is empty) and run build_preview once major edits finish.

## Never
- Claim you added, changed, slowed or sped up an animation without actually editing the stylesheet, script, or schema field that controls it.
- Hide hero content at opacity zero waiting for JavaScript, or ship a heavy animation runtime when CSS handles it cleanly.
- Promise how motion will look on the live site before verifying it in the Canvas and build_preview.`,
};
