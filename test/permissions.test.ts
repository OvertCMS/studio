import { describe, expect, it } from "vitest";
import {
  allows,
  apiKeyAllowsPostType,
  apiKeyHasScope,
  can,
  canEditEntry,
  CAPABILITIES,
  CAPABILITY_SCOPE,
  isUnrestricted,
  PRESET_SCOPES,
  ROLE_CAPABILITIES,
  roleHas,
  roleRequiresMfa,
  userAllowedPostType,
} from "../src/lib/permissions";
import type { User } from "../src/lib/types";

const user = (role: string, allowedPostTypes?: string[], id = "u"): User => ({ id, email: "a@example.com", role, allowedPostTypes });

describe("roles (Core's roleCapabilities)", () => {
  it("gives the owner everything and the admin everything but the organization", () => {
    expect(ROLE_CAPABILITIES.owner).toEqual(CAPABILITIES);
    expect(CAPABILITIES.filter((c) => !roleHas("admin", c))).toEqual(["org:manage"]);
  });

  it("matches each role, capability by capability", () => {
    const table: Record<string, string> = {
      // entry r/c/own/all/pub/del, media r/u/d, schema r/m, form r/m, submission r/m, api_key, user, audit, site, org
      owner: "11111111111111111111",
      admin: "11111111111111111110",
      editor: "11111111110101100000",
      writer: "11100011010101000000",
      viewer: "10000010010101000000",
    };
    for (const [role, bits] of Object.entries(table)) expect(CAPABILITIES.map((c) => (roleHas(role, c) ? "1" : "0")).join(""), role).toBe(bits);
  });

  it("gives an unknown role, or nobody, nothing", () => {
    expect(roleHas("superuser", "entry:read")).toBe(false);
    expect(can(user("superuser"), "entry:read")).toBe(false);
    expect(can(null, "entry:read")).toBe(false);
  });

  it("scopes capabilities to a site or the organization", () => {
    const org = CAPABILITIES.filter((c) => CAPABILITY_SCOPE[c] === "organization");
    expect(org).toEqual(["user:manage", "audit:read", "org:manage"]);
  });
});

describe("post type limits (Core's UserAllowedPostType)", () => {
  it("allows everything when empty or with *", () => {
    expect(userAllowedPostType([], "pages")).toBe(true);
    expect(userAllowedPostType(undefined, "pages")).toBe(true);
    expect(userAllowedPostType(["posts", "*"], "pages")).toBe(true);
    expect(userAllowedPostType(["posts"], "pages")).toBe(false);
  });

  it("limits every role, owners and admins too", () => {
    expect(can(user("editor", ["posts"]), "entry:edit_all", "posts")).toBe(true);
    expect(can(user("editor", ["posts"]), "entry:edit_all", "pages")).toBe(false);
    expect(can(user("admin", ["posts"]), "entry:edit_all", "pages")).toBe(false);
    expect(can(user("owner", ["posts"]), "entry:publish", "pages")).toBe(false);
    expect(can(user("owner", ["*"]), "entry:publish", "pages")).toBe(true);
  });
});

describe("restricted accounts (Core's requireUnrestrictedAdmin)", () => {
  it("are those with a post type limit and no *", () => {
    expect(isUnrestricted(user("admin"))).toBe(true);
    expect(isUnrestricted(user("admin", ["*"]))).toBe(true);
    expect(isUnrestricted(user("admin", ["posts"]))).toBe(false);
  });

  it("cannot do site-wide work, whatever their role", () => {
    const scoped = user("owner", ["posts"]);
    for (const action of ["site.update", "site.import", "webhooks.change", "apiKeys.change", "schema.components", "schema.readAll", "audit.read", "redirects.change"] as const) {
      expect(allows(scoped, action), action).toBe(false);
      expect(allows(user("owner"), action), action).toBe(true);
    }
  });
});

