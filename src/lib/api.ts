/**
 * The OvertCMS Core client: every Admin API route (see `endpoints.ts`) as a typed function. Every
 * URL is relative (`/admin-api/v1/...`, `/delivery/v1/...`): Studio's server passes them to Core,
 * so the browser only ever talks to Studio's own origin and the cookie session works without
 * CORS.
 *
 * Two things happen to every request on the way:
 * - a 401 refreshes the session once and retries; when it cannot be refreshed, "signed out";
 * - a `step_up_mfa_required` 403 (a sensitive change needs a fresh second step) asks the step-up
 *   handler (`shell/StepUpModal.tsx`) for one and retries once. Cancelling rejects the request
 *   with an `ApiError` whose `cancelled` is true.
 */
import { isDesktop, readDesktopInfo, saveDownload, type DesktopInfo } from "../desktop/desktop";
import { isCloudMode } from "./cloud";
import { endpoint, methodOf, type EndpointName, type EndpointParams } from "./endpoints";
import type {
  AdminEntry,
  ApiKey,
  AuditLog,
  AuditQuery,
  BatchItem,
  BatchItemResult,
  CollabTicket,
  ComponentRecord,
  CreateApiKeyInput,
  CreateApiKeyResult,
  CreateComponentInput,
  CreateFormInput,
  CreateInvitationResult,
  CreatePostTypeInput,
  CreateWebhookInput,
  Data,
  EntryVersion,
  FieldDiff,
  Form,
  FormSubmission,
  ImportResult,
  Invitation,
  Issue,
  Me,
  MediaAsset,
  Operation,
  Organization,
  Page,
  PostTypeRecord,
  PostTypeUpdateResult,
  PresenceEditor,
  PreviewToken,
  Redirect,
  ReferenceOptions,
  Role,
  RuntimeStatus,
  SchemaVersion,
  SeatUsage,
  SiteInfo,
  SiteSchemaContract,
  SmtpVerifyResult,
  StepUpInput,
  StepUpResult,
  SubmissionBulkAction,
  SubmissionExportFormat,
  SubmissionPage,
  SubmissionQuery,
  SubmissionStatus,
  UpdateComponentInput,
  UpdateEntryResult,
  UpdateFormInput,
  UpdateOrganizationInput,
  UpdatePostTypeInput,
  UpdateUserProfileInput,
  UpdateUserRoleInput,
  UpdateWebhookInput,
  UploadIntent,
  User,
  Visibility,
  VisibilityArtifact,
  VisibilityPreview,
  VisibilityView,
  WebAuthnAssertion,
  WebAuthnChallenge,
  WebAuthnCredential,
  Webhook,
  WebhookDelivery,
} from "./types";

export type { WebAuthnAssertion, WebAuthnCredential } from "./types";

let siteSlug = "default";

/** The site Studio's workspace edits. Set when a site is opened (and when switching sites). */
export function setSite(slug: string) {
  siteSlug = slug;
}
export const currentSite = () => siteSlug;

/** For a list drawn from several collections: one this person may not read (or that is gone) adds nothing; any other failure is one. */
export const noneIfRefused = (err: unknown): never[] => {
  if (err instanceof ApiError && (err.status === 403 || err.status === 404)) return [];
  throw err;
};

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly details?: Record<string, unknown>,
    readonly issues?: Issue[],
  ) {
    super(message);
  }
  get conflict() {
    return this.code === "version_conflict" || this.status === 412;
  }
  /** The person cancelled the fresh second step this request needed. */
  get cancelled() {
    return this.code === "step_up_cancelled";
  }
}

interface Options {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  /** Skip the one automatic session refresh (for the auth endpoints themselves). */
  noRefresh?: boolean;
  /** Do not ask for a fresh second step on `step_up_mfa_required` (the step-up calls themselves). */
  noStepUp?: boolean;
}

let refreshing: Promise<boolean> | null = null;
const signedOutListeners = new Set<() => void>();

export interface ApiTransportConfig {
  /** Base URL prefix prepended to Core `/admin-api/...` and `/delivery/...` paths (no trailing slash). */
  corePrefix: string;
  /** Public origin serving `/delivery/v1/media/:id` for `<img src>` and canvas embeds (e.g. `https://slug.overtcms.app`). */
  mediaOrigin?: string;
  /** Returns the Authorization header value (`Bearer <token>`) for proxy requests. */
  getAuthHeader: () => string | null;
  /** Refreshes the Cloud access token on 401. */
  refreshSession: () => Promise<boolean>;
}

let transport: ApiTransportConfig | null = null;

/** Configures Cloud proxy transport (pass null to restore default same-origin Core mode). Returns the one in use until now. */
export function configureApiTransport(next: ApiTransportConfig | null): ApiTransportConfig | null {
  const before = transport;
  transport = next;
  return before;
}

const resolveUrl = (path: string) => (transport && path.startsWith("/") ? `${transport.corePrefix}${path}` : path);

/** Called when the session has ended and could not be refreshed. */
export function onSignedOut(listener: () => void): () => void {
  signedOutListeners.add(listener);
  return () => signedOutListeners.delete(listener);
}

/**
 * Asks the person for a fresh second step (TOTP, recovery code or security key). Resolves true
 * once Core has accepted one, false when they cancel.
 */
export type StepUpHandler = (reason: ApiError) => Promise<boolean>;
let stepUpHandler: StepUpHandler | null = null;
export function onStepUp(handler: StepUpHandler): () => void {
  stepUpHandler = handler;
  return () => {
    if (stepUpHandler === handler) stepUpHandler = null;
  };
}

function refresh(): Promise<boolean> {
  if (transport) {
    refreshing ??= transport.refreshSession().finally(() => {
      refreshing = null;
    });
    return refreshing;
  }
  refreshing ??= fetch(endpoint("auth.refresh", {}), {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: "{}",
  })
    .then((res) => res.ok)
    .catch(() => false)
    .finally(() => {
      refreshing = null;
    });
  return refreshing;
}

