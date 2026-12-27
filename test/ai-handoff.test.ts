/** Predictable On-Device AI Handoff Card rendering with and without detected on-device agents. */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LocalAgent } from "../src/ai/agents";
import type { HandoffCard } from "../src/ai/types";

const agentsState = vi.hoisted(() => ({
  loading: false,
  chat: true,
  error: null as string | null,
  agents: [] as LocalAgent[],
  flows: {},
}));

vi.mock("react", async (orig) => ({
  ...(await orig<object>()),
  useSyncExternalStore: (_sub: unknown, get: () => unknown) => get(),
}));
vi.mock("../src/ai/agents", async (orig) => {
  const real = await orig<typeof import("../src/ai/agents")>();
  return {
    ...real,
    useAgents: () => agentsState,
  };
});

import { HandoffCardView } from "../src/ai/ui/ChatPane";
import { suggestHandoffTool } from "../src/ai/tools/handoff";

const HANDOFF: HandoffCard = {
  headline: "Build the store backend in a full-stack tool",
  summary: "Studio builds fast static sites. Use a full-stack tool for cart, inventory, and checkout.",
  handoffPrompt: "Build a Next.js e-commerce store with Stripe checkout and an inventory database.",
  marketingPrompt: "Build the SEO and AEO marketing site and launch landing page for our store here in Studio.",
  recommendedPlatform: "Shopify, WooCommerce, or Next.js on Cloudflare",
};

const makeAgent = (id: string, name: string, installed: boolean, appInstalled = false): LocalAgent => ({
  id,
  name,
  maker: "Test",
  docs: "https://example.com",
  install: null,
  signIn: { kind: "browser" },
  canSignOut: false,
  installed,
  appInstalled,
  auth: installed ? "signed-in" : "signed-out",
});

beforeEach(() => {
  agentsState.agents = [];
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("HandoffCardView", () => {
  it("names detected on-device coding agents, shows a read-only textarea, and renders 2 matching buttons with no terminal launch button", () => {
    agentsState.agents = [
      makeAgent("claude", "Claude Code", true),
      makeAgent("codex", "Codex", true),
      makeAgent("opencode", "OpenCode", false),
    ];
    const html = renderToStaticMarkup(
      createElement(HandoffCardView, {
        handoff: HANDOFF,
        onBuildMarketing: () => undefined,
      }),
    );
    expect(html).toContain("Build the store backend in a full-stack tool");
    expect(html).toContain("Paste this prompt into Claude Code or Codex on this computer to build the full-stack app.");
    expect(html).toContain("Suggested stack: Shopify, WooCommerce, or Next.js on Cloudflare");
    expect(html).toContain("<textarea");
    expect(html).toMatch(/readonly=/i);
    expect(html).toContain("Build a Next.js e-commerce store with Stripe checkout and an inventory database.");
    expect(html).toContain("Copy prompt");
    expect(html).toContain("Build the marketing site here");
    // Exactly 2 buttons (both btn-md), never a terminal launcher.
    const buttons = html.match(/<button\b/g) ?? [];
    expect(buttons).toHaveLength(2);
    expect(html.match(/btn-md/g) ?? []).toHaveLength(2);
    expect(html.toLowerCase()).not.toContain("open terminal");
    expect(html.toLowerCase()).not.toContain("launch");
  });

  it("formats 1 and 3+ detected agents cleanly and falls back gracefully when none are installed", () => {
    agentsState.agents = [makeAgent("claude", "Claude Code", true)];
    const oneHtml = renderToStaticMarkup(
      createElement(HandoffCardView, { handoff: HANDOFF, onBuildMarketing: () => undefined }),
    );
    expect(oneHtml).toContain("Paste this prompt into Claude Code on this computer to build the full-stack app.");

    agentsState.agents = [
      makeAgent("claude", "Claude Code", true),
      makeAgent("codex", "Codex", true),
      makeAgent("antigravity", "Antigravity", false, true),
    ];
    const threeHtml = renderToStaticMarkup(
      createElement(HandoffCardView, { handoff: HANDOFF, onBuildMarketing: () => undefined }),
    );
    expect(threeHtml).toContain("Paste this prompt into Claude Code, Codex, or Antigravity on this computer to build the full-stack app.");

    agentsState.agents = [makeAgent("claude", "Claude Code", false)];
    const noneHtml = renderToStaticMarkup(
      createElement(HandoffCardView, { handoff: HANDOFF, onBuildMarketing: () => undefined }),
    );
    expect(noneHtml).toContain("Copy this prompt into a full-stack coding tool or Shopify, WooCommerce, or Next.js on Cloudflare to build the app backend.");
    expect(noneHtml).not.toContain("on this computer");

    const noPlatformHtml = renderToStaticMarkup(
      createElement(HandoffCardView, {
        handoff: { ...HANDOFF, recommendedPlatform: undefined },
        onBuildMarketing: () => undefined,
      }),
    );
    expect(noPlatformHtml).toContain("Copy this prompt into a full-stack coding tool to build the app backend.");
    expect(noPlatformHtml).not.toContain("Suggested stack:");
  });

  it("suggestHandoffTool exposes a closed read schema, validates required fields, and emits handoff metadata", async () => {
    expect(suggestHandoffTool.name).toBe("suggest_handoff");
    expect(suggestHandoffTool.tier).toBe("read");
    expect(suggestHandoffTool.input_schema.additionalProperties).toBe(false);
    await expect(
      suggestHandoffTool.run({} as never, {
        headline: " ",
        summary: "s",
        handoffPrompt: "p",
        marketingPrompt: "m",
      }),
    ).rejects.toThrow(/headline/i);

    const out = (await suggestHandoffTool.run({} as never, { ...HANDOFF })) as {
      output: { ok: boolean; handoff: HandoffCard };
      handoff?: HandoffCard;
    };
    expect(out.output.ok).toBe(true);
    expect(out.handoff).toEqual(HANDOFF);
  });
});
