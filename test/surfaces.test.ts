import { describe, expect, it } from "vitest";
import { allows } from "../src/lib/permissions";
import { AI_SETTINGS, SETTINGS_ALIASES, SITE_SETTINGS, WORKSPACE_SETTINGS, aiSettingsFor, globalSettingsFor, searchSettings, siteSettingsFor } from "../src/lib/surfaces";
import type { User } from "../src/lib/types";

const user = (role: string, allowedPostTypes?: string[]): User => ({ id: `u-${role}`, email: `${role}@example.com`, role, allowedPostTypes });
const ids = (list: { id: string }[]) => list.map((s) => s.id);
/** What the agent's schema tools and the Export & import tab may do for an account. */
const schema = (u: User | null) => ({ read: allows(u, "schema.read"), models: allows(u, "schema.postTypes"), components: allows(u, "schema.components") });
const portable = (u: User | null) => ({ export: allows(u, "site.portable"), import: allows(u, "site.import"), agents: allows(u, "site.pauseAgents") });

describe("settings an account sees", () => {
  it("shows the owner every tab, in three groups", () => {
    expect(ids(siteSettingsFor(user("owner")))).toEqual(["site", "domains", "env", "visibility", "redirects"]);
    expect(ids(aiSettingsFor(user("owner")))).toEqual(["ai", "connect"]);
    expect(ids(globalSettingsFor(user("owner")))).toEqual(["team", "audit", "trash", "account"]);
    expect(ids([...SITE_SETTINGS, ...AI_SETTINGS, ...WORKSPACE_SETTINGS])).toHaveLength(11);
  });

  it("lands tabs of earlier versions on a tab of these", () => {
    const tabs = new Set(ids([...SITE_SETTINGS, ...AI_SETTINGS, ...WORKSPACE_SETTINGS]));
    for (const [old, to] of Object.entries(SETTINGS_ALIASES)) {
      expect(tabs.has(old), old).toBe(false);
      expect(tabs.has(to.tab), old).toBe(true);
    }
    expect(Object.keys(SETTINGS_ALIASES).sort()).toEqual(["agents", "api-keys", "portability", "system", "webhooks"]);
  });

  it("shows an admin everything too (the organization's own settings are gated inside)", () => {
    expect(ids(siteSettingsFor(user("admin")))).toEqual(ids([...SITE_SETTINGS]));
    expect(ids(aiSettingsFor(user("admin")))).toEqual(["ai", "connect"]);
    expect(ids(globalSettingsFor(user("admin")))).toEqual(["team", "audit", "trash", "account"]);
    expect(allows(user("admin"), "org.update")).toBe(false);
    expect(allows(user("admin"), "people.owners")).toBe(false);
  });

  it("gives an editor content, not the site's machinery", () => {
    const editor = user("editor");
    expect(ids(siteSettingsFor(editor))).toEqual([]);
    expect(ids(aiSettingsFor(editor))).toEqual(["ai"]);
    expect(ids(globalSettingsFor(editor))).toEqual(["account"]);
    expect(portable(editor)).toEqual({ export: false, import: false, agents: false });
    expect(schema(editor)).toEqual({ read: true, models: false, components: false });
    expect(allows(editor, "entries.publish", "posts")).toBe(true);
    expect(allows(editor, "webhooks.read")).toBe(false);
    expect(allows(editor, "apiKeys.change")).toBe(false);
    expect(allows(editor, "audit.read")).toBe(false);
  });

  it("gives a writer drafts and uploads only", () => {
    const writer = user("writer");
    expect(ids(siteSettingsFor(writer))).toEqual([]);
    expect(ids(aiSettingsFor(writer))).toEqual(["ai"]);
    expect(ids(globalSettingsFor(writer))).toEqual(["account"]);
    expect(allows(writer, "entries.create", "posts")).toBe(true);
    expect(allows(writer, "entries.publish", "posts")).toBe(false);
    expect(allows(writer, "media.upload")).toBe(true);
    expect(allows(writer, "media.delete")).toBe(false);
  });

  it("lets a viewer read and change nothing but their own account", () => {
    const viewer = user("viewer");
    expect(ids(siteSettingsFor(viewer))).toEqual([]);
    expect(ids(aiSettingsFor(viewer))).toEqual(["ai"]);
    expect(ids(globalSettingsFor(viewer))).toEqual(["account"]);
    expect(portable(viewer)).toEqual({ export: false, import: false, agents: false });
    expect(schema(viewer)).toEqual({ read: true, models: false, components: false });
    for (const action of ["entries.create", "entries.publish", "media.upload", "redirects.change", "site.update", "people.invite", "system.read"] as const) expect(allows(viewer, action), action).toBe(false);
  });

  it("keeps an admin limited to some post types out of site-wide surfaces", () => {
    const limited = user("admin", ["posts"]);
    // Core checks an unrestricted account for site settings, keys, webhooks, export and components.
    expect(ids(siteSettingsFor(limited))).toEqual([]);
    expect(schema(limited)).toEqual({ read: true, models: true, components: false });
    expect(allows(limited, "schema.postTypes", "posts")).toBe(true);
    expect(allows(limited, "schema.postTypes", "pages")).toBe(false);
    // Audit & system opens for the system half alone.
    expect(ids(globalSettingsFor(limited))).toEqual(["team", "audit", "account"]);
    expect(ids(aiSettingsFor(limited))).toEqual(["ai"]);
  });

  it("shows nobody anything", () => {
    expect(siteSettingsFor(null)).toEqual([]);
    expect(globalSettingsFor(undefined)).toEqual([]);
    expect(aiSettingsFor(null)).toEqual([]);
    expect(schema(null)).toEqual({ read: false, models: false, components: false });
  });
});

describe("Settings' search", () => {
  const tabs = [...SITE_SETTINGS, ...AI_SETTINGS, ...WORKSPACE_SETTINGS];
  const found = (q: string) => searchSettings(q, tabs).map((r) => `${r.tab.id}${r.section ? `#${r.section}` : ""}`);

  it("finds AI accounts and providers on AI models, and keeps internal skills out of Settings search", () => {
    expect(found("claude code")).toEqual(["ai#ai-accounts"]);
    expect(found("anthropic")).toEqual(["ai#providers"]);
    expect(found("web search")).toEqual(["ai#ai-tools"]);
    expect(found("skills")).toEqual([]);
    expect(found("add skill")).toEqual([]);
  });

  it("finds a setting in its tab's section, every word of the query", () => {
    expect(found("robots")).toContain("visibility#robots");
    expect(found("sign out devices")).toEqual(["account#sessions"]);
    expect(found("cname")).toEqual(["domains#custom"]);
    expect(found("domains")).toEqual(["domains", "domains#custom"]);
    expect(found("overtcms.app")).toEqual(["domains#default"]);
    expect(found("")).toEqual([]);
  });
});
