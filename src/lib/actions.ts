/**
 * What Core's audit actions and webhook events are called in Studio: plain words ("Entry published",
 * "Signed in") in place of Core's codes ("entry.published", "auth.login.success"). One list for the
 * audit log, its filters and the webhook events, so a thing is called the same everywhere.
 */

const ACTIONS: Record<string, string> = {
  "*": "Every event",
  "org.updated": "Organization updated",
  // Signing in and security
  "auth.setup_owner": "Owner account set up",
  "auth.login.success": "Signed in",
  "auth.login.failed": "Sign-in failed",
  "auth.logout": "Signed out",
  "auth.sessions.revoked_all": "Signed out everywhere",
  "auth.session.refreshed": "Session renewed",
  "auth.session.compromised": "Session ended as unsafe",
  "auth.managed_sso_login": "Signed in with OvertCMS Cloud",
  "auth.oidc.login": "Signed in with single sign-on",
  "auth.oidc.linked": "Single sign-on linked",
  "auth.mfa.verified": "Two-step code accepted",
  "auth.mfa.failed": "Two-step code rejected",
  "auth.mfa.step_up": "Identity confirmed again",
  "auth.mfa.totp_enrolled": "Authenticator app added",
  "auth.password_changed": "Password changed",
  "auth.password_reset_requested": "Password reset requested",
  "auth.password_reset_completed": "Password reset",
  "auth.password_reset_cli": "Password reset from the server",
  "auth.webauthn.registered": "Passkey added",
  "auth.webauthn.deleted": "Passkey removed",
  // Entries
  "entry.created": "Entry created",
  "entry.updated": "Entry edited",
  "entry.saved": "Entry saved",
  "entry.published": "Entry published",
  "entry.unpublished": "Entry unpublished",
  "entry.scheduled": "Entry scheduled",
  "entry.schedule_failed": "Scheduled publish failed",
  "entry.schedule_expired": "Schedule expired",
  "entry.archived": "Entry archived",
  "entry.trashed": "Entry moved to trash",
  "entry.restored": "Entry restored",
  "entry.purged": "Entry deleted for good",
  "entry.restore_version": "Earlier version restored",
  "entry.preview_token_created": "Preview link created",
  // The content model
  "schema.updated": "Collections changed",
  "post_type.created": "Collection created",
  "post_type.updated": "Collection edited",
  "post_type.deleted": "Collection deleted",
  "component.created": "Component created",
  "component.updated": "Component edited",
  "component.deleted": "Component deleted",
  // Media
  "media.uploaded": "Media uploaded",
  "media.created": "Media added",
  "media.updated": "Media edited",
  "media.metadata_updated": "Media details edited",
  "media.deleted": "Media deleted",
  "media.expired_deleted": "Unfinished upload cleared",
  // Sites
  "site.created": "Site created",
  "site.updated": "Site settings changed",
  "site.visibility.updated": "Visibility settings changed",
  "site.exported": "Site exported",
  "site.imported": "Site imported",
  "site.trashed": "Site moved to trash",
  "site.restored": "Site restored",
  "site.purged": "Site deleted for good",
  "site.agent_writes_paused": "Agent writes paused",
  "site.agent_writes_resumed": "Agent writes resumed",
  "site.redirect.upserted": "Redirect saved",
  "site.redirect.deleted": "Redirect removed",
  "redirect.updated": "Redirect saved",
  "redirect.deleted": "Redirect removed",
  "export.ndjson": "Content exported",
  // Forms
  "form.created": "Form created",
  "form.create": "Form created",
  "form.updated": "Form edited",
  "form.update": "Form edited",
  "form.deleted": "Form deleted",
  "form.delete": "Form deleted",
  "form.submitted": "Form submission received",
  "form_submission.update": "Submission updated",
  "form_submission.delete": "Submission deleted",
  "form_submission.bulk_mark_new": "Submissions marked new",
  "form_submission.bulk_mark_read": "Submissions marked read",
  "form_submission.bulk_mark_spam": "Submissions marked spam",
  "form_submission.bulk_archive": "Submissions archived",
  "form_submission.bulk_star": "Submissions starred",
  "form_submission.bulk_unstar": "Submissions unstarred",
  "form_submission.bulk_delete": "Submissions deleted",
  // Webhooks
  "webhook.created": "Webhook created",
  "webhook.updated": "Webhook edited",
  "webhook.deleted": "Webhook deleted",
  "webhook.tested": "Webhook tested",
  "webhook.test": "Webhook tested",
  "webhook.delivery_replayed": "Delivery sent again",
  // People and keys
  "user.invited": "Person invited",
  "user.invite_accepted": "Invitation accepted",
  "user.invite_revoked": "Invitation withdrawn",
  "user.role_updated": "Role changed",
  "user.profile_updated": "Profile edited",
  "user.mfa_reset": "Two-step sign-in reset",
  "api_key.created": "API key created",
  "api_key.revoked": "API key revoked",
  "system.smtp_verified": "Email sending checked",
};

const RECORDS: Record<string, string> = {
  entry: "Entry",
  post_type: "Collection",
  component: "Component",
  media_asset: "Media",
  site: "Site",
  redirect: "Redirect",
  form: "Form",
  form_submission: "Form submission",
  webhook: "Webhook",
  webhook_delivery: "Webhook delivery",
  api_key: "API key",
  user: "Person",
  user_invitation: "Invitation",
  session: "Session",
  webauthn_credential: "Passkey",
  organization: "Organization",
  system: "System",
};

const sentence = (words: string) => words.replace(/[._]+/g, " ").trim().replace(/^./, (c) => c.toUpperCase());

/** An audit action or webhook event in plain words; one Studio has no name for yet reads as words too. */
export function actionLabel(action: string): string {
  if (ACTIONS[action]) return ACTIONS[action]!;
  // Core may send a newer action: say its record and its verb ("entry.duplicated" → "Entry duplicated").
  const [record = "", ...rest] = action.split(".");
  return sentence(`${RECORDS[record] ?? record} ${rest.join(" ")}`);
}

/** A kind of record (an audit log's resource type) in plain words. */
export const recordLabel = (type: string) => RECORDS[type] ?? sentence(type);

/** Every kind of record the audit log can filter by, in Core's order. */
export const RECORD_TYPES = Object.keys(RECORDS);

/** Form events only webhooks send; the audit log has its own names for them ("form.create"). */
const WEBHOOK_ONLY = new Set(["form.created", "form.updated", "form.deleted", "form.submitted"]);

/** Every audit action Studio has a name for, as filter choices sorted by their words. */
export const AUDIT_ACTIONS = Object.keys(ACTIONS)
  .filter((a) => !WEBHOOK_ONLY.has(a) && a !== "*" && a !== "webhook.test" && a !== "redirect.updated" && a !== "redirect.deleted" && a !== "entry.saved" && a !== "media.created" && a !== "media.updated")
  .sort((a, b) => ACTIONS[a]!.localeCompare(ACTIONS[b]!));
