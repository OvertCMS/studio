/**
 * Which settings an account sees. Each surface shows only when the account can act on it, as
 * Core's routes check it (lib/permissions.ts): an editor or a viewer never meets a screen whose
 * every button Core would refuse. Kept free of React so it is tested on its own.
 */
import { readCustomSkills } from "./customSkills";
import { allows, type Action } from "./permissions";
import type { User } from "./types";

export interface Surface {
  id: string;
  label: string;
  icon: string;
  /** The action the surface is for; without it (and without any of `any`) the surface is hidden. */
  action: Action;
  /** Other actions that each open the surface too (a tab of several sections, each gated alone). */
  any?: Action[];
}

/**
 * Core's own settings of the active site (`/settings/:tab`). "site", "visibility" and "redirects"
 * are reserved post type slugs in Core, so no singleton takes them. "domains" is the Cloud's: the
 * addresses the site answers at (a note outside OvertCMS Cloud).
 */
export const SITE_SETTINGS: readonly Surface[] = [
  { id: "site", label: "General", icon: "globe", action: "site.update" },
  { id: "domains", label: "Domains", icon: "link", action: "site.update" },
  { id: "visibility", label: "Search & AI", icon: "search", action: "site.updateVisibility" },
  { id: "redirects", label: "Redirects & webhooks", icon: "swap", action: "redirects.change", any: ["webhooks.read", "site.portable"] },
];

/** AI in Studio (browser-held keys) and AI outside it (MCP, API keys, the kill switch). */
export const AI_SETTINGS: readonly Surface[] = [
  { id: "ai", label: "AI models", icon: "sparkle", action: "org.read" },
  { id: "connect", label: "Connect external AI", icon: "plug", action: "apiKeys.change", any: ["site.pauseAgents"] },
];

/** The organization's and the signed-in account's settings. */
export const WORKSPACE_SETTINGS: readonly Surface[] = [
  { id: "team", label: "Team & invitations", icon: "users", action: "people.read" },
  { id: "audit", label: "Audit & system", icon: "history", action: "audit.read", any: ["system.read"] },
  { id: "trash", label: "Trash", icon: "trash", action: "site.update" },
  { id: "account", label: "Account", icon: "user", action: "org.read" },
];

/** Every tab, for lookups. */
export const ALL_SETTINGS: readonly Surface[] = [...SITE_SETTINGS, ...AI_SETTINGS, ...WORKSPACE_SETTINGS];

/** Tabs of earlier versions, now sections of these: old links land on the section. */
export const SETTINGS_ALIASES: Readonly<Record<string, { tab: string; section: string }>> = {
  webhooks: { tab: "redirects", section: "webhooks" },
  portability: { tab: "redirects", section: "export" },
  "api-keys": { tab: "connect", section: "api-keys" },
  agents: { tab: "connect", section: "agents" },
  system: { tab: "audit", section: "runtime" },
};

/** Tabs that need the active site loaded (their sections are the site's). */
export const isSiteSetting = (id: string) => SITE_SETTINGS.some((s) => s.id === id) || id === "connect";

const open = (user: User | null | undefined, s: Surface) => allows(user, s.action) || (s.any ?? []).some((a) => allows(user, a));

/** The site settings tabs this account may open. */
export function siteSettingsFor(user: User | null | undefined, localCore = false): Surface[] {
  return SITE_SETTINGS.filter((s) => open(user, s)).map((s) => (localCore && s.id === "redirects" ? { ...s, label: "Redirects & export" } : s));
}

/** The AI tabs this account may open. */
export function aiSettingsFor(user: User | null | undefined): Surface[] {
  return AI_SETTINGS.filter((s) => open(user, s));
}

/** The workspace tabs this account may open. */
export function globalSettingsFor(user: User | null | undefined, localCore = false): Surface[] {
  return WORKSPACE_SETTINGS.filter((s) => {
    if (localCore && (s.id === "team" || s.id === "audit")) return false;
    return open(user, s);
  });
}

/**
 * What Settings' search finds: each tab's sections, with the words people look for. A match on a
 * section opens its tab and scrolls to it (`[data-set-section]`).
 */
