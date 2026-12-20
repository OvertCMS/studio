/**
 * One interface over every provider: stream a reply (text and tool calls), list the models a key
 * can use, and test a connection. The chat never knows which provider it talks to.
 */
import { isDesktop } from "../../desktop/desktop";
import { cloudListModelsAI, cloudStreamAI, isCloudMode } from "../../lib/cloud";
import { hasKey, providerInfo, redact } from "../keys";
import type { AssistantTurn, ProviderConfig, ProviderRequest, StreamEvent } from "../types";
import { ProviderError } from "../types";
import { streamLocalAgent } from "./agent";
import { AnthropicParser, buildAnthropicRequest, listAnthropicModels, streamAnthropic } from "./anthropic";
import { DEMO_MODEL, streamDemo } from "./demo";
import { GeminiParser, buildGeminiRequest, listGeminiModels, streamGemini } from "./gemini";
import { OpenAiParser, buildOpenAiRequest, listOpenAiModels, nameOf, streamOpenAi } from "./openai";
import { httpError, networkError, readSse } from "./sse";

export { ProviderError };

async function streamViaCloud(cfg: ProviderConfig, req: ProviderRequest, onEvent: (e: StreamEvent) => void, signal?: AbortSignal): Promise<AssistantTurn> {
  const label = providerInfo(cfg.provider).label;
  let built: { init: RequestInit };
  if (cfg.provider === "anthropic") built = buildAnthropicRequest(cfg, req);
  else if (cfg.provider === "gemini") built = buildGeminiRequest(cfg, req);
  else built = buildOpenAiRequest(cfg, req);

  const body = typeof built.init.body === "string" ? JSON.parse(built.init.body) : built.init.body;
  let res: Response;
  try {
    res = await cloudStreamAI(
      {
        provider: cfg.provider,
        model: cfg.model,
        body,
        ...(cfg.baseUrl ? { baseUrl: cfg.baseUrl } : {}),
        ...(cfg.key ? { apiKey: cfg.key } : {}),
      },
      signal,
    );
  } catch (err) {
    throw networkError(label, err, signal);
  }
  if (!res.ok) throw httpError(label, res.status, await res.text().catch(() => ""), cfg.model);

  const parser = cfg.provider === "anthropic" ? new AnthropicParser(onEvent) : cfg.provider === "gemini" ? new GeminiParser(onEvent) : new OpenAiParser(onEvent, nameOf(cfg), cfg.provider);
  await readSse(res, (e) => parser.push(e), signal);
  return parser.finish();
}

async function listModelsViaCloud(cfg: ProviderConfig, signal?: AbortSignal): Promise<string[]> {
  const label = providerInfo(cfg.provider).label;
  let res: Response;
  try {
    res = await cloudListModelsAI(
      {
        provider: cfg.provider,
        ...(cfg.baseUrl ? { baseUrl: cfg.baseUrl } : {}),
        ...(cfg.key ? { apiKey: cfg.key } : {}),
        ...(cfg.provider === "custom" ? { keyless: !cfg.key && !hasKey("custom") } : {}),
      },
      signal,
    );
  } catch (err) {
    throw networkError(label, err, signal);
  }
  if (!res.ok) throw httpError(label, res.status, await res.text().catch(() => ""));
  const j = (await res.json().catch(() => ({}))) as { models?: string[] };
  return Array.isArray(j.models) ? j.models : [];
}

/** Streams one reply. Errors are ProviderErrors with short, redacted messages. */
export async function streamReply(cfg: ProviderConfig, req: ProviderRequest, onEvent: (e: StreamEvent) => void, signal?: AbortSignal): Promise<AssistantTurn> {
  try {
    if (cfg.provider === "demo") return await streamDemo(cfg, req, onEvent, signal);
    if (cfg.provider === "agent") return await streamLocalAgent(cfg, req, onEvent, signal);
    if (isCloudMode() && !isDesktop()) return await streamViaCloud(cfg, req, onEvent, signal);
    if (cfg.provider === "anthropic") return await streamAnthropic(cfg, req, onEvent, signal);
    if (cfg.provider === "gemini") return await streamGemini(cfg, req, onEvent, signal);
    return await streamOpenAi(cfg, req, onEvent, signal);
  } catch (err) {
    throw clean(err, cfg, signal);
  }
}

/** The models a key can use, from the provider (Anthropic: its models list too). */
export async function listModels(cfg: ProviderConfig, signal?: AbortSignal): Promise<string[]> {
  try {
    if (cfg.provider === "demo") return [DEMO_MODEL];
    if (cfg.provider === "agent") return [cfg.model];
    if (isCloudMode() && !isDesktop()) return await listModelsViaCloud(cfg, signal);
    if (cfg.provider === "anthropic") return await listAnthropicModels(cfg, signal);
    if (cfg.provider === "gemini") return await listGeminiModels(cfg, signal);
    return await listOpenAiModels(cfg, signal);
  } catch (err) {
    throw clean(err, cfg, signal);
  }
}

/** Test connection: the key works and the provider answers. Resolves with its models. */
export async function testConnection(cfg: ProviderConfig, signal?: AbortSignal): Promise<string[]> {
  if (cfg.provider === "agent") return [cfg.model];
  if (cfg.provider !== "custom" && cfg.provider !== "demo" && !cfg.key && !(isCloudMode() && !isDesktop() && hasKey(cfg.provider))) throw new ProviderError("Paste a key first.", 0, "auth");
  return listModels(cfg, signal);
}

function clean(err: unknown, cfg: ProviderConfig, signal?: AbortSignal): ProviderError {
  if (signal?.aborted) return new ProviderError("Stopped.", 0, "aborted");
  if (err instanceof ProviderError) return new ProviderError(redact(err.message, [cfg.key]), err.status, err.kind);
  return new ProviderError(redact(err instanceof Error ? err.message : String(err), [cfg.key]).slice(0, 200), 0, "bad");
}
