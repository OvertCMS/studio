/** Motion and interaction: physical timing, scroll reveals, hover craft, and reduced-motion discipline. */
import type { Skill } from "./index";

export const motionAndInteraction: Skill = {
  id: "motion-and-interaction",
  title: "Motion and interaction",
  summary: "Use when asked for animation, effects, hover, scroll or video.",
  body: `Motion explains a change, creates tactile responsiveness, or directs attention; it is never random decoration. When the site's Astro codebase is attached, you can build and tune real CSS animations, transitions, hover states, and lightweight scroll reveals directly with edit_file, write_file, and build_preview. When working purely through CMS fields on a headless site, stick to the motion switches the schema exposes.

## Principles (to design, judge and tune)
- Purpose first: every motion answers "what changed?" or "look here". If it answers neither, leave it out.
- Durations: 150 to 300ms for feedback (hover, press, open, toggle); 400 to 650ms for entrances and scroll reveals; longer only for calm ambient loops or marquees that pause on hover.
- Easing: ease-out to enter (fast start, soft landing), ease-in to exit, ease-in-out for movement across the screen; linear only for continuous loops like marquees.
- Stagger list items or bento cards by 40 to 60ms and keep the whole entrance sequence under about 650ms so the page feels crisp, never sluggish.
- One focal motion per view. A load sequence plus aggressive bounces plus spinning badges on every card reads as noisy and cheap.
- prefers-reduced-motion: always add a reduced-motion media query that disables transforms and transitions and renders elements immediately visible. Never hide critical information behind motion.
- Animate GPU-friendly properties only: transform, opacity, and clip-path. Avoid animating layout properties like width, height, top, or margin.
- Autoplaying video: muted, looping, under 10 seconds, with a crisp poster image for reduced motion and slow connections, never the only carrier of information.

## Building motion in an attached Astro codebase
1. Call list_files and read_file on the site's global stylesheet and layout first so new motion matches the existing visual language.
2. Scroll reveals: mark sections or grid items with a data-reveal attribute, start them with opacity zero and a subtle 16 to 24px vertical translate, and toggle a revealed state via a tiny IntersectionObserver script (unobserving after entry so elements never flicker).
3. Hover and press craft: subtle border-color shifts, 2 to 4px lift on interactive cards, crisp arrow nudges on links, and smooth image scale inside overflow-hidden frames.
4. Continuous tickers and marquees: duplicate the track inside an overflow-hidden strip, animate translateX linearly, and pause on hover and focus-within.
5. Sticky navigation: transition background blur and hairline border smoothly once scrolled past the hero.
6. After editing styles or scripts with edit_file or write_file, always call build_preview so the person sees the live motion immediately.

## Content-level motion switches in Core
1. Call get_schema and get_singleton on settings to see whether the site exposes motion levers (show switches, autoplay booleans, animation selects, or video fields).
2. Update exposed fields via update_singleton_draft, update_block, or update_entry_draft when toggling built-in switches.
3. Video loops: set the video field and keep a strong cover image. Remember upload_media handles images; for video files ask the person to upload in Media or provide a hosted URL.

## When editing a headless site without code access
- Say plainly that custom scroll or hover animations live in their external frontend codebase, adjust any exposed schema switches, and offer a concise implementation note covering trigger, property, duration, easing, and reduced-motion behavior.

## Never
- Claim you added, changed, slowed or sped up an animation without actually editing the stylesheet, script, or schema field that controls it.
- Block first paint by leaving content stuck at opacity zero if JavaScript is slow or disabled; pair reveals cleanly and test with build_preview.
- Promise how motion will look on the live site before verifying it in build_preview.`,
};
