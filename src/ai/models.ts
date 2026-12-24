/**
 * Reactive model catalog for the active AI provider (local CLI account or API-key provider).
 *
 * Keeps one cached, authoritative list of `ModelOption` entries (including supported thinking
 * levels) per connected provider/agent so the Composer model picker, thinking-level control,
 * and AI Settings all read the same live list without duplicate fetches.
 */
import { useEffect, useSyncExternalStore } from "react";
import { isAgentId, providerInfo, readSettings, setProviderSettings, toModelOptions } from "./keys";
import { listModelOptions } from "./providers";
import type { ModelOption, ProviderConfig } from "./types";

interface CacheEntry {
  models: ModelOption[];
  loading: boolean;
  error: string | null;
  fetchedAt: number;
}

const TTL_MS = 60_000;
const MAX_CACHE_ENTRIES = 32;
const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<ModelOption[]>>();
const listeners = new Set<() => void>();
let version = 0;

function setCache(key: string, entry: CacheEntry) {
  cache.delete(key);
  cache.set(key, entry);
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

const notify = () => {
  version++;
  for (const fn of listeners) fn();
};

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};

export function modelCacheKey(cfg: Pick<ProviderConfig, "provider" | "agentId" | "model" | "baseUrl">): string {
  if (cfg.provider === "agent") {
    const aid = cfg.agentId || (isAgentId(cfg.model) ? cfg.model : "claude");
    return `agent:${aid}`;
  }
  if (cfg.provider === "custom") return `custom:${(cfg.baseUrl ?? "").trim().replace(/\/+$/, "")}`;
  return cfg.provider;
}

/** Immediate fallback options from saved settings or built-in suggestions before live fetch returns. */
function fallbackOptions(cfg: ProviderConfig): ModelOption[] {
  if (cfg.provider === "demo") return [{ id: "studio-demo", name: "Demo (no key)" }];
  if (cfg.provider === "agent") return [];
  const saved = readSettings().providers[cfg.provider]?.models ?? [];
  const suggestions = providerInfo(cfg.provider).suggestions;
  const merged = [...new Set([...saved, ...suggestions, ...(cfg.model ? [cfg.model] : [])])];
  return toModelOptions(cfg.provider, merged);
}

/** Fetches (or returns cached) real model options with thinking levels for `cfg`. */
export async function fetchProviderModels(cfg: ProviderConfig, { refresh = false }: { refresh?: boolean } = {}): Promise<ModelOption[]> {
  const key = modelCacheKey(cfg);
  const existing = cache.get(key);
  if (!refresh && existing && !existing.loading && existing.models.length > 0 && Date.now() - existing.fetchedAt < TTL_MS) {
    return existing.models;
  }
  const pending = inFlight.get(key);
  if (!refresh && pending) return pending;

  const seed = existing?.models.length ? existing.models : fallbackOptions(cfg);
  setCache(key, { models: seed, loading: true, error: null, fetchedAt: existing?.fetchedAt ?? 0 });
  notify();

  const run = listModelOptions(cfg, { refresh })
    .then((models) => {
      const finalModels = models.length ? models : seed;
      setCache(key, { models: finalModels, loading: false, error: null, fetchedAt: Date.now() });
      // Persist discovered model ids for API-key providers so offline/instant loads stay warm.
      if (cfg.provider !== "agent" && cfg.provider !== "demo" && models.length > 0) {
        const ids = models.slice(0, 200).map((m) => m.id);
        setProviderSettings(cfg.provider, { models: ids });
      }
      notify();
      return finalModels;
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : "Could not load models.";
      setCache(key, { models: seed, loading: false, error: msg, fetchedAt: existing?.fetchedAt ?? 0 });
      notify();
      return seed;
    })
    .finally(() => {
      inFlight.delete(key);
    });

  inFlight.set(key, run);
  return run;
}

/** Reactive hook returning live models + thinking levels for `cfg` (auto-fetches on mount/switch). */
export function useProviderModels(cfg: ProviderConfig | null): {
  models: ModelOption[];
  loading: boolean;
  error: string | null;
  refresh: () => void;
} {
  useSyncExternalStore(subscribe, () => version);
  const key = cfg ? modelCacheKey(cfg) : "";

  useEffect(() => {
    if (!cfg || !key) return;
    const entry = cache.get(key);
    if (!entry || (!entry.loading && Date.now() - entry.fetchedAt >= TTL_MS)) {
      void fetchProviderModels(cfg);
    }
  }, [key]);

  if (!cfg) {
    return { models: [], loading: false, error: null, refresh: () => undefined };
  }
  const entry = cache.get(key);
  return {
    models: entry?.models.length ? entry.models : fallbackOptions(cfg),
    loading: entry?.loading ?? false,
    error: entry?.error ?? null,
    refresh: () => {
      void fetchProviderModels(cfg, { refresh: true });
    },
  };
}
