import { describe, expect, it, vi } from "vitest";
import { parseDotEnvText, validateEnvKey, isReservedEnvKey } from "../src/lib/siteEnv";
import { requestEnvVarTool } from "../src/ai/tools/env";
import type { ToolEnv } from "../src/ai/tools/kit";
import type { EnvRequest } from "../src/ai/types";

describe("site environment variables", () => {
  it("validates keys and blocks platform-owned reserved variables", () => {
    expect(validateEnvKey("PUBLIC_POSTHOG_KEY")).toEqual({ ok: true, key: "PUBLIC_POSTHOG_KEY" });
    expect(validateEnvKey("GITHUB_TOKEN")).toEqual({ ok: true, key: "GITHUB_TOKEN" });
    for (const bad of ["", "lowercase", "1BAD", "BAD-KEY", "OVERTCMS_URL", "OVERTCMS_SITE", "SITE_URL", "NODE_OPTIONS", "LD_PRELOAD", "DYLD_LIBRARY_PATH"]) {
      expect(validateEnvKey(bad).ok, bad).toBe(false);
    }
    expect(isReservedEnvKey("overtcms_api_key")).toBe(true);
    expect(isReservedEnvKey("PUBLIC_STRIPE_KEY")).toBe(false);
  });

  it("parses .env snippets with quotes, export prefixes, comments, and validation errors", () => {
    const raw = `
# Analytics
export PUBLIC_POSTHOG_KEY="phc_abc123"
GITHUB_TOKEN='ghp_secret_999'
PUBLIC_POSTHOG_KEY=phc_override
OVERTCMS_URL=https://evil.example
bad line without equals
`;
    const { pairs, errors } = parseDotEnvText(raw);
    expect(pairs).toEqual([
      { key: "PUBLIC_POSTHOG_KEY", value: "phc_override" },
      { key: "GITHUB_TOKEN", value: "ghp_secret_999" },
    ]);
    expect(errors.length).toBe(2);
    expect(errors[0]).toContain("OVERTCMS_URL");
  });

  it("request_env_var pauses for user input, strips unsafe docsUrl, and never leaks values back to the AI", async () => {
    let captured: EnvRequest | null = null;
    const fakeEnv = {
      store: { slug: "default" },
      api: {},
      listSites: async () => [],
      compensate: vi.fn(),
      requestEnv: async (req: EnvRequest) => {
        captured = req;
        return { saved: true, key: req.key };
      },
    } as unknown as ToolEnv;

    const out = await requestEnvVarTool.run(fakeEnv, {
      key: "PUBLIC_POSTHOG_KEY",
      label: "PostHog Project Key",
      reason: "Initializes PostHog analytics in Base.astro.",
      placeholder: "phc_...",
      docsUrl: "https://app.posthog.com/project/settings",
    });

    expect(captured).toEqual({
      key: "PUBLIC_POSTHOG_KEY",
      label: "PostHog Project Key",
      reason: "Initializes PostHog analytics in Base.astro.",
      isPublic: true,
      secret: false,
      placeholder: "phc_...",
      docsUrl: "https://app.posthog.com/project/settings",
    });
    expect(out.summary).toBe("Saved PUBLIC_POSTHOG_KEY");
    expect(out.output).toMatchObject({ saved: true, key: "PUBLIC_POSTHOG_KEY", scope: "public", usage: "import.meta.env.PUBLIC_POSTHOG_KEY" });
    expect(out.output).not.toHaveProperty("value");

    // Unsafe docsUrl (javascript:/http:) is stripped; build-only keys default to masked secret=true.
    let captured2: EnvRequest | null = null;
    const fakeEnv2 = {
      ...fakeEnv,
      requestEnv: async (req: EnvRequest) => {
        captured2 = req;
        return { saved: true, key: req.key };
      },
    } as unknown as ToolEnv;
    await requestEnvVarTool.run(fakeEnv2, {
      key: "GITHUB_TOKEN",
      docsUrl: "javascript:alert(1)",
    });
    expect(captured2).toMatchObject({ key: "GITHUB_TOKEN", isPublic: false, secret: true });
    expect((captured2 as EnvRequest | null)?.docsUrl).toBeUndefined();

    // Reserved keys are rejected cleanly.
    await expect(requestEnvVarTool.run(fakeEnv, { key: "OVERTCMS_URL" })).rejects.toThrow(/managed automatically/i);
  });

  it("request_env_var handles user Skip cleanly so the AI gates the integration", async () => {
    const fakeEnv = {
      store: { slug: "default" },
      api: {},
      listSites: async () => [],
      compensate: vi.fn(),
      requestEnv: async (req: EnvRequest) => ({ saved: false, skipped: true, key: req.key }),
    } as unknown as ToolEnv;

    const out = await requestEnvVarTool.run(fakeEnv, { key: "PUBLIC_PLAUSIBLE_DOMAIN" });
    expect(out.summary).toBe("Skipped PUBLIC_PLAUSIBLE_DOMAIN");
    expect(out.output).toMatchObject({ saved: false, skipped: true, key: "PUBLIC_PLAUSIBLE_DOMAIN" });
  });
});
