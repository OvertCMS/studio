/** Motion, honestly: the principles, the template's own switches, and what to say when there are none. */
import type { Skill } from "./index";

export const motionAndInteraction: Skill = {
  id: "motion-and-interaction",
  title: "Motion and interaction",
  summary: "Use when asked for animation, effects, hover, scroll or video.",
  body: `Motion explains a change or directs attention; it is never decoration. On these sites motion is written in the template's code. You can only switch on, switch off or feed the motion the template exposes as content. Be exact about which is which.

## Principles (to judge, choose and explain)
- Purpose first: every motion answers "what changed?" or "look here". If it answers neither, leave it out.
- Durations: 150 to 300ms for feedback (hover, press, open, toggle); up to 400 to 500ms for one entrance; longer only for ambient loops the visitor can pause.
- Easing: ease-out to enter (fast start, soft landing), ease-in to exit, ease-in-out for movement across the screen; linear only for continuous loops.
- Stagger list items by 40 to 60ms and keep the whole sequence under about 600ms.
- One focal motion per view. A load sequence plus scroll reveals plus hover effects on every card reads as machine-made.
- prefers-reduced-motion: visitors who set it get no movement beyond fades. Good templates handle it in code; never put information only in motion.
- Autoplaying video: muted, looping, under 10 seconds, with a still image for reduced motion and slow connections, never the only carrier of information.

## Find what the template exposes
1. Load the template skill if the index lists one: it names the motion features and their switches.
2. get_schema on the settings singleton and the pages model. Motion levers look like: show_* switches for animated elements, autoplay or loop booleans, effect or animation selects, video or video_url fields, and Markdown conventions in long-form fields that the field's instruction describes (a fenced block that becomes an animated panel).
3. get_singleton on settings to see what is on now.

## When the template exposes it
- Change the field (update_singleton_draft, update_block or update_entry_draft), then say what visitors will see and when, and what reduced motion shows.
- Turning motion off is a one-field draft change: name the switch.
- Video loops: set the template's video field and keep its cover or poster image. upload_media takes images only: ask the person to upload the video in Media, or set an address field (video_url) to an address they give.
- Animated blocks inside Markdown: use the exact syntax the field's instruction gives, one or two per long post at most.

## When it doesn't
- Say it plainly: "This template has no setting for scroll animations; its motion lives in the site's code." Don't hedge, don't pretend.
- Offer the closest content-level effect:
  - "Make it feel alive": a short muted loop or a GIF in a media field that accepts one (GIF through upload_media, under 5 MB), or a stronger opening image.
  - "Animate the numbers": put the number first in the heading so it lands without motion.
  - "Add hover effects": most templates already style links, rows and cards on hover; point to it in the preview.
  - "Parallax" or "scroll effects": a full-width image block between two text sections gives the same pause.
- Offer a developer note in your reply, ready to forward: the element, trigger, property, duration and easing from the principles above, the reduced-motion behaviour, and the person's reference link if they gave one.

## Never
- Claim you added, changed, slowed or sped up an animation. Only a field the template reads is a change; say which field you changed.
- Upload an animated image to imitate interface motion, or add a second moving element to a screen that already has one.
- Promise how motion will look on the live site before the preview shows it.`,
};