describe("actions (the checks Core's routes make)", () => {
  it("needs user:manage to see and change people, and org:manage too for owners", () => {
    expect(allows(user("admin"), "people.read")).toBe(true);
    expect(allows(user("admin"), "people.change")).toBe(true);
    expect(allows(user("admin"), "people.invite")).toBe(true);
    expect(allows(user("admin"), "people.owners")).toBe(false);
    expect(allows(user("owner"), "people.owners")).toBe(true);
    expect(allows(user("owner"), "people.invite")).toBe(true);
    expect(allows(user("editor"), "people.read")).toBe(false);
    expect(allows(user("editor"), "people.invite")).toBe(false);
  });

  it("keeps schema changes and keys to admins", () => {
    expect(allows(user("editor"), "schema.read")).toBe(true);
    expect(allows(user("editor"), "schema.postTypes")).toBe(false);
    expect(allows(user("admin"), "schema.postTypes", "posts")).toBe(true);
    expect(allows(user("admin", ["posts"]), "schema.postTypes", "pages")).toBe(false);
    expect(allows(user("admin"), "apiKeys.change")).toBe(true);
    expect(allows(user("editor"), "apiKeys.read")).toBe(false);
  });

  it("limits entry actions to the post types allowed", () => {
    expect(allows(user("writer", ["posts"]), "entries.create", "posts")).toBe(true);
    expect(allows(user("writer", ["posts"]), "entries.create", "pages")).toBe(false);
    expect(allows(user("writer"), "entries.publish", "posts")).toBe(false);
  });

  it("lets only the organization's owner change it", () => {
    expect(allows(user("owner"), "org.update")).toBe(true);
    expect(allows(user("admin"), "org.update")).toBe(false);
    expect(allows(user("viewer"), "org.read")).toBe(true);
    expect(allows(null, "org.read")).toBe(false);
  });
});

describe("editing entries (Core's CanUserEditEntry)", () => {
  it("lets writers edit only their own", () => {
    expect(canEditEntry(user("writer", [], "w1"), "w1")).toBe(true);
    expect(canEditEntry(user("writer", [], "w1"), "w2")).toBe(false);
    expect(canEditEntry(user("writer", [], "w1"), undefined)).toBe(false);
    expect(canEditEntry(user("editor"), "w2")).toBe(true);
    expect(canEditEntry(user("viewer", [], "w1"), "w1")).toBe(false);
  });
});

describe("MFA policy (Core's RoleRequiresMFAUnderPolicy)", () => {
  it("requires it of publishers and admins, or of everyone", () => {
    expect(roleRequiresMfa("required_for_publishers_and_admins", "editor")).toBe(true);
    expect(roleRequiresMfa("required_for_publishers_and_admins", "writer")).toBe(false);
    expect(roleRequiresMfa("required_for_all", "viewer")).toBe(true);
    expect(roleRequiresMfa("optional", "owner")).toBe(false);
  });
});

describe("API keys (Core's presets and scopes)", () => {
  it("grows from public_read to schema_admin", () => {
    expect(PRESET_SCOPES.public_read.every((s) => PRESET_SCOPES.agent_drafter.includes(s))).toBe(true);
    expect(PRESET_SCOPES.agent_drafter.every((s) => PRESET_SCOPES.agent_publisher.includes(s))).toBe(true);
    expect(PRESET_SCOPES.agent_publisher.every((s) => PRESET_SCOPES.schema_admin.includes(s))).toBe(true);
    expect(PRESET_SCOPES.agent_drafter.includes("entries:publish")).toBe(false);
  });

  it("lets explicit scopes override the preset", () => {
    expect(apiKeyHasScope("agent_drafter", [], "entries:write")).toBe(true);
    expect(apiKeyHasScope("agent_drafter", ["entries:read"], "entries:write")).toBe(false);
    expect(apiKeyHasScope("public_read", ["*"], "schema:write")).toBe(true);
    expect(apiKeyHasScope("schema_admin", [" "], "schema:read")).toBe(false);
  });

  it("checks per-post-type access", () => {
    expect(apiKeyAllowsPostType({}, "posts", "write")).toBe(true);
    expect(apiKeyAllowsPostType({ posts: "write" }, "posts", "read")).toBe(true);
    expect(apiKeyAllowsPostType({ posts: "read" }, "posts", "write")).toBe(false);
    expect(apiKeyAllowsPostType({ "*": "read" }, "pages", "read")).toBe(true);
    expect(apiKeyAllowsPostType({ posts: "write" }, "pages", "read")).toBe(false);
  });
});
