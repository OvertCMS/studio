/**
 * Who may do what, mirroring Core exactly: its roles and capabilities (internal/auth/rbac.go) and
 * the checks its Admin API routes make (internal/plane/admin, internal/plane/httpx/auth.go). Core
 * enforces every rule; Studio only hides and disables what an account cannot do, so nobody is
 * invited to make a change that will be refused.
 *
 * Roles are organization-wide: one role per account, for every site. Two things narrow it:
 * - `allowedPostTypes` (empty or containing "*": all) limits which post types the account may
 *   touch, for every role, owners included (Core's UserAllowedPostType);
 * - an account with such a limit is "restricted" and may not do site-wide work at all: forms, site
 *   settings, visibility, redirects, schema changes, API keys, webhooks, export and import, audit
 *   (Core's requireUnrestrictedAdmin).
 */
import type { ApiKeyPreset, ApiKeyScope, Role, User } from "./types";

export const CAPABILITIES = [
  "entry:read",
  "entry:create",
  "entry:edit_own",
  "entry:edit_all",
  "entry:publish",
  "entry:delete",
  "media:read",
  "media:upload",
  "media:delete",
  "schema:read",
  "schema:manage",
  "form:read",
  "form:manage",
  "form_submission:read",
  "form_submission:manage",
  "api_key:manage",
  "user:manage",
  "audit:read",
  "site:manage",
  "org:manage",
] as const;
export type Capability = (typeof CAPABILITIES)[number];

/** Whether a capability concerns one site's content and settings, or the whole organization. */
export const CAPABILITY_SCOPE: Record<Capability, "site" | "organization"> = {
  "entry:read": "site",
  "entry:create": "site",
  "entry:edit_own": "site",
  "entry:edit_all": "site",
  "entry:publish": "site",
  "entry:delete": "site",
  "media:read": "site",
  "media:upload": "site",
  "media:delete": "site",
  "schema:read": "site",
  "schema:manage": "site",
  "form:read": "site",
  "form:manage": "site",
  "form_submission:read": "site",
  "form_submission:manage": "site",
  "api_key:manage": "site",
  "site:manage": "site",
  "user:manage": "organization",
  "audit:read": "organization",
  "org:manage": "organization",
};

const ENTRY: Capability[] = ["entry:read", "entry:create", "entry:edit_own", "entry:edit_all", "entry:publish", "entry:delete"];
const MEDIA: Capability[] = ["media:read", "media:upload", "media:delete"];

/** Core's roleCapabilities, role by role. */
export const ROLE_CAPABILITIES: Record<Role, readonly Capability[]> = {
  owner: CAPABILITIES,
  admin: CAPABILITIES.filter((c) => c !== "org:manage"),
  editor: [...ENTRY, ...MEDIA, "schema:read", "form:read", "form_submission:read", "form_submission:manage"],
  writer: ["entry:read", "entry:create", "entry:edit_own", "media:read", "media:upload", "schema:read", "form:read", "form_submission:read"],
  viewer: ["entry:read", "media:read", "schema:read", "form:read", "form_submission:read"],
};

export const ROLES: { value: Role; label: string; help: string }[] = [
  { value: "owner", label: "Owner", help: "Everything, including the organization." },
  { value: "admin", label: "Admin", help: "Every site, its settings, keys and schema." },
  { value: "editor", label: "Editor", help: "Edits, publishes and deletes all content and media." },
  { value: "writer", label: "Writer", help: "Writes drafts and uploads media; an editor publishes." },
  { value: "viewer", label: "Viewer", help: "Reads everything, changes nothing." },
];

export const isRole = (role: unknown): role is Role => typeof role === "string" && role in ROLE_CAPABILITIES;

/** Core's RoleHasCapability: an unknown role has nothing. */
export function roleHas(role: string | undefined, cap: Capability): boolean {
  return isRole(role) && ROLE_CAPABILITIES[role].includes(cap);
}

