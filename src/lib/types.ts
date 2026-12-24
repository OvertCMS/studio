/**
 * Shapes of OvertCMS Core's Admin API, as its Go handlers write them (and its `openapi.json`
 * describes them). Optional where Core may leave a field out.
 */

export type Data = Record<string, unknown>;

export type EntryStatus = "draft" | "published" | "scheduled" | "archived" | "trashed";

export interface AdminEntry {
  id: string;
  postTypeSlug: string;
  /** The entry's language (one of the site's locales). */
  locale?: string;
  /** Shared by an entry's translations; empty on a source no translation was made from yet. */
  translationGroupId?: string;
  status: EntryStatus;
  slug: string;
  lastPublishedSlug?: string;
  draftSlug?: string;
  publicUrl?: string;
  version: number;
  etag?: string;
  draftData: Data;
  publishedData?: Data | null;
  displayLabel?: string;
  publishedAt?: string;
  scheduledAt?: string;
  unpublishAt?: string;
  trashedAt?: string;
  /** Who created it: an actor (Core today) or, from older Cores, an id. */
  createdBy?: Actor | string;
  updatedBy?: Actor | string;
  createdAt: string;
  updatedAt: string;
}

export interface SelectOption {
  value: string;
  label: string;
  instruction?: string;
}

export interface FieldUI {
  group?: string;
  order?: number;
  placeholder?: string;
  width?: "full" | "half" | string;
}

export interface FieldConstraints {
  maxLength?: number;
  minLength?: number;
  maxItems?: number;
  minItems?: number;
  min?: number;
  max?: number;
  integer?: boolean;
  multiple?: boolean;
  targets?: string[];
  options?: SelectOption[];
  componentRef?: string;
  fields?: Field[];
  format?: string;
  pattern?: string;
  uniqueItems?: boolean;
  allowedMimeTypes?: string[];
  requireAlt?: boolean;
  allowCustom?: boolean;
  step?: number;
  maxLines?: number;
  allowRelative?: boolean;
  allowedComponents?: string[];
  lengthUnit?: string;
  strictness?: string;
  integrity?: string;
  of?: {
    type?: string;
    componentRef?: string;
    fields?: Field[];
    constraints?: FieldConstraints;
    variants?: Variant[];
  };
}

export interface Field {
  fieldId?: string;
  key: string;
  label: string;
  type: string;
  instruction?: string;
  description?: string;
  required?: boolean;
  requiredOn?: string;
  writable?: boolean;
  readOnly?: boolean;
  sortable?: boolean;
  defaultValue?: unknown;
  constraints?: FieldConstraints;
  ui?: FieldUI;
}

export interface Variant {
  type: string;
  label: string;
  instruction?: string;
  componentRef?: string;
  fields?: Field[];
}

export interface Component {
  slug: string;
  label: string;
  instruction?: string;
  fields: Field[];
}

export interface PostType {
  slug: string;
  singularName: string;
  pluralName: string;
  kind: "collection" | "singleton";
  instruction?: string;
  capabilities?: { draft?: boolean; publish?: boolean; schedule?: boolean; delete?: boolean; localize?: boolean };
  urlTemplate?: string;
  displayField?: string;
  slugSourceField?: string;
  fields: Field[];
}

export interface Schema {
  components: Component[];
  postTypes: PostType[];
}

export interface MediaAsset {
  id: string;
  kind: "image" | "audio" | "video" | "document";
  mimeType: string;
  filename: string;
  byteSize: number;
  width?: number;
  height?: number;
  durationMs?: number;
  url: string;
  status: string;
  defaultAlt?: string;
  defaultCaption?: string;
  defaultTitle?: string;
  credit?: string;
  /** Where the subject is, 0–1 from the left and the top; crops keep it in view. */
  focalPoint?: { x: number; y: number };
  createdAt: string;
}

/** An image, video, audio or file field value. */
export interface MediaValue {
  assetId: string;
  alt?: string;
  caption?: string;
}

export type Role = "owner" | "admin" | "editor" | "writer" | "viewer";

