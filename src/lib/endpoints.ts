/**
 * Every route of OvertCMS Core's Admin API, by name: the one table `api.ts` builds its URLs from.
 * `test/api-routes.test.ts` checks it against the routes Core itself publishes (its
 * `openapi.json`, kept in `test/fixtures/core-admin-routes.json`), both ways, so a route Core adds
 * or drops cannot go unnoticed.
 */

export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** Where every Admin API call goes: relative, so Studio's own server passes it (and /mcp) to Core. */
export const ADMIN_API = "/admin-api/v1";
const A = ADMIN_API;
const SITE = `${A}/sites/{siteSlug}`;
const ENTRY = `${SITE}/collections/{postType}/entries/{id}`;
const FORM = `${SITE}/forms/{id}`;

export const ENDPOINTS = {
  // Probes and the API description.
  "system.healthz": ["GET", "/healthz"],
  "system.readyz": ["GET", "/readyz"],
  "system.openapi": ["GET", `${A}/openapi.json`],
  "system.runtime": ["GET", `${A}/system/runtime`],
  "system.smtpVerify": ["POST", `${A}/system/smtp/verify`],

  // Signing in (no session yet).
  "auth.status": ["GET", `${A}/auth/status`],
  "auth.setup": ["POST", `${A}/auth/setup`],
  "auth.login": ["POST", `${A}/auth/login`],
  "auth.refresh": ["POST", `${A}/auth/refresh`],
  "auth.forgotPassword": ["POST", `${A}/auth/forgot-password`],
  "auth.resetPassword": ["POST", `${A}/auth/reset-password`],
  "auth.mfaVerify": ["POST", `${A}/auth/mfa/verify`],
  "auth.webauthnLoginBegin": ["POST", `${A}/auth/webauthn/login/begin`],
  "auth.oidcLogin": ["GET", `${A}/auth/oidc/login`],
  "auth.oidcCallback": ["GET", `${A}/auth/oidc/callback`],
  "auth.managedSso": ["GET", `${A}/auth/managed-sso`],
  "invitations.accept": ["POST", `${A}/invitations/accept`],

  // The signed-in session.
  "auth.me": ["GET", `${A}/auth/me`],
  "auth.changePassword": ["POST", `${A}/auth/change-password`],
  "auth.dismissPasswordPrompt": ["POST", `${A}/auth/dismiss-password-prompt`],
  "auth.logout": ["POST", `${A}/auth/logout`],
  "auth.logoutAll": ["POST", `${A}/auth/logout-all`],
  "auth.stepUp": ["POST", `${A}/auth/mfa/step-up`],
  "auth.totpEnroll": ["POST", `${A}/auth/mfa/totp/enroll`],
  "auth.totpConfirm": ["POST", `${A}/auth/mfa/totp/confirm`],
  "auth.webauthnRegisterBegin": ["POST", `${A}/auth/webauthn/register/begin`],
  "auth.webauthnRegisterFinish": ["POST", `${A}/auth/webauthn/register/finish`],
  "auth.webauthnCredentials": ["GET", `${A}/auth/webauthn/credentials`],
  "auth.webauthnCredentialDelete": ["DELETE", `${A}/auth/webauthn/credentials/{id}`],

  // Organization, people and invitations.
  "org.get": ["GET", `${A}/organization`],
  "org.update": ["PATCH", `${A}/organization`],
  "users.list": ["GET", `${A}/users`],
  "users.get": ["GET", `${A}/users/{id}`],
  "users.updateProfile": ["PATCH", `${A}/users/{id}/profile`],
  "users.updateRole": ["PATCH", `${A}/users/{id}/role`],
  "users.resetMfa": ["POST", `${A}/users/{id}/reset-mfa`],
  "users.revokeSessions": ["POST", `${A}/users/{id}/revoke-sessions`],
  "users.sendPasswordReset": ["POST", `${A}/users/{id}/send-password-reset`],
  "invitations.list": ["GET", `${A}/invitations`],
  "invitations.create": ["POST", `${A}/invitations`],
  "invitations.revoke": ["DELETE", `${A}/invitations/{id}`],

  // Audit.
  "audit.list": ["GET", `${A}/audit-logs`],
  "audit.export": ["GET", `${A}/audit-logs/export`],

  // Sites.
  "sites.list": ["GET", `${A}/sites`],
  "sites.create": ["POST", `${A}/sites`],
  "sites.trash": ["GET", `${A}/sites/trash`],
  "sites.get": ["GET", SITE],
  "sites.update": ["PATCH", SITE],
  "sites.delete": ["DELETE", SITE],
  "sites.restore": ["POST", `${SITE}/restore`],
  "sites.visibility": ["GET", `${SITE}/visibility`],
  "sites.updateVisibility": ["PATCH", `${SITE}/visibility`],
  "sites.visibilityPreview": ["GET", `${SITE}/visibility/preview/{artifact}`],
  "sites.agentWritesPause": ["POST", `${SITE}/agent-writes/pause`],
  "sites.agentWritesResume": ["POST", `${SITE}/agent-writes/resume`],
  "sites.export": ["GET", `${SITE}/export`],
  "sites.import": ["POST", `${SITE}/import`],
  "sites.operation": ["GET", `${SITE}/operations/{idempotencyKey}`],

  // API keys.
  "apiKeys.list": ["GET", `${SITE}/api-keys`],
  "apiKeys.create": ["POST", `${SITE}/api-keys`],
  "apiKeys.revoke": ["DELETE", `${SITE}/api-keys/{id}`],

  // Schema.
  "schema.get": ["GET", `${SITE}/schema`],
  "components.list": ["GET", `${SITE}/components`],
  "components.create": ["POST", `${SITE}/components`],
  "components.get": ["GET", `${SITE}/components/{componentSlug}`],
  "components.update": ["PATCH", `${SITE}/components/{componentSlug}`],
  "components.delete": ["DELETE", `${SITE}/components/{componentSlug}`],
  "postTypes.list": ["GET", `${SITE}/post-types`],
  "postTypes.create": ["POST", `${SITE}/post-types`],
  "postTypes.get": ["GET", `${SITE}/post-types/{postTypeSlug}`],
  "postTypes.update": ["PATCH", `${SITE}/post-types/{postTypeSlug}`],
  "postTypes.delete": ["DELETE", `${SITE}/post-types/{postTypeSlug}`],
  "postTypes.schemaVersions": ["GET", `${SITE}/post-types/{postTypeSlug}/schema-versions`],

  // Redirects.
  "redirects.list": ["GET", `${SITE}/redirects`],
  "redirects.create": ["POST", `${SITE}/redirects`],
  "redirects.delete": ["DELETE", `${SITE}/redirects/{id}`],

  // Entries.
  "entries.list": ["GET", `${SITE}/collections/{postType}/entries`],
  "entries.create": ["POST", `${SITE}/collections/{postType}/entries`],
  "entries.batch": ["POST", `${SITE}/collections/{postType}/batch`],
  "entries.referenceOptions": ["GET", `${SITE}/collections/{postType}/fields/{fieldKey}/options`],
  "entries.get": ["GET", `${SITE}/collections/{postType}/entries/{idOrSlug}`],
  "entries.update": ["PATCH", `${SITE}/collections/{postType}/entries/{idOrSlug}`],
  "entries.trash": ["DELETE", `${SITE}/collections/{postType}/entries/{idOrSlug}`],
  "entries.publish": ["POST", `${ENTRY}/publish`],
  "entries.schedule": ["POST", `${ENTRY}/schedule`],
  "entries.unpublish": ["POST", `${ENTRY}/unpublish`],
  "entries.archive": ["POST", `${ENTRY}/archive`],
  "entries.restore": ["POST", `${ENTRY}/restore`],
  "entries.previewToken": ["POST", `${ENTRY}/preview-token`],
  "entries.versions": ["GET", `${ENTRY}/versions`],
  "entries.versionDiff": ["GET", `${ENTRY}/versions/{from}/diff/{to}`],
  "entries.restoreVersion": ["POST", `${ENTRY}/versions/{version}/restore`],
  "entries.collabToken": ["POST", `${ENTRY}/collab-token`],
  "entries.presence": ["GET", `${ENTRY}/presence`],
  "entries.collab": ["GET", `${ENTRY}/collab`],
  "singletons.get": ["GET", `${SITE}/singletons/{slug}`],
  "singletons.update": ["PATCH", `${SITE}/singletons/{slug}`],
  "singletons.collabToken": ["POST", `${SITE}/singletons/{slug}/collab-token`],
  "singletons.presence": ["GET", `${SITE}/singletons/{slug}/presence`],
  "singletons.collab": ["GET", `${SITE}/singletons/{slug}/collab`],

  // Media.
  "media.list": ["GET", `${SITE}/media`],
  "media.upload": ["POST", `${SITE}/media`],
  "media.uploadIntent": ["POST", `${SITE}/media/upload-intent`],
  "media.putBytes": ["PUT", `${SITE}/media/{id}/upload`],
  "media.complete": ["POST", `${SITE}/media/{id}/complete`],
  "media.get": ["GET", `${SITE}/media/{id}`],
  "media.update": ["PATCH", `${SITE}/media/{id}`],
  "media.delete": ["DELETE", `${SITE}/media/{id}`],

  // Forms and what visitors sent (Core 0.4). `{id}` is a form's id or slug.
  "forms.list": ["GET", `${SITE}/forms`],
  "forms.create": ["POST", `${SITE}/forms`],
  "forms.get": ["GET", FORM],
  "forms.update": ["PATCH", FORM],
  "forms.delete": ["DELETE", FORM],
  "forms.submissions": ["GET", `${FORM}/submissions`],
  "forms.submission": ["GET", `${FORM}/submissions/{submissionId}`],
  "forms.updateSubmission": ["PATCH", `${FORM}/submissions/{submissionId}`],
  "forms.deleteSubmission": ["DELETE", `${FORM}/submissions/{submissionId}`],
  "forms.bulkSubmissions": ["POST", `${FORM}/submissions/bulk`],
  "forms.exportSubmissions": ["GET", `${FORM}/submissions/export`],

  // Webhooks.
  "webhooks.list": ["GET", `${SITE}/webhooks`],
  "webhooks.create": ["POST", `${SITE}/webhooks`],
  "webhooks.get": ["GET", `${SITE}/webhooks/{id}`],
  "webhooks.update": ["PATCH", `${SITE}/webhooks/{id}`],
  "webhooks.delete": ["DELETE", `${SITE}/webhooks/{id}`],
  "webhooks.test": ["POST", `${SITE}/webhooks/{id}/test`],
  "webhooks.deliveries": ["GET", `${SITE}/webhooks/{id}/deliveries`],
  "webhooks.replay": ["POST", `${SITE}/webhooks/{id}/deliveries/{deliveryId}/replay`],
} as const satisfies Record<string, readonly [Method, string]>;