/** Core's UserAllowedPostType: an empty list or "*" allows every post type. */
export function userAllowedPostType(allowed: readonly string[] | undefined, postType: string): boolean {
  if (!allowed || allowed.length === 0) return true;
  return allowed.some((pt) => pt === "*" || pt === postType);
}

/** Core's requireUnrestrictedAdmin: no post type limit (or "*" among them). */
export function isUnrestricted(user: Pick<User, "allowedPostTypes"> | null | undefined): boolean {
  const allowed = user?.allowedPostTypes ?? [];
  return allowed.length === 0 || allowed.some((pt) => pt.trim() === "*");
}

/** Core's CanUserEditEntry: edit_all edits anything; edit_own only what the account created. */
export function canEditEntry(user: User | null | undefined, createdBy: string | undefined): boolean {
  if (!user) return false;
  const role = String(user.role ?? "");
  if (roleHas(role, "entry:edit_all")) return true;
  if (roleHas(role, "entry:edit_own")) return Boolean(user.id && createdBy && user.id === createdBy);
  return false;
}

/** Core's RoleRequiresMFAUnderPolicy. */
export function roleRequiresMfa(policy: string | undefined, role: string | undefined): boolean {
  if (policy === "required_for_all") return true;
  if (policy === "required_for_publishers_and_admins") return role === "owner" || role === "admin" || role === "editor";
  return false;
}

/**
 * Has the account's role this capability, for this post type when one is given? (Core checks the
 * capability, then the post type limit, for entry, schema and presence routes.)
 */
export function can(user: User | null | undefined, cap: Capability, postType?: string): boolean {
  if (!user || !roleHas(String(user.role ?? ""), cap)) return false;
  if (postType !== undefined) return userAllowedPostType(user.allowedPostTypes, postType);
  return true;
}

/**
 * What each Admin API action asks of the account, as Core's route handlers check it: every
 * capability listed, no post type limit when `unrestricted`, the post type's own limit when
 * `postType`, and a fresh second step when `stepUp` (asked for by the API layer, not here).
 */
export interface Policy {
  caps: Capability[];
  unrestricted?: boolean;
  postType?: boolean;
  stepUp?: boolean;
}

export const POLICIES = {
  "entries.read": { caps: ["entry:read"], postType: true },
  "entries.create": { caps: ["entry:create"], postType: true },
  "entries.publish": { caps: ["entry:publish"], postType: true },
  "entries.delete": { caps: ["entry:delete"], postType: true },
  "media.read": { caps: ["media:read"] },
  "media.upload": { caps: ["media:upload"] },
  "media.delete": { caps: ["media:delete"] },
  "schema.read": { caps: ["schema:read"] },
  /** The whole contract (`GET /schema`) needs an unrestricted account. */
  "schema.readAll": { caps: ["schema:read"], unrestricted: true },
  "schema.components": { caps: ["schema:manage"], unrestricted: true },
  "schema.postTypes": { caps: ["schema:manage"], postType: true },
  "schema.deletePostType": { caps: ["schema:manage"], postType: true, stepUp: true },
  "forms.read": { caps: ["form:read"], unrestricted: true },
  "forms.change": { caps: ["form:manage"], unrestricted: true },
  "submissions.read": { caps: ["form_submission:read"], unrestricted: true },
  "submissions.change": { caps: ["form_submission:manage"], unrestricted: true },
  "site.read": { caps: [] },
  "site.update": { caps: ["site:manage"], unrestricted: true },
  "site.visibility": { caps: ["site:manage"] },
  "site.updateVisibility": { caps: ["site:manage"], unrestricted: true },
  "site.visibilityPreview": { caps: ["site:manage"], unrestricted: true },
  "site.pauseAgents": { caps: ["site:manage"], unrestricted: true },
  "site.resumeAgents": { caps: ["site:manage"], unrestricted: true, stepUp: true },
  "site.portable": { caps: ["site:manage"], unrestricted: true },
  "site.import": { caps: ["site:manage"], unrestricted: true, stepUp: true },
  "redirects.read": { caps: ["entry:read"] },
  "redirects.change": { caps: ["site:manage"], unrestricted: true },
  "webhooks.read": { caps: ["site:manage"], unrestricted: true },
  "webhooks.change": { caps: ["site:manage"], unrestricted: true, stepUp: true },
  "apiKeys.read": { caps: ["api_key:manage"] },
  "apiKeys.change": { caps: ["api_key:manage"], unrestricted: true, stepUp: true },
  "system.read": { caps: ["site:manage"] },
  "people.read": { caps: ["user:manage"] },
  /** Roles, access, two-step reset, sessions and password resets of others (owners: see people.owners). */
  "people.change": { caps: ["user:manage"] },
  "people.changeRole": { caps: ["user:manage"], stepUp: true },
  /** Invitations; inviting an owner or an admin also asks for a fresh second step. */
  "people.invite": { caps: ["user:manage"] },
  /** Anything that touches an owner (their role, sessions, an owner invitation) needs org:manage too. */
  "people.owners": { caps: ["user:manage", "org:manage"] },
  /** What a write with an idempotency key did: the account's own writes, or any with audit:read. */
  "operations.read": { caps: ["entry:read"] },
  "org.read": { caps: [] },
  "org.update": { caps: ["org:manage"], stepUp: true },
  "audit.read": { caps: ["audit:read"], unrestricted: true },
} as const satisfies Record<string, Policy>;