export interface User {
  id: string;
  organizationId?: string;
  email: string;
  displayName?: string;
  role?: Role | string;
  allowedPostTypes?: string[];
  status?: string;
  avatarAssetId?: string;
  bio?: string;
  title?: string;
  timezone?: string;
  locale?: string;
  linkedAuthorEntryId?: string;
  oidcSubject?: string;
  passwordChangeRecommended?: boolean;
  mfaEnabled?: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface SiteInfo {
  id?: string;
  organizationId?: string;
  slug: string;
  name: string;
  baseUrl?: string;
  timezone?: string;
  defaultLocale?: string;
  locales?: string[];
  instruction?: string;
  agentWritesPaused?: boolean;
  metadataVersion?: number;
  schemaVersion?: number;
  schemaFingerprint?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface Issue {
  field?: string;
  label?: string;
  code?: string;
  message: string;
  instruction?: string;
}

export interface Invitation {
  id: string;
  email: string;
  role: string;
  allowedPostTypes?: string[];
  status: string;
  expiresAt: string;
  createdAt: string;
}

export interface Redirect {
  id: string;
  fromPath: string;
  toPath: string;
  entryId?: string;
  statusCode: number;
  createdAt?: string;
}

export interface EntryVersion {
  id: string;
  version: number;
  status: string;
  dataSnapshot: Data;
  diffSummary?: string;
  commitMessage?: string;
  actor?: { type?: string; id?: string; name?: string; email?: string; displayName?: string };
  createdAt: string;
}

export interface FieldDiff {
  path?: string;
  field?: string;
  key?: string;
  label?: string;
  change?: string;
  kind?: string;
  before?: unknown;
  after?: unknown;
  from?: unknown;
  to?: unknown;
}

export interface PresenceEditor {
  userId: string;
  name?: string;
  email?: string;
  role?: string;
  color?: string;
  activeField?: string;
  lastSeenAt?: string;
}

export interface Visibility {
  seo: {
    allowIndexing: boolean;
    titleTemplate: string;
    defaultDescription: string;
    defaultOgImageAssetId: string;
    twitterHandle: string;
    robots: { includeSitemapDirective: boolean; disallowPaths: string[]; customRules: string };
    sitemap: { enabled: boolean; defaultChangeFreq: string; defaultPriority: number };
    rss: { enabled: boolean; title: string; description: string; maxItems: number };
  };
  aeo: {
    enabled: boolean;
    summary: string;
    customMarkdown: string;
    llmsTxtEnabled: boolean;
    llmsFullEnabled: boolean;
    maxFullEntries: number;
    crawlerPolicy: string;
    customBotRules?: Record<string, string>;
    entity: { type: string; name: string; logoAssetId: string; sameAs: string[] };
  };
  models: Record<string, { includeInSitemap?: boolean; includeInRss?: boolean; includeInLlmsTxt?: boolean; includeInLlmsFull?: boolean; changeFreq?: string; priority?: number; summaryField?: string; bodyField?: string }>;
}

export interface VisibilityView {
  siteSlug: string;
  siteName: string;
  baseUrl: string;
  visibility: Visibility;
  models: {
    slug: string;
    singularName?: string;
    pluralName?: string;
    kind?: string;
    urlTemplate?: string;
    effective?: { includeInSitemap?: boolean; includeInRss?: boolean; includeInLlmsTxt?: boolean; includeInLlmsFull?: boolean };
    override?: Visibility["models"][string];
  }[];
  endpoints: Record<string, string>;
  redirectsCount: number;
}

// Everything below: the rest of the Admin API (team, audit, keys, schema, webhooks, portability).

export type ActorKind = "user" | "api_key" | "mcp" | "system";

export interface Actor {
  kind: ActorKind;
  id: string;
  name: string;
}

/** Core's error body: `{ "error": ApiErrorBody }`. */
export interface ApiErrorBody {
  code: string;
  message: string;
  retryable?: boolean;
  applied?: boolean;
  issues?: Issue[];
  details?: Record<string, unknown>;
}

export interface Session {
  id: string;
  userId?: string;
  mfaVerifiedAt?: string | null;
  expiresAt?: string;
  createdAt?: string;
  [key: string]: unknown;
}

export interface ManagedInfo {
  enabled: boolean;
  plan?: string;
  dashboardUrl?: string;
}

/** `GET /auth/me`. */
export interface Me {
  user: User;
  session?: Session | null;
  hasMfaEnabled?: boolean;
  mfaVerifiedAt?: string | null;
  managed?: ManagedInfo;
}

export type SecondFactor = "totp" | "recovery_code" | "webauthn";

export interface WebAuthnAssertion {
  credentialId: string;
  clientDataJson: string;
  authenticatorData: string;
  signature: string;
}

export interface WebAuthnChallenge {
  challenge: string;
  rpId?: string;
  origin?: string;
  allowCredentialIds?: string[];
}

export interface WebAuthnCredential {
  id: string;
  userId?: string;
  credentialId: string;
  label: string;
  signCount?: number;
  createdAt: string;
  lastUsedAt?: string;
}

export interface StepUpInput {
  method: SecondFactor;
  totpCode?: string;
  recoveryCode?: string;
  webauthn?: WebAuthnAssertion;
}

export interface StepUpResult {
  accessToken?: string;
  mfaVerifiedAt: string;
}

export type MfaPolicy = "optional" | "required_for_publishers_and_admins" | "required_for_all";

export interface Organization {
  id: string;
  slug: string;
  name: string;
  mfaPolicy: MfaPolicy | string;
  notifications: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface UpdateOrganizationInput {
  name?: string;
  mfaPolicy?: MfaPolicy;
  notifications?: Record<string, unknown>;
}

export interface SeatUsage {
  maxUsers: number;
  activeUsers: number;
  pendingInvites: number;
  remaining: number;
}

export interface UpdateUserProfileInput {
  displayName?: string;
  avatarAssetId?: string;
  bio?: string;
  title?: string;
  timezone?: string;
  locale?: string;
  linkedAuthorEntryId?: string;
}

export interface UpdateUserRoleInput {
  role?: Role;
  allowedPostTypes?: string[];
  status?: "active" | "suspended" | string;
}

export interface CreateInvitationResult {
  invitation?: Invitation;
  inviteToken: string;
  emailSent: boolean;
  emailError?: string;
}

export interface AuditLog {
  id: string;
  organizationId: string;
  siteId?: string;
  actorKind: ActorKind;
  actorId: string;
  actorName: string;
  action: string;
  resourceType: string;
  resourceId?: string;
  diffSummary: unknown;
  ipAddress?: string;
  userAgent?: string;
  idempotencyKey?: string;
  createdAt: string;
}

export interface AuditQuery {
  siteId?: string;
  action?: string;
  actorId?: string;
  resourceType?: string;
  resourceId?: string;
  limit?: number;
  cursor?: string;
}

export interface Page<T> {
  items: T[];
  nextCursor?: string;
  hasMore: boolean;
}

export type ApiKeyPreset = "public_read" | "agent_drafter" | "agent_publisher" | "schema_admin";

export type ApiKeyScope =
  | "delivery:read"
  | "schema:read"
  | "schema:write"
  | "site:read"
  | "site:write"
  | "entries:read"
  | "entries:write"
  | "entries:publish"
  | "entries:delete"
  | "media:read"
  | "media:write"
  | "media:delete"
  | "forms:read"
  | "forms:write"
  | "forms:submit"
  | "form_submissions:read";

export interface ApiKey {
  id: string;
  siteId: string;
  name: string;
  keyPrefix: string;
  preset: ApiKeyPreset | string;
  scopes: string[];
  /** Post type slug → access ("read", "write"...). Empty: every post type. */
  allowedPostTypes: Record<string, string>;
  allowedIps: string[];
  rateLimitRpm: number;
  dailyWriteCap: number;
  dailyMediaBytesCap: number;
  expiresAt?: string;
  lastUsedAt?: string;
  revokedAt?: string;
  createdBy: string;
  createdAt: string;
}

export interface CreateApiKeyInput {
  name: string;
  env?: "live" | "test" | string;
  preset: ApiKeyPreset;
  scopes?: ApiKeyScope[];
  allowedPostTypes?: Record<string, string>;
  allowedIps?: string[];
  rateLimitRpm?: number;
  dailyWriteCap?: number;
  dailyMediaBytesCap?: number;
  expiresAt?: string;
}

export interface CreateApiKeyResult {
  apiKey?: ApiKey;
  /** Shown once. */
  plaintextKey: string;
}

export const WEBHOOK_EVENTS = [
  "*",
  "entry.created",
  "entry.updated",
  "entry.published",
  "entry.unpublished",
  "entry.scheduled",
  "entry.archived",
  "entry.trashed",
  "entry.purged",
  "schema.updated",
  "site.updated",
  "site.visibility.updated",
  "redirect.updated",
  "redirect.deleted",
  "media.created",
  "media.deleted",
  "form.created",
  "form.updated",
  "form.deleted",
  "form.submitted",
] as const;

export interface Webhook {
  id: string;
  siteId: string;
  name: string;
  url: string;
  /** Names of the custom headers (their values are never returned). */
  headerKeys?: string[];
  events: string[];
  enabled: boolean;
  version: number;
  createdBy?: string;
  createdAt: string;
  updatedAt: string;
  payloadTemplate?: string;
}

// Headless forms (Core 0.4) ---------------------------------------------------------------------

/** active: takes submissions; paused: refuses them for now; closed: refuses them for good. */
export type FormStatus = "active" | "paused" | "closed";
export type FormFieldType = "text" | "textarea" | "email" | "url" | "tel" | "number" | "boolean" | "date" | "select" | "multi_select" | "json";

/** A field a form expects. Optional: a form takes any fields unless its settings are strict. */
export interface FormField {
  key: string;
  label?: string;
  type?: FormFieldType;
  required?: boolean;
  hidden?: boolean;
  options?: string[];
}

/** Core leaves out empty and zero values. */
export interface FormSettings {
  honeypotField?: string;
  minSubmitMs?: number;
  strictFields?: boolean;
  allowedOrigins?: string[];
  redirectUrl?: string;
  successMessage?: string;
  rateLimitPerMinute?: number;
  maxSubmissions?: number;
  storeRawIp?: boolean;
  requireApiKey?: boolean;
  notifyEmails?: string[];
  captchaProvider?: "" | "turnstile" | "hcaptcha";
  captchaSiteKey?: string;
}

export interface FormCounts {
  total: number;
  new: number;
  read: number;
  spam: number;
  archived: number;
  starred: number;
}

export interface Form {
  id: string;
  siteId: string;
  slug: string;
  name: string;
  description?: string;
  status: FormStatus;
  fields?: FormField[];
  settings?: FormSettings;
  /** Core has a CAPTCHA secret for it. The secret itself is never sent back. */
  hasCaptchaSecret?: boolean;
  version: number;
  createdBy?: string;
  createdAt: string;
  updatedAt: string;
  submissionCounts?: FormCounts;
  lastSubmissionAt?: string;
}

export interface CreateFormInput {
  slug: string;
  name: string;
  description?: string;
  status?: FormStatus;
  fields?: FormField[];
  settings?: FormSettings;
  captchaSecret?: string;
}

/** Only what is given changes; `fields` is replaced whole. */
export interface UpdateFormInput extends Partial<CreateFormInput> {
  clearCaptchaSecret?: boolean;
  /** Core refuses the change (409 version_conflict) when someone else saved in between. */
  expectedVersion?: number;
}

export type SubmissionStatus = "new" | "read" | "spam" | "archived";

export interface FormSubmission {
  id: string;
  siteId: string;
  formId: string;
  formSlug: string;
  status: SubmissionStatus;
  starred: boolean;
  data: Record<string, unknown>;
  meta?: {
    origin?: string;
    referer?: string;
    userAgent?: string;
    pageUrl?: string;
    locale?: string;
    contentType?: string;
    source?: string;
    spamReason?: string;
    idempotencyKey?: string;
  };
  ipHash?: string;
  rawIp?: string;
  notes?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SubmissionQuery {
  status?: SubmissionStatus;
  starred?: boolean;
  q?: string;
  /** Days, "YYYY-MM-DD" (UTC, both included). */
  from?: string;
  to?: string;
}

export interface SubmissionPage {
  form: Form;
  submissions: FormSubmission[];
  counts: FormCounts;
  /** The form's own fields and every other key recent submissions carry, sorted. */
  discoveredKeys: string[];
  nextCursor?: string;
  hasMore: boolean;
}

export type SubmissionBulkAction = "mark_new" | "mark_read" | "mark_spam" | "archive" | "star" | "unstar" | "delete";
export type SubmissionExportFormat = "csv" | "json" | "ndjson";

export interface CreateWebhookInput {
  name: string;
  url: string;
  events: string[];
  headers?: Record<string, string>;
  enabled?: boolean;
  payloadTemplate?: string;
}

export interface UpdateWebhookInput {
  name?: string;
  url?: string;
  events?: string[];
  headers?: Record<string, string>;
  enabled?: boolean;
  rotateSecret?: boolean;
  payloadTemplate?: string;
}

export interface WebhookDelivery {
  id: string;
  webhookId: string;
  outboxEventId: string;
  eventType: string;
  requestUrl: string;
  payload: unknown;
  status: "pending" | "delivering" | "delivered" | "failed" | "dead_letter" | string;
  httpStatus?: number;
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: string;
  lastError?: string;
  deliveredAt?: string;
  createdAt: string;
  leaseExpiresAt?: string;
  updatedAt?: string;
}

/** A post type or component as Core stores it (with its id, versions and fingerprints). */
export interface PostTypeRecord extends PostType {
  id: string;
  siteId: string;
  instruction?: string;
  capabilities: { draft: boolean; publish: boolean; schedule: boolean; delete: boolean; localize: boolean };
  schemaVersion: number;
  schemaFingerprint: string;
  createdAt: string;
  updatedAt: string;
}

export interface ComponentRecord extends Component {
  id: string;
  siteId: string;
  aiWritable?: boolean;
  schemaVersion: number;
  schemaFingerprint: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreatePostTypeInput {
  slug: string;
  singularName: string;
  pluralName: string;
  kind: "collection" | "singleton";
  instruction: string;
  capabilities?: PostTypeRecord["capabilities"];
  urlTemplate: string;
  displayField: string;
  slugSourceField: string;
  fields: Field[];
}

export interface UpdatePostTypeInput extends Partial<Omit<CreatePostTypeInput, "slug">> {
  clearFields?: string[];
  confirmBreakingChange?: boolean;
}

export interface CreateComponentInput {
  slug: string;
  label: string;
  instruction: string;
  aiWritable?: boolean;
  fields: Field[];
}

export interface UpdateComponentInput extends Partial<Omit<CreateComponentInput, "slug">> {
  clearFields?: string[];
  confirmBreakingChange?: boolean;
}

export interface PostTypeUpdateResult {
  postType: PostTypeRecord;
  drift?: Record<string, unknown>;
}

export interface SchemaVersion {
  id: string;
  postTypeId: string;
  siteId: string;
  version: number;
  schemaFingerprint: string;
  snapshot: unknown;
  createdAt: string;
}

/** `GET /sites/{s}/schema`: the whole contract. */
export interface SiteSchemaContract extends Schema {
  site?: Record<string, unknown>;
  instructionCoverage?: Record<string, unknown>;
  schemaVersion?: number;
  schemaFingerprint?: string;
}

export interface Operation {
  id: string;
  siteId: string;
  idempotencyKey: string;
  actorId?: string;
  method: string;
  path: string;
  requestHash: string;
  status: string;
  responseStatus: number;
  responseBody?: unknown;
  createdAt: string;
  expiresAt: string;
}

export interface ImportSummary {
  dryRun: boolean;
  siteSlug: string;
  siteUpdated: boolean;
  components: number;
  postTypes: number;
  media: number;
  entries: number;
  redirects: number;
  /** Absent before Core 0.4, and when the file has none. */
  forms?: number;
  warnings?: string[];
  errors?: string[];
}

export interface ImportResult {
  valid: boolean;
  summary: ImportSummary;
}

export type VisibilityArtifact = "robots.txt" | "sitemap.xml" | "rss.xml" | "llms.txt" | "llms-full.txt";

export interface VisibilityPreview {
  artifact: string;
  contentType: string;
  enabled: boolean;
  content: string;
  etag: string;
}

export interface SmtpStatus {
  configured: boolean;
  verified: boolean;
  hasAuth?: boolean;
  adminBaseUrl?: string;
  verifiedAt?: string;
  lastError?: string;
  host?: string;
  port?: number;
  from?: string;
  tlsMode?: string;
}

export interface RuntimeStatus {
  version: string;
  planes: string[];
  splitMode: boolean;
  database: { driver: string };
  media: { driver: string; cdnUrlTemplate?: string; maxDirectBytes?: number; maxPresignedBytes?: number; localDir?: string; s3Endpoint?: string; s3Region?: string; s3Bucket?: string; s3ForcePathStyle?: boolean };
  cache: { redisEnabled: boolean };
  cdnPurge: { enabled: boolean; webhookHost?: string; signed: boolean };
  auth: {
    authRequired: boolean;
    deliveryRequireApiKey: boolean;
    cookieSecure: boolean;
    accessTokenTtlSeconds: number;
    refreshTokenTtlSeconds: number;
    stepUpMfaTtlSeconds: number;
    webauthnRpId?: string;
    webauthnRpOrigin?: string;
    oidcEnabled: boolean;
    oidcIssuer?: string;
  };
  worker: { enabled: boolean; pollIntervalSeconds: number; webhookAllowPrivateIps: boolean };
  collab: { enabled: boolean; protocol: string };
  smtp: SmtpStatus;
  managed: ManagedInfo;
}

export interface SmtpVerifyResult {
  verified: boolean;
  testEmailSent: boolean;
  smtp: SmtpStatus;
}

export interface BatchItem {
  op: "create" | "update" | "publish" | "schedule" | "unpublish" | "archive" | "trash" | "restore" | string;
  id?: string;
  slug?: string;
  locale?: string;
  expectedVersion?: number;
  expectedEtag?: string;
  data?: Data;
  clearFields?: string[];
  bodyPatches?: Record<string, Record<string, unknown>[]>;
  nullClears?: boolean;
  status?: string;
  scheduledAt?: string;
  unpublishAt?: string;
  clearUnpublishAt?: boolean;
  confirmUnpublish?: boolean;
  commitMessage?: string;
}

export interface BatchItemResult {
  index: number;
  op: string;
  id?: string;
  status?: string;
  version?: number;
  changed?: boolean;
  error?: ApiErrorBody;
}

export interface ReferenceOption {
  id: string;
  postType: string;
  slug: string;
  displayLabel: string;
  status: string;
}

export interface ReferenceOptions {
  field: string;
  targets: string[];
  items: ReferenceOption[];
  nextCursor?: string;
  hasMore: boolean;
  totalEligible: number;
  suggestedOptions?: ReferenceOption[];
}

export interface PreviewToken {
  token: string;
  entryId: string;
  expiresAt: string;
}

export interface CollabTicket {
  ticket: string;
  expiresAt: string;
  canEdit: boolean;
  wsPath: string;
}

export interface UploadIntent {
  asset?: MediaAsset;
  upload?: { method: string; url: string; headers?: Record<string, string>; expiresAt: string };
}

export interface HtmlWarning {
  code: string;
  message: string;
  tag?: string;
  attr?: string;
}

export interface UpdateEntryResult {
  changed: boolean;
  entry?: AdminEntry;
  warnings?: HtmlWarning[];
  schemaWarnings?: { code: string; message: string; expectedFingerprint: string; currentFingerprint: string }[];
}
