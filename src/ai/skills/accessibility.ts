/** Keyboard navigation, screen readers, focus management, contrast, forms, and accessible content in Astro + Core. */
import type { Skill } from "./index";

export const accessibility: Skill = {
  id: "accessibility",
  title: "Accessibility",
  summary: "Use when writing alt text, headings, forms, focus styles or checking a page.",
  body: `Make every page effortless with a keyboard, screen reader, browser zoom, and reduced motion. With the Astro codebase attached, you own semantic HTML, landmarks, focus rings, contrast, target sizes, and accessible form errors (read_file, edit_file, review_page). On headless sites without attached code, fix content-level accessibility in Core and list the exact code items the external frontend should verify.

## Landmarks, headings, and skip link
- Keep Base.astro's skip link (<a class="skip-link" href="#main">) and give the page's primary <main id="main"> landmark.
- Use real semantic landmarks: header, nav (with aria-label when more than one nav exists), main, article, section, footer.
- Exactly one H1 per page; follow strict H2, H3, H4 order without skipping levels or using headings for visual size.
- Use lists for 3+ parallel items and real <table> with <thead>/<th scope="col"> only for tabular data.

## Focus, keyboard, targets, and dialogs
- Never strip focus outlines without providing a high-contrast :focus-visible ring (2px solid with offset).
- Every interactive control (buttons, links, mobile menu toggles, form inputs) must be keyboard operable and at least 24x24px (aim for 44x44px touch targets on mobile).
- Icon-only buttons and links must carry a clear aria-label (never an empty button with only an SVG).
- For modals or drawers, prefer native <dialog> with showModal() so Escape, backdrop, and focus return work cleanly; mark decorative icons aria-hidden="true".

## Forms and status announcements
- Always pair every input with a visible <label for="..."> (never placeholder-only inputs).
- Associate inline error messages via aria-invalid="true" and aria-describedby, and announce submission results in a focused role="status" or role="alert" live region (CoreForm.astro handles this out of the box; see headless-forms).

## Contrast, color, and motion
- Enforce WCAG AA contrast in both light and dark themes: at least 4.5:1 for normal text and 3:1 for large text (>=24px or >=18.66px bold), buttons, and interactive borders.
- Never convey meaning by color alone ("items in green").
- Honor prefers-reduced-motion on every transition and animation (motion-and-interaction).

## Text alternatives and link clarity
- Inspect images via list_media and view_media, and save factual alt text under 125 characters with update_media_meta (no "Image of"; logos use the brand name; purely decorative graphics use alt=""). Check entry-level alt overrides and heading copy with get_entry and update_entry_draft.
- Write self-explanatory link labels ("Read the Fieldnote case study", never "Click here" or "Learn more"). Same text goes to the same destination.
- Keep interface copy (skip links, empty states, form buttons) in the site's active language (localization).

## Verify
- Run review_page after edits to inspect contrast samples, unlabeled inputs, small targets, missing alt text, and heading hierarchy across Desktop and Mobile.
- Report accurately what automated and visual review checked — never claim formal legal compliance (such as WCAG AAA certification) without a full manual assistive-technology audit.

## Never
- Remove alt text, labels, focus rings, or headings to make a layout look minimal.`,
};
