/** Headless Forms on OvertCMS Core: create_form first, compose CoreForm.astro, progressive HTML/JSON, validation, and anti-spam. */
import type { Skill } from "./index";

export const headlessForms: Skill = {
  id: "headless-forms",
  title: "Headless forms and validation",
  summary: "Use when building contact, demo, waitlist, RSVP, survey or multi-step forms.",
  body: `Every visitor form on a static site is backed by an OvertCMS Core Headless Form bucket. Your Astro code owns markup, layout, client validation, and multi-step UX; Core owns storage, anti-spam, rate limits, inbox triage, webhooks, notifications, and exports.

## Core-first workflow
1. Call list_forms first to see whether a matching form bucket already exists.
2. If none exists, call create_form BEFORE writing frontend markup. Pick a clean slug (contact, waitlist, demo-request, newsletter, rsvp), declare fields with accurate types, mark required ONLY on fields shown on every path through the form, set a clear successMessage, and set redirectUrl to "/thanks" (or a dedicated confirmation page) by default so non-JS form posts land on a real page instead of raw JSON.
3. Call get_form when wiring or updating an existing form.
4. Never model visitor submissions as a CMS collection, and never ship a fake form that only toggles local JS state without posting to Core.

## Compose CoreForm.astro (in the blank starter)
If the codebase has no src/components/CoreForm.astro (Ledger, Dock, older sites), write one first from get_form's wiring: the submit address is the site's Delivery URL + /forms/{slug}/submissions (add ?site= for a non-default site), with /__site-draft/{secret}/ replaced by /__site-delivery/ for the local preview, plus a thanks page.
Prefer composing src/components/CoreForm.astro over hand-rolling fetch boilerplate. CoreForm.astro automatically wires formSubmitUrl(slug), the off-screen honeypot (_gotcha), _submitToken fetch when fetchToken={true} (required whenever minSubmitMs > 0), Idempotency-Key retries, double-submit guards, 422 field error mapping with aria-invalid/aria-describedby, 429 Retry-After messages, focused role="status" confirmations, and disabling hidden conditional fieldsets:

\`\`\`astro
---
import CoreForm from "../components/CoreForm.astro";
---
<CoreForm slug="contact" submitLabel="Send enquiry" fetchToken={true} redirectUrl="/thanks">
  <div class="field">
    <label for="contact-name">Name</label>
    <input id="contact-name" name="name" type="text" required autocomplete="name" />
  </div>
  <div class="field">
    <label for="contact-email">Work email</label>
    <input id="contact-email" name="email" type="email" required autocomplete="email" inputmode="email" />
  </div>
  <div class="field">
    <label for="contact-message">How can we help?</label>
    <textarea id="contact-message" name="message" rows="4" required></textarea>
  </div>
</CoreForm>
\`\`\`

- Always use _submitToken (never invent custom token names) when minSubmitMs > 0; note plainly that forms requiring a time-trap token need JavaScript enabled.
- Never embed private API keys or CAPTCHA secret keys in Astro code. If a form uses Turnstile, hCaptcha, or reCAPTCHA, render only the public captchaSiteKey widget and remind the person to save the secret in Form Settings.
- For multi-step or conditional forms, wrap conditional branches in <fieldset data-conditional hidden> so CoreForm.astro disables hidden inputs before submit and only visible answers are sent.

## Updating and verifying forms
1. Use update_form to add fields or adjust anti-spam/status (remember fields replaces the full list, so call get_form first).
2. After wiring a form in Astro, call review_page to verify visible labels, keyboard focus order, contrast, and zero horizontal overflow on Desktop and Mobile, and run build_preview before finishing (accessibility).

## Never
- Store visitor submissions in a content model, hardcode http://127.0.0.1 in a form action, use placeholder-only inputs without labels, or label submit buttons with a bare "Submit" (conversion-and-trust).`,
};