async function failure(res: Response): Promise<ApiError> {
  let body: { error?: { code?: string; message?: string; details?: Record<string, unknown>; issues?: Issue[] } } = {};
  try {
    body = await res.json();
  } catch {
    // Not JSON: a proxy error page, for example.
  }
  const err = body.error ?? {};
  const message = err.message || (res.status === 502 || res.status === 504 ? "OvertCMS is not reachable." : `Request failed (${res.status}).`);
  return new ApiError(message, res.status, err.code, err.details, err.issues ?? (err.details?.issues as Issue[] | undefined));
}

const isRaw = (body: unknown) => (typeof FormData !== "undefined" && body instanceof FormData) || (typeof Blob !== "undefined" && body instanceof Blob) || typeof body === "string";

/** Sends a request, refreshing the session and asking for a fresh second step when Core needs one. */
async function send(path: string, options: Options): Promise<Response> {
  if (isCloudMode() && !transport?.corePrefix) {
    throw new ApiError("Create or open a site first.", 400, "no_active_project");
  }
  const { method = "GET", body, headers = {}, noRefresh, noStepUp } = options;
  const raw = body !== undefined && isRaw(body);
  const go = async () => {
    const authHeader = transport?.getAuthHeader();
    const init: RequestInit = {
      method,
      credentials: transport ? "omit" : "same-origin",
      headers: {
        Accept: "application/json",
        ...(body !== undefined && !raw ? { "Content-Type": "application/json" } : {}),
        ...(authHeader ? { Authorization: authHeader } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : raw ? (body as BodyInit) : JSON.stringify(body),
    };
    try {
      return await fetch(resolveUrl(path), init);
    } catch {
      throw new ApiError("OvertCMS is not reachable. Check your connection.", 0, "network");
    }
  };
  let res = await go();
  if (res.status === 401 && !noRefresh) {
    // Only a session that cannot be renewed means "signed out". When it can, a second 401 is this
    // request's own answer (a wrong authenticator code, say) and is shown as such.
    if (await refresh()) res = await go();
    else for (const listener of signedOutListeners) listener();
  }
  if (res.status === 403 && !noStepUp && stepUpHandler) {
    const err = await failure(res.clone());
    if (err.code === "step_up_mfa_required") {
      if (!(await stepUpHandler(err))) throw new ApiError("Cancelled.", 403, "step_up_cancelled");
      res = await go();
    }
  }
  if (!res.ok) throw await failure(res);
  return res;
}

export async function api<T>(path: string, options: Options = {}): Promise<T> {
  const res = await send(path, options);
  if (res.status === 204) return undefined as T;
  const ct = res.headers.get("Content-Type") ?? "";
  if (ct && !/\bjson\b/i.test(ct)) {
    throw new ApiError("OvertCMS returned an unexpected response.", res.status || 502, "invalid_response");
  }
  try {
    return (await res.json()) as T;
  } catch {
    throw new ApiError("OvertCMS returned an unexpected response.", res.status || 502, "invalid_response");
  }
}

interface CallOptions extends Omit<Options, "method"> {
  query?: Record<string, string | number | boolean | undefined | null>;
}

const mutationListeners = new Set<(endpointName: string) => void>();

/** Fires after any non-read Core site mutation (settings, visibility, entries, schema, media, redirects, forms). */
export function onCoreMutation(fn: (endpointName: string) => void): () => void {
  mutationListeners.add(fn);
  return () => mutationListeners.delete(fn);
}

const NON_SITE_MUTATION_PREFIXES = ["auth.", "mfa.", "sessions.", "users.", "org.", "audit.", "system."];

function notifyCoreMutation(name: string) {
  if (!mutationListeners.size) return;
  if (NON_SITE_MUTATION_PREFIXES.some((p) => name.startsWith(p))) return;
  if (name.endsWith(".previewToken") || name.endsWith(".collabToken") || name.endsWith(".dryRun")) return;
  for (const fn of mutationListeners) fn(name);
}

/** Calls a named Admin API route (see `endpoints.ts`). */
export function call<T, N extends EndpointName = EndpointName>(name: N, params: EndpointParams<N>, options: CallOptions = {}): Promise<T> {
  const { query, ...rest } = options;
  const method = methodOf(name);
  const promise = api<T>(endpoint(name, params, query), { method, ...rest });
  if (method !== "GET" && !query?.dryRun) {
    return promise.then((res) => {
      notifyCoreMutation(name);
      return res;
    });
  }
  return promise;
}

/** A file Core sends back (an export, NDJSON unless `ext` says otherwise): its bytes and the name Core suggests. */
export async function download<N extends EndpointName>(name: N, params: EndpointParams<N>, query?: CallOptions["query"], ext: "ndjson" | "json" | "csv" = "ndjson"): Promise<{ blob: Blob; filename: string }> {
  const res = await send(endpoint(name, params, query), { method: methodOf(name), headers: { Accept: ext === "csv" ? "text/csv, application/json" : "application/x-ndjson, application/json" } });
  const disposition = res.headers.get("Content-Disposition") ?? "";
  const filename = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition)?.[1] ?? `${name.replace(/\W+/g, "-")}.${ext}`;
  return { blob: await res.blob(), filename: decodeURIComponent(filename) };
}

/** Saves a downloaded file through the browser. */
export function saveFile({ blob, filename }: { blob: Blob; filename: string }) {
  // The desktop app has no download bar: the file goes to Downloads and shows in the Finder.
  if (isDesktop()) {
    void saveDownload(blob, filename).catch(() => undefined);
    return;
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Every page of a cursor-paged list (up to `max` pages). */
async function allPages<T>(fetchPage: (cursor?: string) => Promise<{ items: T[]; nextCursor?: string; hasMore?: boolean }>, max = 50): Promise<T[]> {
  const out: T[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < max; page++) {
    const res = await fetchPage(cursor);
    out.push(...res.items);
    if (!res.hasMore || !res.nextCursor) break;
    cursor = res.nextCursor;
  }
  return out;
}

// Auth --------------------------------------------------------------------------------------

export interface AuthStatus {
  setupRequired: boolean;
  setupTokenRequired?: boolean;
  setupTokenConfigured?: boolean;
  oidcEnabled?: boolean;
  smtpVerified?: boolean;
  passwordResetEnabled?: boolean;
  managed?: { enabled?: boolean; plan?: string; dashboardUrl?: string } | null;
}

export interface AuthResult {
  user?: User;
  session?: Record<string, unknown>;
  expiresAt?: string;
  mfaRequired?: boolean;
  mfaMethods?: string[];
  mfaChallengeToken?: string;
  mfaEnrollmentRequired?: boolean;
}

const pre = { noRefresh: true, noStepUp: true } as const;

export const auth = {
  status: () => call<AuthStatus>("auth.status", {}, pre),
  // Core says whether two-step sign-in is on beside the user record, not in it: fold it in.
  me: () => call<Me>("auth.me", {}).then((r) => (r.user && typeof r.hasMfaEnabled === "boolean" ? { ...r, user: { ...r.user, mfaEnabled: r.hasMfaEnabled } } : r)),
  setup: (input: { setupToken?: string; email: string; password: string; displayName?: string; recommendPasswordChange?: boolean }) => call<AuthResult>("auth.setup", {}, { ...pre, body: input }),
  login: (input: { email: string; password: string; totpCode?: string; recoveryCode?: string }) => call<AuthResult>("auth.login", {}, { ...pre, body: input }),
  verifyMfa: (input: { mfaChallengeToken: string; method: "totp" | "recovery_code" | "webauthn"; totpCode?: string; recoveryCode?: string; webauthn?: WebAuthnAssertion }) =>
    call<AuthResult>("auth.mfaVerify", {}, { ...pre, body: input }),
  /** A security-key challenge: for the second sign-in step (with its token), or a step-up (without, signed in). */
  webauthnBegin: (mfaChallengeToken?: string) =>
    call<WebAuthnChallenge>("auth.webauthnLoginBegin", {}, { ...(mfaChallengeToken ? pre : { noStepUp: true }), body: mfaChallengeToken ? { mfaChallengeToken } : {} }),
  oidcStart: () => call<{ authUrl: string; state?: string }>("auth.oidcLogin", {}, pre),
  oidcCallback: (state: string, code: string) => call<AuthResult>("auth.oidcCallback", {}, { ...pre, query: { state, code } }),
  /** Where a managed dashboard's one-time sign-in link lands (Core sets the session and redirects). */
  managedSsoUrl: (token: string, next?: string) => endpoint("auth.managedSso", {}, { token, next }),
  forgotPassword: (email: string) => call<{ sent: boolean }>("auth.forgotPassword", {}, { ...pre, body: { email } }),
  resetPassword: (token: string, newPassword: string) => call<{ reset: boolean }>("auth.resetPassword", {}, { ...pre, body: { token, newPassword } }),
  acceptInvitation: (input: { token: string; password: string; displayName: string }) => call<AuthResult>("invitations.accept", {}, { ...pre, body: input }),
  refresh: () => refresh(),
  logout: () => call<{ loggedOut: boolean }>("auth.logout", {}, { ...pre, body: {} }),
  /** Ends every session of this account, on every device. */
  logoutAll: () => call<{ loggedOutAll: boolean }>("auth.logoutAll", {}, { body: {} }),
  changePassword: (input: { currentPassword: string; newPassword: string }) => call<{ user: User; passwordChanged: boolean }>("auth.changePassword", {}, { body: input }),
  dismissPasswordPrompt: () => call<{ user: User; dismissed: boolean }>("auth.dismissPasswordPrompt", {}, { body: {} }),
  totpEnroll: () => call<{ secret: string; otpauthUrl: string }>("auth.totpEnroll", {}, { body: {} }),
  totpConfirm: (code: string) => call<{ enabled: boolean; recoveryCodes?: string[] }>("auth.totpConfirm", {}, { body: { code } }),
  /** A fresh second step for a sensitive change. */
  stepUp: (input: StepUpInput) => call<StepUpResult>("auth.stepUp", {}, { body: input, noStepUp: true }),
  keys: () => call<{ credentials: WebAuthnCredential[] }>("auth.webauthnCredentials", {}),
  keyBegin: () => call<WebAuthnChallenge>("auth.webauthnRegisterBegin", {}, { body: {} }),
  keyFinish: (input: { label: string; credentialId: string; clientDataJson: string; authenticatorData: string; publicKeySpki: string }) =>
    call<{ credential: WebAuthnCredential }>("auth.webauthnRegisterFinish", {}, { body: input }),
  keyDelete: (id: string) => call<{ deleted: boolean; id: string }>("auth.webauthnCredentialDelete", { id }),
};

// Organization, people, audit, system --------------------------------------------------------

export const org = {
  get: () => call<{ organization: Organization }>("org.get", {}).then((r) => r.organization),
  update: (input: UpdateOrganizationInput) => call<{ organization: Organization }>("org.update", {}, { body: input }).then((r) => r.organization),
};

export const people = {
  list: () => call<{ users: User[]; seatLimit?: SeatUsage }>("users.list", {}),
  get: (id: string) => call<{ user: User }>("users.get", { id }).then((r) => r.user),
  updateProfile: (id: string, input: UpdateUserProfileInput) => call<{ user: User }>("users.updateProfile", { id }, { body: input }).then((r) => r.user),
  setRole: (id: string, input: UpdateUserRoleInput | { role?: string; allowedPostTypes?: string[]; status?: string }) =>
    call<{ user: User }>("users.updateRole", { id }, { body: input }).then((r) => r.user),
  resetMfa: (id: string) => call<{ mfaCleared: boolean }>("users.resetMfa", { id }, { body: {} }),
  revokeSessions: (id: string) => call<{ revoked: boolean }>("users.revokeSessions", { id }, { body: {} }),
  sendPasswordReset: (id: string) => call<{ sent: boolean }>("users.sendPasswordReset", { id }, { body: {} }),
  invitations: () => call<{ invitations: Invitation[] }>("invitations.list", {}).then((r) => r.invitations ?? []),
  invite: (input: { email: string; role: Role | string; allowedPostTypes?: string[] }) => call<CreateInvitationResult>("invitations.create", {}, { body: input }),
  revoke: (id: string) => call<{ revoked: boolean; id: string }>("invitations.revoke", { id }),
};

export const audit = {
  list: (query: AuditQuery = {}) =>
    call<{ logs: AuditLog[]; nextCursor?: string; hasMore: boolean }>("audit.list", {}, { query: { ...query } }).then((r): Page<AuditLog> => ({ items: r.logs ?? [], nextCursor: r.nextCursor, hasMore: r.hasMore })),
  /** NDJSON of the matching log lines. */
  export: (query: Omit<AuditQuery, "cursor"> = {}) => download("audit.export", {}, { ...query }),
};

export const system = {
  healthz: () => call<{ status?: string }>("system.healthz", {}, pre),
  readyz: () => call<{ status?: string }>("system.readyz", {}, pre),
  /** Core's own description of the Admin API. */
  openapi: () => call<{ openapi: string; info: { version: string }; paths: Record<string, unknown> }>("system.openapi", {}, pre),
  runtime: () => call<{ runtime: RuntimeStatus }>("system.runtime", {}).then((r) => r.runtime),
  /** Checks the mail server; with an address, also sends a test message there. */
  smtpVerify: (testEmail?: string) => call<SmtpVerifyResult>("system.smtpVerify", {}, { body: testEmail ? { testEmail } : {} }),
};

// Everything of one site ----------------------------------------------------------------------

/** The site-scoped API for the site `slug()` names (the workspace's, unless given). */
function siteScoped(slug: () => string) {
  const S = () => ({ siteSlug: slug() });
  const E = (postType: string, id: string) => ({ ...S(), postType, id });
  const D = (postType: string, idOrSlug: string) => ({ ...S(), postType, idOrSlug });

  const listEntries = (postType: string, query: Record<string, string> = {}) =>
    allPages<AdminEntry>((cursor) =>
      call<{ entries: AdminEntry[]; nextCursor?: string; hasMore?: boolean }>("entries.list", { ...S(), postType }, { query: { limit: 100, ...query, cursor } }).then((r) => ({ ...r, items: r.entries })),
    );

  const site = {
    get: () => call<{ site: SiteInfo }>("sites.get", S()).then((r) => r.site),
    update: (input: { name?: string; baseUrl?: string; timezone?: string; defaultLocale?: string; locales?: string[]; instruction?: string; agentWritesPaused?: boolean; clearFields: string[] }) =>
      call<{ site: SiteInfo }>("sites.update", S(), { body: input }).then((r) => r.site),
    visibility: () => call<VisibilityView>("sites.visibility", S()),
    updateVisibility: (input: Partial<{ seo: Partial<Visibility["seo"]>; aeo: Partial<Visibility["aeo"]>; models: Visibility["models"] }>) => call<VisibilityView>("sites.updateVisibility", S(), { body: input }),
    /** What Core would serve for robots.txt, sitemap.xml, rss.xml or llms.txt right now. */
    visibilityPreview: (artifact: VisibilityArtifact) => call<VisibilityPreview>("sites.visibilityPreview", { ...S(), artifact }),
    /** The agent kill switch: API keys and MCP may not write while paused. Resuming needs a fresh second step. */
    pauseAgentWrites: () => call<{ site: SiteInfo }>("sites.agentWritesPause", S(), { body: {} }).then((r) => r.site),
    resumeAgentWrites: () => call<{ site: SiteInfo }>("sites.agentWritesResume", S(), { body: {} }).then((r) => r.site),
    redirects: () => call<{ redirects: Redirect[] }>("redirects.list", S()).then((r) => r.redirects ?? []),
    addRedirect: (input: { fromPath: string; toPath: string; statusCode?: number }) => call<{ redirect: Redirect }>("redirects.create", S(), { body: input }),
    removeRedirect: (id: string) => call<{ deleted: boolean; id: string }>("redirects.delete", { ...S(), id }),
    /** What a write with this idempotency key did (for retrying a long request safely). */
    operation: (idempotencyKey: string) => call<{ operation: Operation }>("sites.operation", { ...S(), idempotencyKey }).then((r) => r.operation),
  };

  const portable = {
    /** The whole site as one NDJSON file (schema, entries, media records, redirects; no secrets). */
    export: () => download("sites.export", S()),
    /** Loads an NDJSON export into the site. `dryRun` checks it and counts what would change. Needs a fresh second step. */
    import: (file: Blob, { dryRun = false }: { dryRun?: boolean } = {}) =>
      call<ImportResult>("sites.import", S(), { query: { dryRun: dryRun || undefined }, body: file, headers: { "Content-Type": "application/x-ndjson" } }),
  };

  const apiKeys = {
    list: () => call<{ apiKeys: ApiKey[] }>("apiKeys.list", S()).then((r) => r.apiKeys ?? []),
    /** Needs a fresh second step. The key itself is in the answer once, never again. */
    create: (input: CreateApiKeyInput) => call<CreateApiKeyResult>("apiKeys.create", S(), { body: input }),
    revoke: (id: string) => call<{ revoked: boolean; id: string }>("apiKeys.revoke", { ...S(), id }),
  };

  const schema = {
    get: () => call<SiteSchemaContract>("schema.get", S()),
    postTypes: () => call<{ postTypes: PostTypeRecord[] }>("postTypes.list", S()).then((r) => r.postTypes ?? []),
    postType: (postTypeSlug: string) => call<{ postType: PostTypeRecord }>("postTypes.get", { ...S(), postTypeSlug }).then((r) => r.postType),
    createPostType: (input: CreatePostTypeInput) => call<{ postType: PostTypeRecord }>("postTypes.create", S(), { body: input }).then((r) => r.postType),
    updatePostType: (postTypeSlug: string, input: UpdatePostTypeInput) =>
      call<PostTypeUpdateResult>("postTypes.update", { ...S(), postTypeSlug }, { body: { clearFields: [], ...input }, query: { confirmBreakingChange: input.confirmBreakingChange || undefined } }),
    deletePostType: (postTypeSlug: string, confirmBreakingChange = false) =>
      call<{ deleted: boolean; slug: string }>("postTypes.delete", { ...S(), postTypeSlug }, { body: { confirmBreakingChange }, query: { confirmBreakingChange: confirmBreakingChange || undefined } }),
    schemaVersions: (postTypeSlug: string) => call<{ schemaVersions: SchemaVersion[] }>("postTypes.schemaVersions", { ...S(), postTypeSlug }).then((r) => r.schemaVersions ?? []),
    components: () => call<{ components: ComponentRecord[] }>("components.list", S()).then((r) => r.components ?? []),
    component: (componentSlug: string) => call<{ component: ComponentRecord }>("components.get", { ...S(), componentSlug }).then((r) => r.component),
    createComponent: (input: CreateComponentInput) => call<{ component: ComponentRecord }>("components.create", S(), { body: input }).then((r) => r.component),
    updateComponent: (componentSlug: string, input: UpdateComponentInput) =>
      call<{ component: ComponentRecord }>("components.update", { ...S(), componentSlug }, { body: { clearFields: [], ...input }, query: { confirmBreakingChange: input.confirmBreakingChange || undefined } }).then((r) => r.component),
    deleteComponent: (componentSlug: string) => call<{ deleted: boolean; slug: string }>("components.delete", { ...S(), componentSlug }),
  };

  const content = {
    schema: () => schema.get(),
    list: (postType: string) => listEntries(postType),
    /** One page of a collection, with Core's own filters and search. */
    page: (postType: string, query: { status?: string; locale?: string; q?: string; sort?: string; limit?: number; cursor?: string; filter?: string; includeTrashed?: boolean } = {}) =>
      call<{ entries: AdminEntry[]; nextCursor?: string; hasMore: boolean }>("entries.list", { ...S(), postType }, { query }).then((r): Page<AdminEntry> => ({ items: r.entries ?? [], nextCursor: r.nextCursor, hasMore: r.hasMore })),
    trashed: (postType: string) => listEntries(postType, { status: "trashed", includeTrashed: "true" }).then((list) => list.filter((e) => e.status === "trashed" || e.trashedAt)),
    /**
     * `locale` (here and below): the entry's language, as `?locale=`. Core finds an entry by id in any
     * language, but a singleton, a slug and a new entry are per language. Left out, Core uses the
     * site's default language: Studio leaves it out on single-language sites.
     */
    singleton: (slug: string, locale?: string) => call<{ entry: AdminEntry }>("singletons.get", { ...S(), slug }, { query: { locale } }).then((r) => r.entry),
    get: (postType: string, id: string, locale?: string) => call<{ entry: AdminEntry }>("entries.get", D(postType, id), { query: { locale } }).then((r) => r.entry),
    /** A new draft; in another language with `locale`, as a translation with the source's `translationGroupId`. */
    create: (
      postType: string,
      data: Data,
      slug?: string,
      { dryRun = false, idempotencyKey, locale, translationGroupId }: { dryRun?: boolean; idempotencyKey?: string; locale?: string; translationGroupId?: string } = {},
    ) => {
      const idem = idempotencyKey ?? (dryRun ? undefined : `studio-${typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`}`);
      return call<{ entry: AdminEntry }>("entries.create", { ...S(), postType }, {
        body: { data, ...(slug ? { slug } : {}), ...(locale ? { locale } : {}), ...(translationGroupId ? { translationGroupId } : {}) },
        query: { dryRun: dryRun || undefined },
        headers: idem ? { "Idempotency-Key": idem } : {},
      }).then((r) => r.entry);
    },
    /**
     * A JSON merge patch of the draft: nested objects merge, arrays are replaced and `null` clears a
     * field. `expectedVersion` makes Core refuse the write when someone else saved in between.
     */
    patch: (postType: string, id: string, singleton: boolean, body: { expectedVersion: number; data?: Data; slug?: string; commitMessage?: string; unpublishAt?: string; clearUnpublishAt?: boolean }, locale?: string) =>
      call<UpdateEntryResult>(singleton ? "singletons.update" : "entries.update", singleton ? { ...S(), slug: postType } : D(postType, id), { body, query: { locale }, headers: { "X-Null-Semantics": "clear" } }).then((r) => r.entry as AdminEntry),
    /** Up to 50 creates, updates and transitions of one post type in one request (Core's MaxBatchItems). */
    batch: (postType: string, items: BatchItem[], idempotencyKey?: string) => {
      const idem = idempotencyKey ?? `studio-batch-${typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`}`;
      return call<{ results: BatchItemResult[] }>("entries.batch", { ...S(), postType }, { body: { items }, headers: { "Idempotency-Key": idem } }).then((r) => r.results ?? []);
    },
    /** Entries a reference field may point to, searched by Core. */
    referenceOptions: (postType: string, fieldKey: string, query: { q?: string; target?: string; limit?: number; cursor?: string } = {}) =>
      call<ReferenceOptions>("entries.referenceOptions", { ...S(), postType, fieldKey }, { query }),
    publish: (postType: string, id: string, expectedVersion: number, extra: { unpublishAt?: string; clearUnpublishAt?: boolean; commitMessage?: string } = {}, locale?: string) =>
      call<{ entry: AdminEntry }>("entries.publish", E(postType, id), { body: { expectedVersion, ...extra }, query: { locale } }).then((r) => r.entry),
    schedule: (postType: string, id: string, input: { expectedVersion: number; scheduledAt: string; unpublishAt?: string; commitMessage?: string }, locale?: string) =>
      call<{ entry: AdminEntry }>("entries.schedule", E(postType, id), { body: input, query: { locale } }).then((r) => r.entry),
    unpublish: (postType: string, id: string, expectedVersion: number, locale?: string) =>
      call<{ entry: AdminEntry }>("entries.unpublish", E(postType, id), { body: { expectedVersion, confirmUnpublish: true }, query: { locale } }).then((r) => r.entry),
    archive: (postType: string, id: string, expectedVersion: number, locale?: string) =>
      call<{ entry: AdminEntry }>("entries.archive", E(postType, id), { body: { expectedVersion, confirmUnpublish: true }, query: { locale } }).then((r) => r.entry),
    trash: (postType: string, id: string, expectedVersion: number, published: boolean, { permanent = false, locale }: { permanent?: boolean; locale?: string } = {}) =>
      call<unknown>("entries.trash", D(postType, id), { query: { expectedVersion, confirmUnpublish: published || undefined, permanent: permanent || undefined, locale } }),
    restore: (postType: string, id: string, expectedVersion: number, locale?: string) => call<{ entry: AdminEntry }>("entries.restore", E(postType, id), { body: { expectedVersion }, query: { locale } }).then((r) => r.entry),
    versions: (postType: string, id: string, locale?: string) => call<{ versions: EntryVersion[] }>("entries.versions", E(postType, id), { query: { limit: 50, locale } }).then((r) => r.versions ?? []),
    diff: (postType: string, id: string, from: number, to: number, locale?: string) =>
      call<{ diff: { summary?: Record<string, number>; fields?: FieldDiff[] } }>("entries.versionDiff", { ...E(postType, id), from, to }, { query: { locale } }).then((r) => r.diff),
    restoreVersion: (postType: string, id: string, version: number, expectedVersion: number, locale?: string) =>
      call<{ entry: AdminEntry }>("entries.restoreVersion", { ...E(postType, id), version }, { body: { expectedVersion }, query: { locale } }).then((r) => r.entry),
    /** A short-lived token that lets the site render this draft. */
    previewToken: (postType: string, id: string, input: { ttlSeconds?: number; locale?: string } = {}) => call<PreviewToken>("entries.previewToken", E(postType, id), { body: input }),
    presence: (postType: string, id: string, singleton: boolean, locale?: string) =>
      call<{ entryId: string; editors: PresenceEditor[] }>(singleton ? "singletons.presence" : "entries.presence", singleton ? { ...S(), slug: postType } : E(postType, id), { query: { locale } }).then((r) => r.editors ?? []),
    /** A ticket for the live co-editing socket (`collabSocketUrl`). */
    collabToken: (postType: string, id: string, singleton: boolean, locale?: string) =>
      call<CollabTicket>(singleton ? "singletons.collabToken" : "entries.collabToken", singleton ? { ...S(), slug: postType } : E(postType, id), { body: {}, query: { locale } }),
    collabSocketUrl: (postType: string, id: string, singleton: boolean, ticket: string, locale?: string, wsTicket?: string) => {
      const path = singleton ? endpoint("singletons.collab", { ...S(), slug: postType }, { ticket, locale, ws_ticket: wsTicket }) : endpoint("entries.collab", E(postType, id), { ticket, locale, ws_ticket: wsTicket });
      if (transport) {
        const u = new URL(`${transport.corePrefix}${path}`);
        u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
        return u.href;
      }
      return `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}${path}`;
    },
  };

  const media = {
    list: () =>
      allPages<MediaAsset>((cursor) => call<{ assets: MediaAsset[]; nextCursor?: string; hasMore?: boolean }>("media.list", S(), { query: { limit: 100, cursor } }).then((r) => ({ ...r, items: r.assets }))),
    get: (id: string) => call<{ asset: MediaAsset }>("media.get", { ...S(), id }).then((r) => r.asset),
    /** Uploads with progress (XMLHttpRequest: fetch has no upload progress). */
    upload(file: File, onProgress?: (fraction: number) => void): Promise<MediaAsset> {
      const form = new FormData();
      form.append("file", file, file.name);
      const url = resolveUrl(endpoint("media.upload", S()));
      const xhr = () =>
        new Promise<{ status: number; body: string }>((resolve, reject) => {
          const req = new XMLHttpRequest();
          req.open("POST", url);
          req.withCredentials = !transport;
          req.setRequestHeader("Accept", "application/json");
          const authHeader = transport?.getAuthHeader();
          if (authHeader) req.setRequestHeader("Authorization", authHeader);
          req.upload.onprogress = (e) => e.lengthComputable && onProgress?.(e.loaded / e.total);
          req.onload = () => resolve({ status: req.status, body: req.responseText });
          req.onerror = () => reject(new ApiError("OvertCMS is not reachable. Check your connection.", 0, "network"));
          req.send(form);
        });
      return xhr()
        .then(async (res) => (res.status === 401 && (await refresh()) ? xhr() : res))
        .then(async (res) => {
          if (res.status >= 200 && res.status < 300) {
            notifyCoreMutation("media.upload");
            return (JSON.parse(res.body) as { asset: MediaAsset }).asset;
          }
          throw await failure(new Response(res.body, { status: res.status }));
        });
    },
    /**
     * Direct-to-storage upload for large files: an intent, the bytes PUT where Core says (its own
     * route with a one-time token on local storage, a presigned address on S3), with progress,
     * then complete.
     */
    async uploadDirect(file: File, onProgress?: (fraction: number) => void): Promise<MediaAsset> {
      const intent = await call<UploadIntent>("media.uploadIntent", S(), { body: { filename: file.name, contentType: file.type || "application/octet-stream", byteSize: file.size } });
      const target = intent.upload;
      const id = intent.asset?.id;
      if (!target || !id) throw new ApiError("Core did not give an upload address.", 0, "upload_intent");
      const isRelative = target.url.startsWith("/");
      const uploadUrl = isRelative ? resolveUrl(target.url) : target.url;
      const sameOrigin = !transport && (isRelative || new URL(target.url, location.href).origin === location.origin);
      await new Promise<void>((resolve, reject) => {
        const req = new XMLHttpRequest();
        req.open(target.method || "PUT", uploadUrl);
        req.withCredentials = sameOrigin;
        if (isRelative && transport) {
          const authHeader = transport.getAuthHeader();
          if (authHeader) req.setRequestHeader("Authorization", authHeader);
        }
        for (const [k, v] of Object.entries(target.headers ?? {})) req.setRequestHeader(k, v);
        req.upload.onprogress = (e) => e.lengthComputable && onProgress?.(e.loaded / e.total);
        req.onload = () => (req.status >= 200 && req.status < 300 ? resolve() : reject(new ApiError(`The upload failed (${req.status}).`, req.status, "upload_failed")));
        req.onerror = () => reject(new ApiError("The upload could not reach storage.", 0, "network"));
        req.send(file);
      });
      return call<{ asset: MediaAsset }>("media.complete", { ...S(), id }, { body: {} }).then((r) => r.asset);
    },
    /** Imports a file from a public URL. */
    sideload: (input: { url: string; filename?: string; alt?: string; caption?: string; title?: string; credit?: string; focalPoint?: { x: number; y: number } }) => call<{ asset: MediaAsset }>("media.upload", S(), { body: input }).then((r) => r.asset),
    /** Direct-to-storage uploads: an intent, the bytes (PUT), then complete. */
    uploadIntent: (input: { filename: string; contentType: string; byteSize: number; alt?: string; caption?: string }) => call<UploadIntent>("media.uploadIntent", S(), { body: input }),
    putBytes: (id: string, token: string, bytes: Blob) => call<unknown>("media.putBytes", { ...S(), id }, { query: { token }, body: bytes, headers: { "Content-Type": "application/octet-stream" } }),
    complete: (id: string) => call<{ asset: MediaAsset }>("media.complete", { ...S(), id }, { body: {} }).then((r) => r.asset),
    update: (id: string, input: { defaultAlt?: string; defaultCaption?: string; defaultTitle?: string; credit?: string; focalPoint?: { x: number; y: number }; clearFields?: string[] }) =>
      call<{ asset: MediaAsset }>("media.update", { ...S(), id }, { body: { clearFields: [], ...input } }).then((r) => r.asset),
    remove: (id: string, { force = false }: { force?: boolean } = {}) => call<unknown>("media.delete", { ...S(), id }, { query: { force: force || undefined } }),
  };

  const webhooks = {
    list: () => call<{ webhooks: Webhook[] }>("webhooks.list", S()).then((r) => r.webhooks ?? []),
    get: (id: string) => call<{ webhook: Webhook }>("webhooks.get", { ...S(), id }).then((r) => r.webhook),
    /** The signing secret is in the answer once. Needs a fresh second step. */
    create: (input: CreateWebhookInput) => call<{ webhook?: Webhook; signingSecret: string }>("webhooks.create", S(), { body: input }),
    update: (id: string, input: UpdateWebhookInput) => call<{ webhook?: Webhook; signingSecret?: string }>("webhooks.update", { ...S(), id }, { body: input }),
    remove: (id: string) => call<{ deleted: boolean; id: string }>("webhooks.delete", { ...S(), id }),
    /** Sends a test delivery now. */
    test: (id: string) => call<{ delivery: WebhookDelivery }>("webhooks.test", { ...S(), id }, { body: {} }).then((r) => r.delivery),
    deliveries: (id: string, query: { status?: string; limit?: number; cursor?: string } = {}) =>
      call<{ deliveries: WebhookDelivery[]; nextCursor?: string; hasMore: boolean }>("webhooks.deliveries", { ...S(), id }, { query }).then((r): Page<WebhookDelivery> => ({ items: r.deliveries ?? [], nextCursor: r.nextCursor, hasMore: r.hasMore })),
    replay: (id: string, deliveryId: string) => call<{ delivery: WebhookDelivery }>("webhooks.replay", { ...S(), id, deliveryId }, { body: {} }).then((r) => r.delivery),
  };

  const F = (id: string) => ({ ...S(), id });
  const forms = {
    /** Newest first, each with its counts. */
    list: () => call<{ forms: Form[] }>("forms.list", S()).then((r) => r.forms ?? []),
    /** `id`: a form's id or slug, here and below. */
    get: (id: string) => call<{ form: Form }>("forms.get", F(id)).then((r) => r.form),
    create: (input: CreateFormInput) => call<{ form: Form }>("forms.create", S(), { body: input }).then((r) => r.form),
    update: (id: string, input: UpdateFormInput) => call<{ form: Form }>("forms.update", F(id), { body: input }).then((r) => r.form),
    /** Deletes the form and everything visitors sent through it. */
    remove: (id: string) => call<{ deleted: boolean; id: string }>("forms.delete", F(id)),
    submissions: (id: string, query: SubmissionQuery & { limit?: number; cursor?: string } = {}) => call<SubmissionPage>("forms.submissions", F(id), { query: { ...query } }),
    submission: (id: string, submissionId: string) => call<{ submission: FormSubmission }>("forms.submission", { ...F(id), submissionId }).then((r) => r.submission),
    updateSubmission: (id: string, submissionId: string, input: { status?: SubmissionStatus; starred?: boolean; notes?: string }) =>
      call<{ submission: FormSubmission }>("forms.updateSubmission", { ...F(id), submissionId }, { body: input }).then((r) => r.submission),
    removeSubmission: (id: string, submissionId: string) => call<{ deleted: boolean; id: string }>("forms.deleteSubmission", { ...F(id), submissionId }),
    /** One action on up to 200 submissions. */
    bulk: (id: string, action: SubmissionBulkAction, ids: string[]) => call<{ affected: number; action: string }>("forms.bulkSubmissions", F(id), { body: { action, ids } }),
    /** Every submission that matches, as a file. */
    export: (id: string, format: SubmissionExportFormat, query: SubmissionQuery = {}) => download("forms.exportSubmissions", F(id), { format, ...query }, format),
  };

  return { site, portable, apiKeys, schema, content, media, webhooks, forms };
}

/** The site-scoped API for any site (the Sites directory, imports into another site). */
export const siteApi = (slug: string) => siteScoped(() => slug);

const workspace = siteScoped(currentSite);
/** The workspace site's settings, visibility, redirects and agent switch, plus the sites list. */
export const sites = {
  list: () => call<{ defaultSiteSlug: string; sites: SiteInfo[] }>("sites.list", {}),
  // The desktop app makes, deletes and restores a local site together with its folder (`desktop.*LocalSite`),
  // and Cloud through its own API; these are Core's half alone.
  create: (input: { slug: string; name: string }) => call<{ site: SiteInfo }>("sites.create", {}, { body: input }).then((r) => r.site),
  remove: (slug: string, { permanent = false }: { permanent?: boolean } = {}) => call<{ site?: SiteInfo; purged?: boolean }>("sites.delete", { siteSlug: slug }, { query: { permanent: permanent || undefined } }),
  restore: (slug: string) => call<{ site: SiteInfo }>("sites.restore", { siteSlug: slug }, { body: {} }).then((r) => r.site),
  trash: () => call<{ sites: Array<SiteInfo & { deletedAt?: string }> }>("sites.trash", {}).then((r) => r.sites ?? []),
  ...workspace.site,
};
export const { portable, apiKeys, schema, content, media, webhooks, forms } = workspace;

/** Where each asset's file is served, as Core reports it (its own media route or a CDN). */
const assetUrls = new Map<string, string>();
export function rememberAssetUrls(assets: { id: string; url?: string }[]) {
  for (const a of assets) if (typeof a.url === "string" && /^(\/|https?:\/\/)/i.test(a.url)) assetUrls.set(a.id, a.url);
}
/** Forgets the previous site's asset addresses (switching sites). */
export function forgetAssetUrls() {
  assetUrls.clear();
}
/** An asset's file address: Core's `url` for it, else Core's public media route (proxied, relative). */
export const mediaSrc = (assetId: string) => {
  const site = currentSite();
  const withSite = (url: string) => {
    if (!site || site === "default" || !url.startsWith("/delivery/v1/media/") || /[?&]site=/.test(url)) return url;
    return `${url}${url.includes("?") ? "&" : "?"}site=${encodeURIComponent(site)}`;
  };
  const known = assetUrls.get(assetId);
  if (known) return withSite(known);
  const rel = withSite(`/delivery/v1/media/${encodeURIComponent(assetId)}`);
  return transport?.mediaOrigin ? `${transport.mediaOrigin}${rel}` : rel;
};
/** The same, absolute, for the canvas on another origin. */
export const mediaHref = (assetId: string) => new URL(mediaSrc(assetId), location.origin).href;

// Delivery ----------------------------------------------------------------------------------

export const delivery = {
  /** The open site's public visibility payload (Delivery reads `?site=`; Core's default site otherwise). */
  visibility: (site = currentSite()) => api<Data>(`/delivery/v1/visibility?site=${encodeURIComponent(site)}`).catch(() => null),
};

// Runtime configuration -----------------------------------------------------------------------

export interface StudioConfig {
  /** Legacy canvas URL override (deprecated in favor of direct live preview). */
  canvasUrl?: string;
  /** Direct live preview URL of the site (e.g. `http://localhost:4321` or Cloud preview URL). */
  previewUrl?: string;
  /** Whether the local/cloud Astro client workspace API is available for code editing. */
  workspaceEnabled?: boolean;
  /** Colours for sites without a canvas manifest: `{ light: ThemeTokens, dark: ThemeTokens }`. */
  theme?: unknown;
  /** `STUDIO_DEMO`: start with the keyless demo assistant on, until the person turns it off. */
  demo?: boolean;
  /** Managed Cloud API origin (e.g. `https://api.overtcms.com`). */
  cloudApiUrl?: string;
  /** Managed Cloud Dashboard origin (e.g. `https://app.overtcms.com`). */
  cloudAppUrl?: string;
  /** Set when the desktop app serves Studio (src-tauri/): its version and the active connection. */
  desktop?: DesktopInfo;
}

/** `/studio-config.json`, written from the environment by nginx (or the Vite servers) at start. */
export async function loadConfig(): Promise<StudioConfig> {
  try {
    const res = await fetch("/studio-config.json", { cache: "no-store", credentials: "same-origin" });
    if (!res.ok) return {};
    const raw = (await res.json()) as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
    let theme: unknown = raw.theme;
    if (typeof theme === "string") {
      try {
        theme = theme.trim() ? JSON.parse(theme) : undefined;
      } catch {
        theme = undefined;
      }
    }
    const demo = raw.demo === true || /^(on|true|1|yes)$/i.test(str(raw.demo) ?? "");
    const workspaceEnabled = raw.workspaceEnabled === true;
    return {
      canvasUrl: str(raw.canvasUrl),
      previewUrl: str(raw.previewUrl),
      workspaceEnabled,
      theme,
      demo,
      cloudApiUrl: str(raw.cloudApiUrl),
      cloudAppUrl: str(raw.cloudAppUrl),
      desktop: readDesktopInfo(raw),
    };
  } catch {
    return {};
  }
}
