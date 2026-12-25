/**
 * Detects pasted API keys and access tokens in the chat composer so Studio can offer a one-click
 * save to encrypted Site Environment Variables instead of sending raw secrets into the chat prompt.
 */

export interface DetectedSecret {
  id: string;
  raw: string;
  masked: string;
  suggestedKey: string;
  provider: string;
  isPublic: boolean;
}

interface SecretPattern {
  provider: string;
  suggestedKey: string;
  isPublic: boolean;
  re: RegExp;
}

const SECRET_PATTERNS: SecretPattern[] = [
  { provider: "Anthropic", suggestedKey: "ANTHROPIC_API_KEY", isPublic: false, re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { provider: "OpenRouter", suggestedKey: "OPENROUTER_API_KEY", isPublic: false, re: /\bsk-or-v1-[A-Za-z0-9]{24,}\b/g },
  { provider: "OpenAI", suggestedKey: "OPENAI_API_KEY", isPublic: false, re: /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{32,}\b/g },
  { provider: "Stripe", suggestedKey: "STRIPE_SECRET_KEY", isPublic: false, re: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{20,}\b/g },
  { provider: "Stripe", suggestedKey: "PUBLIC_STRIPE_PUBLISHABLE_KEY", isPublic: true, re: /\bpk_(?:live|test)_[A-Za-z0-9]{20,}\b/g },
  { provider: "Resend", suggestedKey: "RESEND_API_KEY", isPublic: false, re: /\bre_[A-Za-z0-9_]{20,}\b/g },
  { provider: "PostHog", suggestedKey: "PUBLIC_POSTHOG_KEY", isPublic: true, re: /\bphc_[A-Za-z0-9]{20,}\b/g },
  { provider: "Google", suggestedKey: "GOOGLE_API_KEY", isPublic: false, re: /\bAIza[A-Za-z0-9_-]{30,}\b/g },
  { provider: "GitHub", suggestedKey: "GITHUB_TOKEN", isPublic: false, re: /\b(?:ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/g },
  { provider: "Slack", suggestedKey: "SLACK_TOKEN", isPublic: false, re: /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/g },
  { provider: "OvertCMS", suggestedKey: "CMS_API_TOKEN", isPublic: false, re: /\bocms_(?:live|test)_[A-Za-z0-9_-]{16,}\b/g },
];

export function maskSecret(raw: string): string {
  if (raw.length <= 10) return "••••••••";
  return `${raw.slice(0, 6)}••••${raw.slice(-4)}`;
}

export function detectPastedSecrets(text: string): DetectedSecret[] {
  if (!text || text.length < 16) return [];
  const found: DetectedSecret[] = [];
  const seen = new Set<string>();
  let idx = 0;

  for (const pat of SECRET_PATTERNS) {
    pat.re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = pat.re.exec(text)) !== null) {
      const raw = m[0];
      if (!raw || seen.has(raw)) continue;
      // Avoid matching a substring of an already captured longer token (e.g. sk-ant- vs sk-).
      if ([...seen].some((existing) => existing.includes(raw))) continue;
      seen.add(raw);
      found.push({
        id: `sec_${idx++}_${raw.slice(-4)}`,
        raw,
        masked: maskSecret(raw),
        suggestedKey: pat.suggestedKey,
        provider: pat.provider,
        isPublic: pat.isPublic,
      });
    }
  }
  return found;
}

/** Puts `to` where a pasted secret's `$ENV_KEY` stands, or null when it is not in the text any more. */
export function fillPlaceholder(text: string, envKey: string, to: string): string | null {
  const at = new RegExp(`\\$${envKey}(?![A-Za-z0-9_])`);
  return at.test(text) ? text.replace(at, () => to) : null;
}

/** Replaces raw secret tokens with their `$ENV_KEY` reference or strips them if they made up the entire paste. */
export function replaceSecretWithPlaceholder(text: string, raw: string, envKey: string): string {
  const trimmed = text.trim();
  if (trimmed === raw) return "";
  return text.split(raw).join(`$${envKey}`);
}
