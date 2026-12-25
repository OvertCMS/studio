/**
 * User-defined build-time environment variable tools:
 * - `list_env_vars` (read): returns configured variable names + scope (`public` vs `build-only`), NEVER values.
 * - `request_env_var` (draft/interactive): asks the user for a missing API key or embed variable via
 *   an inline masked card in Chat. Studio saves the value directly to the site's encrypted store and
 *   returns only `{ saved, key, scope }`. The site's code can read the value: a page that prints it shows it to the AI too.
 */
import { allows } from "../../lib/permissions";
import { listSiteEnvVars, siteEnvAvailable, validateEnvKey } from "../../lib/siteEnv";
import type { EnvRequest } from "../types";
import { obj, str, ToolError, type ToolDef } from "./kit";

function safeDocsUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 500) return undefined;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "https:") return undefined;
    return u.toString();
  } catch {
    return undefined;
  }
}

export const listEnvVarsTool: ToolDef = {
  name: "list_env_vars",
  tier: "read",
  description:
    "List the names and scopes (public vs build-only) of user-defined build-time environment variables configured for this site. Values are never returned. Call this before calling request_env_var.",
  input_schema: obj({}),
  allowed: (u) => allows(u, "site.update"),
  unfit: () => (siteEnvAvailable() ? null : "Site environment variables are not available in this connection."),
  describe: () => "Check site environment variables",
  run: async (env) => {
    const vars = await listSiteEnvVars(env.store.slug ?? undefined);
    const items = vars.map((v) => ({
      key: v.key,
      scope: v.isPublic ? "public" : "build-only",
      usage: `import.meta.env.${v.key}`,
    }));
    return {
      output: {
        count: items.length,
        vars: items,
        note: "Values are private. Platform variables (OVERTCMS_URL, OVERTCMS_SITE, SITE_URL) are injected automatically and omitted here.",
      },
      summary: items.length ? `Checked ${items.length} environment ${items.length === 1 ? "variable" : "variables"}` : "No custom environment variables set",
    };
  },
};

export const requestEnvVarTool: ToolDef = {
  name: "request_env_var",
  tier: "draft",
  description:
    "Ask the user to enter a build-time environment variable (API key, analytics ID, embed token, etc.) via a secure inline input card in chat. Studio saves the value directly to encrypted storage and does not return it. Never print a value in a page, a log or an error. Use PUBLIC_ prefix for browser-exposed keys (e.g. PUBLIC_POSTHOG_KEY) and no prefix for build-time-only secrets (e.g. GITHUB_TOKEN).",
  input_schema: obj(
    {
      key: str("Uppercase environment variable name (e.g. PUBLIC_POSTHOG_KEY or GITHUB_TOKEN). Must not start with OVERTCMS_."),
      label: str("Short human-friendly title for the card (e.g. \"PostHog Project Key\")."),
      reason: str("One concise sentence explaining what the site uses this variable for."),
      placeholder: str("Optional example format shown inside the input (e.g. \"phc_...\")."),
      docsUrl: str("Optional https:// link to where the user can find this key."),
      secret: {
        type: "boolean",
        description: "Mask the input by default. Defaults to true for build-only keys and false for PUBLIC_ keys.",
      },
    },
    ["key"],
  ),
  allowed: (u) => allows(u, "site.update"),
  unfit: () => (siteEnvAvailable() ? null : "Site environment variables are not available in this connection."),
  describe: (_env, input) => {
    const k = typeof input.key === "string" && input.key.trim() ? input.key.trim() : "environment variable";
    return `Request ${k}`;
  },
  run: async (env, input) => {
    const rawKey = typeof input.key === "string" ? input.key : "";
    const check = validateEnvKey(rawKey);
    if (!check.ok) throw new ToolError(check.error);
    const key = check.key;
    const isPublic = key.startsWith("PUBLIC_");
    const label = typeof input.label === "string" && input.label.trim() ? input.label.trim().slice(0, 80) : key;
    const reason =
      typeof input.reason === "string" && input.reason.trim()
        ? input.reason.trim().slice(0, 240)
        : isPublic
          ? `Used in your site's client code via import.meta.env.${key}.`
          : `Used during static site builds via import.meta.env.${key}.`;
    const placeholder = typeof input.placeholder === "string" && input.placeholder.trim() ? input.placeholder.trim().slice(0, 80) : undefined;
    const docsUrl = safeDocsUrl(input.docsUrl);
    const secret = typeof input.secret === "boolean" ? input.secret : !isPublic;

    if (!env.requestEnv) {
      throw new ToolError(`Ask the user to add ${key} in Settings → Environment.`);
    }

    const req: EnvRequest = { key, label, reason, isPublic, secret, ...(placeholder ? { placeholder } : {}), ...(docsUrl ? { docsUrl } : {}) };
    const result = await env.requestEnv(req);
    if (result.saved) {
      return {
        output: {
          saved: true,
          key,
          scope: isPublic ? "public" : "build-only",
          usage: `import.meta.env.${key}`,
          note: "Saved securely to the site's environment variables. Its value is private and not shown to the AI.",
        },
        summary: `Saved ${key}`,
      };
    }
    return {
      output: {
        saved: false,
        skipped: true,
        key,
        note: `The user skipped setting ${key}. Keep the feature safely gated with \`if (import.meta.env.${key})\` so the site builds and works without it.`,
      },
      summary: `Skipped ${key}`,
    };
  },
};

export const ENV_TOOLS: ToolDef[] = [listEnvVarsTool, requestEnvVarTool];