export const SETTINGS_INDEX: Readonly<Record<string, readonly { section: string; title: string; words: string }[]>> = {
  site: [
    { section: "general", title: "Site", words: "name address url base time zone timezone language locale languages instruction voice" },
    { section: "facts", title: "Details", words: "schema version created updated" },
    { section: "danger", title: "Move site to trash", words: "delete trash remove site offline" },
  ],
  domains: [
    { section: "default", title: "Site addresses", words: "domain overtcms.app address url live site admin cloud dashboard delivery api routing route" },
    { section: "custom", title: "Custom domains", words: "custom domain hostname www apex dns cname txt record verify provider https ssl plan" },
  ],
  visibility: [
    { section: "seo", title: "Search engines", words: "seo title template description indexing noindex og image social sharing twitter" },
    { section: "sitemap", title: "Sitemap", words: "sitemap.xml change frequency priority" },
    { section: "robots", title: "robots.txt", words: "robots crawl disallow paths custom rules" },
    { section: "rss", title: "RSS feed", words: "rss feed items description" },
    { section: "identity", title: "Identity", words: "entity organization person name logo same as sameas social profiles schema json-ld" },
    { section: "aeo", title: "AI assistants", words: "aeo llms.txt llms-full.txt ai bots crawlers gptbot markdown" },
    { section: "models", title: "Per model", words: "collections post types change frequency priority summary body sitemap llms" },
    { section: "preview", title: "Preview", words: "robots.txt sitemap.xml llms.txt rss.xml files" },
  ],
  redirects: [
    { section: "redirects", title: "Redirects", words: "redirect 301 302 path moved" },
    { section: "webhooks", title: "Webhooks", words: "webhook deliveries replay events secret rebuild deploy" },
    { section: "export", title: "Export & import", words: "export import backup ndjson portability" },
  ],
  ai: [
    { section: "providers", title: "Providers", words: "anthropic openai gemini deepseek openrouter custom model key provider" },
    { section: "ai-keys", title: "Keys", words: "session saved keys wipe browser" },
    { section: "ai-tools", title: "Tools", words: "schema changes approval ask first" },
    { section: "skills", title: "Skills", words: "skills playbooks load_skill template design language composition hierarchy motion typography copy imagery navigation seo accessibility conversion publishing localization landing" },
    { section: "custom-skills", title: "Your skills", words: "add skill custom own skills library anthropic github link upload md markdown paste skill.md agent skills" },
  ],
  connect: [
    { section: "mcp", title: "MCP", words: "mcp claude chatgpt cursor endpoint oauth connector agent" },
    { section: "api-keys", title: "API keys", words: "api keys tokens scopes delivery agent revoke rate limit ip" },
    { section: "agents", title: "Agent writes", words: "kill switch pause agents resume" },
  ],
  team: [
    { section: "organization", title: "Organization", words: "organization name two-step policy mfa notifications emails alerts" },
    { section: "people", title: "People", words: "people users members roles seats access collections" },
    { section: "invitations", title: "Invitations", words: "invite invitations pending revoke" },
  ],
  audit: [
    { section: "audit", title: "Audit log", words: "audit log history events export csv json who changed" },
    { section: "runtime", title: "Core", words: "system runtime version database storage" },
    { section: "smtp", title: "Email", words: "smtp email test mail" },
    { section: "auth", title: "Sign-in", words: "sso oidc sign-in single sign-on" },
  ],
  trash: [
    { section: "trash", title: "Deleted sites", words: "trash deleted sites restore permanently delete recovery 30 days" },
  ],
  account: [
    { section: "profile", title: "Profile", words: "profile photo avatar name title bio time zone language author" },
    { section: "password", title: "Password", words: "password change" },
    { section: "totp", title: "Two-step sign-in", words: "two-step 2fa mfa authenticator totp" },
    { section: "keys", title: "Security keys", words: "security keys passkeys webauthn yubikey" },
    { section: "sessions", title: "Sessions", words: "sign out all devices everywhere sessions log out" },
  ],
};

/** Settings' search: the tabs and sections whose names or words contain every word of `q`. */
export function searchSettings(q: string, tabs: readonly Surface[]): { tab: Surface; section?: string; title: string }[] {
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  const has = (text: string) => terms.every((t) => text.toLowerCase().includes(t));
  const out: { tab: Surface; section?: string; title: string }[] = [];
  for (const tab of tabs) {
    if (has(tab.label)) out.push({ tab, title: tab.label });
    for (const row of [...(SETTINGS_INDEX[tab.id] ?? []), ...(tab.id === "ai" ? customSkillRows() : [])]) if (has(`${row.title} ${row.words}`)) out.push({ tab, section: row.section, title: row.title });
  }
  return out;
}

/** The skills added in this browser, each found by its name and description (AI models › Skills). */
function customSkillRows(): { section: string; title: string; words: string }[] {
  return readCustomSkills().map((k) => ({ section: `skill-${k.id}`, title: k.name, words: `skill custom ${k.id} ${k.description}` }));
}