export type Action = keyof typeof POLICIES;

/** May the account do this action (on this post type, for the actions limited by post type)? */
export function allows(user: User | null | undefined, action: Action, postType?: string): boolean {
  if (!user) return false;
  const p: Policy = POLICIES[action];
  const role = String(user.role ?? "");
  if (!isRole(role)) return false;
  if (!p.caps.every((c) => roleHas(role, c))) return false;
  if (p.unrestricted && !isUnrestricted(user)) return false;
  if (p.postType && postType !== undefined && !userAllowedPostType(user.allowedPostTypes, postType)) return false;
  return true;
}

// API keys --------------------------------------------------------------------------------------

/** Core's presetScopeMap. */
export const PRESET_SCOPES: Record<ApiKeyPreset, readonly ApiKeyScope[]> = {
  public_read: ["delivery:read", "schema:read", "site:read", "entries:read", "media:read"],
  agent_drafter: ["delivery:read", "schema:read", "site:read", "entries:read", "entries:write", "media:read", "media:write", "forms:read", "forms:submit"],
  agent_publisher: ["delivery:read", "schema:read", "site:read", "entries:read", "entries:write", "entries:publish", "entries:delete", "media:read", "media:write", "media:delete", "forms:read", "forms:submit"],
  schema_admin: [
    "delivery:read",
    "schema:read",
    "schema:write",
    "site:read",
    "site:write",
    "entries:read",
    "entries:write",
    "entries:publish",
    "entries:delete",
    "media:read",
    "media:write",
    "media:delete",
    "forms:read",
    "forms:write",
    "forms:submit",
    "form_submissions:read",
  ],
};

/** Core's APIKeyHasScope: explicit scopes win (blank ones ignored, "*" all); else the preset's. */
export function apiKeyHasScope(preset: string, scopes: readonly string[] | undefined, required: string): boolean {
  const req = required.trim();
  if (!req) return false;
  if (scopes && scopes.length > 0) return scopes.some((s) => s.trim() !== "" && (s.trim() === req || s.trim() === "*"));
  return (PRESET_SCOPES[preset.trim() as ApiKeyPreset] ?? []).includes(req as ApiKeyScope);
}

/** Core's APIKeyAllowsPostType: "write" includes "read"; "*" covers every post type. */
export function apiKeyAllowsPostType(allowed: Record<string, string> | undefined, postType: string, access: "read" | "write"): boolean {
  if (!allowed || Object.keys(allowed).length === 0) return true;
  const level = allowed[postType] ?? allowed["*"];
  if (level === undefined) return false;
  return access === "read" ? level === "read" || level === "write" : level === "write";
}
