/**
 * One interface over every provider: stream a reply (text and tool calls), list the models a key
 * can use, and test a connection. The chat never knows which provider it talks to.
 */
import { isDesktop } from "../../desktop/desktop";
import { cloudListModelsAI, cloudStreamAI, isCloudMode } from "../../lib/cloud";
import { fetchAgentModels } from "../agents";
import { hasKey, isAgentId, modelLabel, providerInfo, redact, thinkingLevelsForModel, toModelOptions } from "../keys";
import type { AssistantTurn, ModelOption, ProviderConfig, ProviderRequest, StreamEvent } from "../types";
import { ProviderError } from "../types";
import { adapted } from "./adapt";
import { streamLocalAgent } from "./agent";
import { AnthropicParser, buildAnthropicRequest, listAnthropicModels, streamAnthropic } from "./anthropic";
import { DEMO_MODEL, streamDemo } from "./demo";
import { GeminiParser, buildGeminiRequest, listGeminiModels, streamGemini } from "./gemini";
import { OpenAiParser, buildOpenAiRequest, listOpenAiModelOptions, listOpenAiModels, nameOf, streamOpenAi } from "./openai";
import { streamResponses } from "./openaiResponses";
import { httpError, networkError, readSse } from "./sse";

export { ProviderError };

async function streamViaCloud(cfg: ProviderConfig, req: ProviderRequest, onEvent: (e: StreamEvent) => void, signal?: AbortSignal): Promise<AssistantTurn> {
  const label = providerInfo(cfg.provider).label;
  let built: { init: RequestInit; prefix?: string };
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
  if (!res.ok) throw httpError(label, res.status, await res.text().catch(() => ""), cfg.model, res.headers.get("retry-after"));

  const parser = cfg.provider === "anthropic" ? new AnthropicParser(onEvent, built.prefix) : cfg.provider === "gemini" ? new GeminiParser(onEvent) : new OpenAiParser(onEvent, nameOf(cfg), cfg.provider, cfg.model);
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
    const viaCloud = isCloudMode() && !isDesktop();
    return await adapted(cfg, req, onEvent, (c, r, on) => {
      if (viaCloud) return streamViaCloud(c, r, on, signal);
      if (c.provider === "anthropic") return streamAnthropic(c, r, on, signal);
      if (c.provider === "gemini") return streamGemini(c, r, on, signal);
      if (c.provider === "openai") return streamResponses(c, r, on, signal);
      return streamOpenAi(c, r, on, signal);
    });
  } catch (err) {
    throw clean(err, cfg, signal);
  }
}

/** The models a key or local AI account can use, as plain ids. */
export async function listModels(cfg: ProviderConfig, signal?: AbortSignal): Promise<string[]> {
  try {
    if (cfg.provider === "demo") return [DEMO_MODEL];
    if (cfg.provider === "agent") {
      const agentId = cfg.agentId || (isAgentId(cfg.model) ? cfg.model : "claude");
      const opts = await fetchAgentModels(agentId);
      return opts.length ? opts.map((m) => m.id) : [cfg.model];
    }
    if (isCloudMode() && !isDesktop()) return await listModelsViaCloud(cfg, signal);
    if (cfg.provider === "anthropic") return await listAnthropicModels(cfg, signal);
    if (cfg.provider === "gemini") return await listGeminiModels(cfg, signal);
    return await listOpenAiModels(cfg, signal);
  } catch (err) {
    throw clean(err, cfg, signal);
  }
}

/** Rich model options (names, groups, thinking levels) for any connected provider or local AI account. */
export async function listModelOptions(cfg: ProviderConfig, { signal, refresh = false }: { signal?: AbortSignal; refresh?: boolean } = {}): Promise<ModelOption[]> {
  try {
    if (cfg.provider === "demo") return [{ id: DEMO_MODEL, name: "Demo (no key)" }];
    if (cfg.provider === "agent") {
      const agentId = cfg.agentId || (isAgentId(cfg.model) ? cfg.model : "claude");
      return await fetchAgentModels(agentId, refresh);
    }
    if (isCloudMode() && !isDesktop()) {
      return toModelOptions(cfg.provider, await listModelsViaCloud(cfg, signal));
    }
    if (cfg.provider === "anthropic") {
      return toModelOptions("anthropic", await listAnthropicModels(cfg, signal));
    }
    if (cfg.provider === "gemini") {
      return toModelOptions("gemini", await listGeminiModels(cfg, signal));
    }
    const raw = await listOpenAiModelOptions(cfg, signal);
    return raw.map((m) => {
      const inferred = thinkingLevelsForModel(cfg.provider, m.id);
      const thinkingLevels = inferred.length ? inferred : m.supportsReasoning ? (["low", "medium", "high"] as const) : [];
      const group = m.id.includes("/") ? m.id.split("/")[0] : providerInfo(cfg.provider).label;
      return {
        id: m.id,
        name: m.name || modelLabel(m.id),
        group,
        ...(thinkingLevels.length ? { thinkingLevels: [...thinkingLevels], defaultThinkingLevel: toModelOptions(cfg.provider, [m.id])[0]?.defaultThinkingLevel ?? "medium" } : {}),
        ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
      };
    });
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

function attachMeta(target: ProviderError, err: unknown): ProviderError {
  const meta = (err as { agentMeta?: unknown } | null)?.agentMeta;
  if (meta && typeof meta === "object") {
    (target as ProviderError & { agentMeta?: unknown }).agentMeta = meta;
  }
  return target;
}

export function cleanProviderError(err: unknown, cfg: ProviderConfig, signal?: AbortSignal): ProviderError {
  if (signal?.aborted) return attachMeta(new ProviderError("Stopped.", 0, "aborted"), err);
  if (err instanceof ProviderError) return attachMeta(new ProviderError(redact(err.message, [cfg.key]), err.status, err.kind, { ...err.info, ...(err.info.detail ? { detail: redact(err.info.detail, [cfg.key]) } : {}) }), err);
  return attachMeta(new ProviderError(redact(err instanceof Error ? err.message : String(err), [cfg.key]).slice(0, 200), 0, "bad"), err);
}

function clean(err: unknown, cfg: ProviderConfig, signal?: AbortSignal): ProviderError {
  return cleanProviderError(err, cfg, signal);
}
