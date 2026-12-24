/**
 * What a model turns out not to take. No list of models is complete (a custom server can run
 * anything), so when a provider refuses a request because of its pictures or its thinking level, the
 * same request goes once more without them, the person is told, and it is remembered for the session.
 * Pictures are never left out silently: the model is told as well, so it does not describe them.
 */
import type { AssistantTurn, ChatMessage, ProviderConfig, ProviderRequest, StreamEvent } from "../types";
import { ProviderError } from "../types";

const noImages = new Set<string>();
const noLevel = new Set<string>();
const keyOf = (cfg: ProviderConfig) => `${cfg.provider}|${cfg.baseUrl ?? ""}|${cfg.model}`;

/** Forgets what was learned (tests). */
export function forgetAdaptations() {
  noImages.clear();
  noLevel.clear();
}

const REFUSES_IMAGES =
  /(?:not|n't|no|only|without)\b.{0,60}\b(?:support|accept|allow|handle|process|endpoints?)\w*\b.{0,60}(?:image|vision|multi-?modal)|(?:image|vision|multi-?modal)\w*.{0,80}\b(?:not|n't|un|only)\s?(?:be\s)?(?:support|accept|allow|enabl)|unknown variant .?image_url|content.{0,40}must be a string|missing data required for image/i;
const REFUSES_LEVEL = /reasoning[._ ]?effort|reasoning\.|output_config|\beffort\b|thinking/i;

const hasImages = (messages: ChatMessage[]) => messages.some((m) => (m.role === "user" ? m.images?.length : m.role === "tool" && m.results.some((r) => r.images?.length)));

/** The request for a model that reads text only: each picture becomes a line that says it was there. */
export function withoutImages(req: ProviderRequest): ProviderRequest {
  const note = (n: number) => `\n\n[${n} image${n === 1 ? "" : "s"} attached here, which this model cannot see. Do not guess what ${n === 1 ? "it shows" : "they show"}.]`;
  return {
    ...req,
    messages: req.messages.map((m): ChatMessage => {
      if (m.role === "user" && m.images?.length) return { role: "user", text: m.text + note(m.images.length) };
      if (m.role === "tool" && m.results.some((r) => r.images?.length)) {
        return { role: "tool", results: m.results.map(({ images, ...r }) => (images?.length ? { ...r, content: r.content + note(images.length) } : r)) };
      }
      return m;
    }),
  };
}

const NO_IMAGES = "This model cannot see images, so it works from your words alone. Choose a model with vision to have it look at them.";

/** Runs a request, adapting it to what the model refuses. */
export async function adapted(
  cfg: ProviderConfig,
  req: ProviderRequest,
  onEvent: (e: StreamEvent) => void,
  run: (cfg: ProviderConfig, req: ProviderRequest, onEvent: (e: StreamEvent) => void) => Promise<AssistantTurn>,
): Promise<AssistantTurn> {
  const key = keyOf(cfg);
  let began = false;
  const watch = (e: StreamEvent) => {
    began = true;
    onEvent(e);
  };
  const last = req.messages.at(-1);
  const justAttached = last?.role === "user" && Boolean(last.images?.length);
  // DeepSeek's API takes text only.
  let blind = cfg.provider === "deepseek" || noImages.has(key);
  let plain = noLevel.has(key);
  if (blind && justAttached) onEvent({ type: "notice", text: NO_IMAGES });
  for (;;) {
    try {
      return await run(plain ? { ...cfg, thinkingLevel: undefined } : cfg, blind ? withoutImages(req) : req, watch);
    } catch (err) {
      if (began || !(err instanceof ProviderError) || err.status < 400 || ["auth", "rate", "quota", "context", "aborted"].includes(err.kind)) throw err;
      const said = err.info.detail ?? err.message;
      if (!blind && hasImages(req.messages) && REFUSES_IMAGES.test(said)) {
        blind = true;
        noImages.add(key);
        onEvent({ type: "notice", text: NO_IMAGES });
      } else if (!plain && cfg.thinkingLevel && err.status < 500 && REFUSES_LEVEL.test(said)) {
        plain = true;
        noLevel.add(key);
        onEvent({ type: "notice", text: "This model does not take the chosen thinking level, so it uses its own." });
      } else throw err;
    }
  }
}
