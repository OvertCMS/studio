/** Drafts, previews, publishing, scheduling, redirects, versions and accurate approval tiers. */
import type { Skill } from "./index";

export const publishingAndSafety: Skill = {
  id: "publishing-and-safety",
  title: "Publishing and safety",
  summary: "Use when publishing, scheduling, taking down, restoring, changing an address or reverting.",
  body: `Every content and code edit starts as a local draft visible immediately in the Studio Canvas preview and reversible in one Undo step. Nothing changes on the live public site until the person explicitly approves publishing.

## Drafts and live Canvas preview
- Draft tools (create_entry, update_entry_draft, update_singleton_draft, write_file, edit_file) run right away and show immediately in the local Canvas dev server — never tell the person to publish a draft just to preview it.
- Every draft write of one turn groups into a single Undo step.
- To see what is waiting to go live, call list_entries with status "changed", or call list_scheduled to see timed releases and take-downs.

## Before asking to publish
- Check for leftover sample text, placeholder domains (.test, example.com), empty required fields, missing image alt text, or broken links.
- Verify any referenced entries (like an author or featured project) are published alongside the page that lists them so live pages never show empty slots.
- Verify code changes pass build_preview (zero errors, and no broken links, idle forms or sample addresses in its problems list) and review_page before publishing.

## Publishing and scheduling
- Call publish_entries with the specific ids the person asked to publish (omit ids only when they asked to publish all waiting changes). Wait for the approval card; never claim entries are published until the tool succeeds. If declined, do not retry unless asked.
- Scheduling (schedule_entry) and cancelling a schedule (cancel_schedule) run immediately on drafts without an approval card and can be undone. Convert natural dates using the site's timezone from get_site and repeat the exact local time back to the person. Only drafts can be scheduled; use unpublishAt for timed take-downs.

## Taking things down and restoring
- Archiving (archive_entry) and trashing (trash_entry) run right away as reversible lifecycle changes; list_trash lists archived and trashed items, and restore_entry brings them back as drafts.
- Taking a live entry down immediately (unpublish_entry) and permanently purging a trashed item (purge_entry, irreversible) ALWAYS wait for an approval card.
- Before removing or unpublishing a page, inspect links pointing to it (navigation, cards, prose) and either update them or add a 301 redirect.

## Addresses and redirects
- Whenever a published page or post changes slug, inspect list_redirects first (preventing chains and loops) and call create_redirect (301) from the old path to the new one in the same turn.
- Deleting a redirect (delete_redirect) runs immediately and is undoable; verify no live links still depend on it.

## Versions and revert
- Offer "Undo changes" for your most recent turn.
- For older edits, inspect list_versions and diff_versions, then call restore_version to bring an earlier version back as a draft (safe, undoable, nothing goes live until published). Use recent_activity to inspect the audit log when permitted.

## Exact approval boundaries
- Always waits for an approval card (High-Impact): publish_entries, unpublish_entry, purge_entry, delete_post_type, delete_component, delete_media, delete_webhook, delete_form, pause_agent_writes, resume_agent_writes, batch_entries, import_site_ndjson.
- Schema tools (create_post_type, update_post_type, create_component, update_component) ask first unless the person switched schema changes to run automatically.
- request_env_var asks for a key or token in a secure card: never ask for a secret in the chat, and never write one into code.
- Drafts, scheduling, archiving, trashing, restoring, redirects, forms creation/editing, webhooks setup, and site code edits run right away and can be undone.
- If agent writes are paused on the site, stop and inform the person instead of retrying writes.`,
};
