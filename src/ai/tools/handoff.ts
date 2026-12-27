/**
 * Predictable On-Device AI Handoff tool (`suggest_handoff`): shown when the user asks for
 * full-stack capabilities (user auth, per-user dashboards, live e-commerce cart/checkout/inventory,
 * server APIs, or databases) that Studio's static-site builder intentionally does not fake.
 *
 * Surfaces a calm, persistent Handoff Card in the chat with a tailored copyable prompt for
 * an external coding agent or platform alongside a one-click prompt to build the SEO/AEO
 * marketing and landing site right here in Studio.
 */
import { allows } from "../../lib/permissions";
import type { HandoffCard } from "../types";
import { obj, quote, str, text, ToolError, type ToolDef, type ToolOutcome } from "./kit";

export const suggestHandoffTool: ToolDef = {
  name: "suggest_handoff",
  tier: "read",
  description:
    "Show a calm Handoff Card in the chat when the user clearly asks for a full-stack app, login/account system, live e-commerce cart/checkout/order admin, database, or server API that Studio's static-site builder should not fake. Gives the user a copyable prompt for their full-stack coding tool or platform and a one-click option to build the fast SEO/AEO marketing and landing site here in Studio.",
  input_schema: obj(
    {
      headline: str("Short plain title, e.g. \"Build the store backend in a full-stack tool\"."),
      summary: str("1 to 2 concise sentences explaining why a full-stack tool fits the app/backend and how Studio can build the marketing site here."),
      handoffPrompt: str("A crisp, ready-to-paste prompt tailored to the user's exact full-stack project."),
      marketingPrompt: str("A crisp follow-up prompt to build the fast, SEO/AEO-indexed marketing and landing site right here in Studio."),
      recommendedPlatform: str("Optional short platform note, e.g. \"Shopify, WooCommerce, or Next.js on Cloudflare\"."),
    },
    ["headline", "summary", "handoffPrompt", "marketingPrompt"],
  ),
  allowed: (u) => allows(u, "entries.read"),
  describe: (_env, input) => {
    const h = text(input.headline).trim();
    return h ? `Preparing handoff: ${quote(h, 48)}` : "Preparing handoff";
  },
  async run(_env, input) {
    const headline = text(input.headline).trim();
    const summary = text(input.summary).trim();
    const handoffPrompt = text(input.handoffPrompt).trim();
    const marketingPrompt = text(input.marketingPrompt).trim();
    const recommendedPlatform = text(input.recommendedPlatform).trim();

    if (!headline) throw new ToolError("`headline` is required.");
    if (!summary) throw new ToolError("`summary` is required.");
    if (!handoffPrompt) throw new ToolError("`handoffPrompt` is required.");
    if (!marketingPrompt) throw new ToolError("`marketingPrompt` is required.");

    const handoff: HandoffCard = {
      headline,
      summary,
      handoffPrompt,
      marketingPrompt,
      ...(recommendedPlatform ? { recommendedPlatform } : {}),
    };

    return {
      output: { ok: true, handoff },
      summary: `Prepared handoff: ${quote(headline, 48)}`,
      handoff,
    } as ToolOutcome & { handoff: HandoffCard };
  },
};