export type EndpointName = keyof typeof ENDPOINTS;

/** The parameters an endpoint's path needs, `{name}` for each `{name}` in it. */
type ParamsOf<P extends string> = P extends `${string}{${infer K}}${infer Rest}` ? K | ParamsOf<Rest> : never;
type IsUnion<T, U = T> = T extends unknown ? ([U] extends [T] ? false : true) : never;
/**
 * One endpoint: exactly its path parameters. Any endpoint (`call<T>(...)`, where TypeScript cannot
 * infer the name next to an explicit result type): any parameters, checked when the path is built.
 */
export type EndpointParams<N extends EndpointName> = true extends IsUnion<N> ? Record<string, string | number> : Record<ParamsOf<(typeof ENDPOINTS)[N][1]>, string | number>;

/** An endpoint's path with its parameters filled in (each one URL-encoded) and an optional query. */
export function endpoint<N extends EndpointName>(name: N, params: EndpointParams<N>, query?: Record<string, string | number | boolean | undefined | null>): string {
  const [, template] = ENDPOINTS[name];
  const path = template.replace(/\{(\w+)\}/g, (_, key: string) => {
    const v = (params as Record<string, string | number | undefined>)[key];
    if (v === undefined || v === "") throw new Error(`${name}: missing ${key}`);
    return encodeURIComponent(String(v));
  });
  if (!query) return path;
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== "") q.set(k, String(v));
  const s = q.toString();
  return s ? `${path}?${s}` : path;
}

export const methodOf = (name: EndpointName): Method => ENDPOINTS[name][0];
