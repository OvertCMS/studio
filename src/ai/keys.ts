/**
 * The BYOK key store, in this browser only. Keys never go to OvertCMS Core: they sit in
 * localStorage under `overtcms.studio.ai.keys` (or in sessionStorage with "Session only", so they
 * go when the tab closes; in the desktop app, in the system keychain instead of localStorage), and
 * only the provider adapters read them, to call the provider directly.
 * They never appear in logs, toasts, threads, exports or the prompt: every provider error passes
 * through `redact()`, and the interface shows the last four characters at most.
 *
 * The rest of the AI settings (which provider and model, base URLs, the Schema tier) are not
 * secret and stay in localStorage under `overtcms.studio.ai.settings`.
 */
import { cloudDeleteProvider, cloudSaveProvider, cloudUpdatePrefs, cloudWipeProviders, isCloudMode, type CloudProvidersView } from "../lib/cloud";
import { isDesktop, keychainStorage } from "../desktop/desktop";
import type { ModelOption, PermissionMode, ProviderConfig, ProviderId, ThinkingLevel } from "./types";

export const KEYS_KEY = "overtcms.studio.ai.keys";
export const SETTINGS_KEY = "overtcms.studio.ai.settings";

export interface ProviderInfo {
  id: ProviderId;
  label: string;
  /** Whether a key is needed (a custom server may not need one). */
  keyRequired: boolean;
  /** Placeholder of the key field. */
  keyHint: string;
  defaultModel: string;
  /** Model ids offered before (and beside) the provider's own list. */
  suggestions: string[];
  /** Whether the model list comes from the provider after a successful test. */
  listsModels: boolean;
  /** Where to create a key, linked beside the key field. */
  keyUrl?: string;
}

export const PROVIDERS: ProviderInfo[] = [
  { id: "anthropic", label: "Anthropic", keyRequired: true, keyHint: "sk-ant-…", defaultModel: "claude-sonnet-5-6", suggestions: ["claude-sonnet-5-6", "claude-opus-5-6", "claude-sonnet-5-5", "claude-haiku-5-5"], listsModels: true },
  { id: "openai", label: "OpenAI", keyRequired: true, keyHint: "sk-…", defaultModel: "", suggestions: [], listsModels: true },
  { id: "gemini", label: "Google Gemini", keyRequired: true, keyHint: "AIza…", defaultModel: "", suggestions: [], listsModels: true },
  // DeepSeek's general model (its docs' default, and the one every example uses); deepseek-v4-pro is
  // the larger one. DeepSeek announced the end of the legacy names deepseek-chat and deepseek-reasoner
  // for 2026-07-24.
  { id: "deepseek", label: "DeepSeek", keyRequired: true, keyHint: "sk-…", defaultModel: "deepseek-flash", suggestions: ["deepseek-flash", "deepseek-v4-pro"], listsModels: true, keyUrl: "https://platform.deepseek.com/api_keys" },
  { id: "openrouter", label: "OpenRouter", keyRequired: true, keyHint: "sk-or-…", defaultModel: "", suggestions: [], listsModels: true },
  { id: "custom", label: "Custom (OpenAI-compatible)", keyRequired: false, keyHint: "Optional", defaultModel: "", suggestions: [], listsModels: true },
  { id: "demo", label: "Demo (no key)", keyRequired: false, keyHint: "", defaultModel: "studio-demo", suggestions: [], listsModels: false },
];

const AGENT_PROVIDER_INFO: ProviderInfo = {
  id: "agent",
  label: "AI account",
  keyRequired: false,
  keyHint: "",
  defaultModel: "claude",
  suggestions: [],
  listsModels: true,
};

const AGENT_LABELS: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
  gemini: "Gemini CLI",
  opencode: "OpenCode",
  copilot: "Copilot CLI",
  kiro: "Kiro",
};

export const isAgentId = (v: unknown): boolean => typeof v === "string" && Object.prototype.hasOwnProperty.call(AGENT_LABELS, v);
export const agentLabel = (agentId: string): string => AGENT_LABELS[agentId] ?? agentId;

export const providerInfo = (id: ProviderId) => (id === "agent" ? AGENT_PROVIDER_INFO : PROVIDERS.find((p) => p.id === id)!);
export const isProviderId = (v: unknown): v is ProviderId => v === "agent" || (typeof v === "string" && PROVIDERS.some((p) => p.id === v));

export interface ProviderSettings {
  model?: string;
  /** When `id === "agent"`, the connected local CLI account ("claude", "codex", "opencode", …). */
  agentId?: string;
  /** Per-agent chosen model id so switching between Claude Code, Codex and OpenCode keeps each one's model. */
  agentModels?: Record<string, string>;
  /** Selected thinking / reasoning level for models that support it. */
  thinkingLevel?: ThinkingLevel;
  baseUrl?: string;
  /** The provider's model list from the last successful test (not secret). */
  models?: string[];
  /** A custom server saved without a key (a local model server): ready with its address alone. */
  keyless?: boolean;
  /** The demo: turned on (it has no key to save). */
  enabled?: boolean;
}

export interface AiSettings {
  /** Keys in sessionStorage (gone when the tab closes) instead of localStorage. */
  session: boolean;
  /** The provider the chat uses. */
  active: ProviderId | null;
  providers: Partial<Record<ProviderId, ProviderSettings>>;
  /** Schema tools: run at once (default) or ask first. High-Impact tools always ask. */
  schemaTier: "confirm" | "auto";
  /** Permission mode for chat runs: "ask" (default) or "full". */
  permissionMode: PermissionMode;
  /** Play subtle sound/notification when a turn finishes or asks for input while unfocused. */
  notifications: boolean;
  /** Enable native provider web search where supported (Anthropic, OpenRouter). */
  webSearch: boolean;
}

const DEFAULTS: AiSettings = { session: false, active: null, providers: {}, schemaTier: "auto", permissionMode: "ask", notifications: true, webSearch: true };

type KeyMap = Partial<Record<ProviderId, string>>;

// Storage, tolerant of browsers that refuse it ------------------------------------------------

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function storage(kind: "local" | "session"): Store | null {
  try {
    return kind === "local" ? globalThis.localStorage : globalThis.sessionStorage;
  } catch {
    return null;
  }
}

/** Where saved (not session-only) keys live: the keychain in the desktop app, else localStorage. */
const savedKeys = (): Store | null => (isDesktop() ? keychainStorage : storage("local"));

function readJson<T>(where: Store | null, key: string): T | null {
  try {
    const raw = where?.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function write(where: Store | null, key: string, value: unknown) {
  try {
    if (value === null) where?.removeItem(key);
    else where?.setItem(key, JSON.stringify(value));
  } catch {
    // Storage full or refused: the change lasts until the page closes.
  }
}

// Change notification (for useSyncExternalStore) -------------------------------------------

const listeners = new Set<() => void>();
let version = 0;
export const subscribeKeys = (fn: () => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};
export const keysVersion = () => version;
function changed() {
  version++;
  for (const l of listeners) l();
}

// Cloud encrypted BYOK state (metadata & masked hints only — plaintext keys never live in browser storage) ---
type CloudProviderState = { configured: boolean; keyHint: string };
let cloudProviders: Partial<Record<ProviderId, CloudProviderState>> = {};

export function hydrateCloudProviders(view: CloudProvidersView) {
  const nextMap: Partial<Record<ProviderId, CloudProviderState>> = {};
  const prev = readSettings();
  const nextProviders: Partial<Record<ProviderId, ProviderSettings>> = { ...prev.providers };
  for (const item of view.providers ?? []) {
    if (!isProviderId(item.provider)) continue;
    nextMap[item.provider] = { configured: Boolean(item.configured), keyHint: item.keyHint ?? "" };
    nextProviders[item.provider] = {
      ...nextProviders[item.provider],
      ...(item.model ? { model: item.model } : {}),
      ...(item.baseUrl ? { baseUrl: item.baseUrl } : {}),
      ...(typeof item.keyless === "boolean" ? { keyless: item.keyless } : {}),
    };
  }
  cloudProviders = nextMap;
  const active = isProviderId(view.activeProvider) ? view.activeProvider : prev.active;
  const schemaTier = view.schemaTier === "auto" ? "auto" : view.schemaTier === "confirm" ? "confirm" : prev.schemaTier;
  write(storage("local"), SETTINGS_KEY, { ...prev, active, schemaTier, providers: nextProviders });
  // Ensure no legacy plaintext keys remain in browser storage in Cloud mode.
  write(savedKeys(), KEYS_KEY, null);
  write(storage("session"), KEYS_KEY, null);
  changed();
}

export function resetCloudProviders() {
  cloudProviders = {};
  changed();
}

// Settings ------------------------------------------------------------------------------------

export function readSettings(): AiSettings {
  const raw = readJson<Partial<AiSettings>>(storage("local"), SETTINGS_KEY) ?? {};
  return {
    session: raw.session === true,
    active: isProviderId(raw.active) ? raw.active : null,
    providers: raw.providers && typeof raw.providers === "object" ? raw.providers : {},
    schemaTier: raw.schemaTier === "confirm" ? "confirm" : raw.schemaTier === "auto" ? "auto" : DEFAULTS.schemaTier,
    permissionMode: raw.permissionMode === "full" ? "full" : "ask",
    notifications: raw.notifications !== false,
    webSearch: raw.webSearch !== false,
  };
}

/** Desktop keeps all AI keys, prefs and traffic local (system keychain, direct calls). */
const useCloudVault = () => isCloudMode() && !isDesktop();

export function writeSettings(patch: Partial<AiSettings>) {
  const merged = { ...readSettings(), ...patch };
  write(storage("local"), SETTINGS_KEY, merged);
  changed();
  if (useCloudVault() && (patch.active !== undefined || patch.schemaTier !== undefined)) {
    void cloudUpdatePrefs({
      ...(patch.active !== undefined ? { activeProvider: patch.active ?? "" } : {}),
      ...(patch.schemaTier !== undefined ? { schemaTier: patch.schemaTier } : {}),
    }).catch(() => undefined);
  }
}

export function setProviderSettings(id: ProviderId, patch: ProviderSettings) {
  const s = readSettings();
  const next = { ...s.providers[id], ...patch };
  writeSettings({ providers: { ...s.providers, [id]: next } });
  if (useCloudVault() && id !== "demo" && id !== "agent" && (patch.model !== undefined || patch.baseUrl !== undefined || patch.keyless !== undefined)) {
    void cloudSaveProvider(id, {
      ...(patch.model !== undefined ? { model: patch.model } : {}),
      ...(patch.baseUrl !== undefined ? { baseUrl: patch.baseUrl } : {}),
      ...(patch.keyless !== undefined ? { keyless: patch.keyless } : {}),
    })
      .then((summary) => {
        cloudProviders = { ...cloudProviders, [id]: { configured: summary.configured, keyHint: summary.keyHint ?? "" } };
        changed();
      })
      .catch(() => undefined);
  }
}

// Keys ----------------------------------------------------------------------------------------

const keyStorage = (session = readSettings().session) => (session ? storage("session") : savedKeys());
const readKeys = (): KeyMap => readJson<KeyMap>(keyStorage(), KEYS_KEY) ?? {};

/** The key saved for a provider (for the adapters only: never show or log it). */
export function getKey(id: ProviderId): string | undefined {
  if (useCloudVault()) return undefined;
  const k = readKeys()[id];
  return typeof k === "string" && k ? k : undefined;
}

export const hasKey = (id: ProviderId) => (useCloudVault() ? Boolean(cloudProviders[id]?.configured) : Boolean(getKey(id)));

/** Masked hint for a saved key (works in both browser-local and Cloud encrypted-vault modes). */
export const keyHintOf = (id: ProviderId): string => (useCloudVault() ? cloudProviders[id]?.keyHint || (cloudProviders[id]?.configured ? "••••" : "") : mask(getKey(id)));

/** Resolves to null, or to why Cloud did not take it (the key is then as it was before). */
export async function saveKey(id: ProviderId, key: string): Promise<string | null> {
  const trimmed = key.trim();
  if (useCloudVault()) {
    if (id === "demo" || id === "agent") return null;
    const before = cloudProviders[id];
    const undo = (err: unknown) => {
      cloudProviders = { ...cloudProviders };
      if (before) cloudProviders[id] = before;
      else delete cloudProviders[id];
      changed();
      return err instanceof Error && err.message ? err.message : "OvertCMS Cloud is not reachable.";
    };
    if (!trimmed) {
      delete cloudProviders[id];
      changed();
      return cloudDeleteProvider(id).then(() => null, undo);
    }
    cloudProviders = { ...cloudProviders, [id]: { configured: true, keyHint: mask(trimmed) } };
    changed();
    const cur = readSettings().providers[id];
    return cloudSaveProvider(id, {
      apiKey: trimmed,
      ...(cur?.model ? { model: cur.model } : {}),
      ...(cur?.baseUrl ? { baseUrl: cur.baseUrl } : {}),
    }).then((summary) => {
      cloudProviders = { ...cloudProviders, [id]: { configured: summary.configured, keyHint: summary.keyHint ?? mask(trimmed) } };
      changed();
      return null;
    }, undo);
  }
  const keys = readKeys();
  if (trimmed) keys[id] = trimmed;
  else delete keys[id];
  write(keyStorage(), KEYS_KEY, Object.keys(keys).length ? keys : null);
  changed();
  return null;
}

export function removeKey(id: ProviderId) {
  return saveKey(id, "");
}

/** Switches between localStorage and sessionStorage, moving the saved keys across. */
export function setSessionOnly(session: boolean) {
  const from = keyStorage(readSettings().session);
  const to = keyStorage(session);
  if (from !== to) {
    const keys = readJson<KeyMap>(from, KEYS_KEY);
    write(from, KEYS_KEY, null);
    if (keys && Object.keys(keys).length) write(to, KEYS_KEY, keys);
  }
  writeSettings({ session });
}

/** Removes every saved key, from both storages. Settings (models, base URLs) stay. Resolves to null, or to why Cloud kept its keys. */
export async function wipeKeys(): Promise<string | null> {
  write(savedKeys(), KEYS_KEY, null);
  write(storage("session"), KEYS_KEY, null);
  if (!useCloudVault()) {
    changed();
    return null;
  }
  const before = cloudProviders;
  cloudProviders = {};
  changed();
  return cloudWipeProviders().then(
    () => null,
    (err: unknown) => {
      cloudProviders = before;
      changed();
      return err instanceof Error && err.message ? err.message : "OvertCMS Cloud is not reachable.";
    },
  );
}

/** A key as the interface may show it: its last four characters at most. */
export function mask(key: string | undefined | null): string {
  if (!key) return "";
  return key.length >= 12 ? `••••${key.slice(-4)}` : "••••";
}

/**
 * The providers ready to use: a key saved, or a custom server with its address that was saved
 * without a key. A custom server whose key was removed (or wiped) is not ready until saved again.
 */
export function configuredProviders(): ProviderId[] {
  const s = readSettings();
  const custom = s.providers.custom;
  const list = PROVIDERS.filter((p) => (p.id === "demo" ? s.providers.demo?.enabled === true : p.id === "custom" ? Boolean(custom?.baseUrl) && (hasKey("custom") || custom?.keyless === true) : hasKey(p.id))).map((p) => p.id);
  const agent = s.providers.agent;
  if (isDesktop() && agent?.enabled === true && (agent.agentId || agent.model)) {
    return ["agent", ...list];
  }
  return list;
}

/** Resolves the active local CLI account id ("opencode", "claude", …), migrating legacy settings where `model` held the agent id. */
export function resolveAgentId(p?: ProviderSettings): string {
  if (p?.agentId && isAgentId(p.agentId)) return p.agentId;
  if (p?.model && isAgentId(p.model)) return p.model;
  return p?.agentId?.trim() || "claude";
}

/** Selects a local CLI AI account (Claude Code, Codex, Gemini CLI, OpenCode, etc.) on this computer, optionally picking a specific model. */
export function useLocalAgent(agentId: string, modelId?: string) {
  const prev = readSettings().providers.agent ?? {};
  const nextAgentModels = { ...(prev.agentModels ?? {}) };
  const chosenModel = modelId !== undefined ? modelId.trim() : nextAgentModels[agentId] ?? "";
  if (chosenModel) nextAgentModels[agentId] = chosenModel;
  setProviderSettings("agent", {
    enabled: true,
    agentId,
    model: chosenModel || agentId,
    agentModels: nextAgentModels,
  });
  writeSettings({ active: "agent" });
}

/** Switches the active provider and model (plus optional local agentId and thinkingLevel). */
export function setActiveModel(
  provider: ProviderId,
  model: string,
  opts?: { agentId?: string; thinkingLevel?: ThinkingLevel },
) {
  if (provider === "agent") {
    const prev = readSettings().providers.agent ?? {};
    const agentId = opts?.agentId || resolveAgentId(prev);
    const cleanModel = model.trim();
    const nextAgentModels = { ...(prev.agentModels ?? {}), ...(cleanModel && !isAgentId(cleanModel) ? { [agentId]: cleanModel } : {}) };
    setProviderSettings("agent", {
      enabled: true,
      agentId,
      model: cleanModel || agentId,
      agentModels: nextAgentModels,
      ...(opts && "thinkingLevel" in opts ? { thinkingLevel: opts.thinkingLevel } : {}),
    });
    writeSettings({ active: "agent" });
    return;
  }
  setProviderSettings(provider, {
    model: model.trim(),
    ...(opts && "thinkingLevel" in opts ? { thinkingLevel: opts.thinkingLevel } : {}),
  });
  writeSettings({ active: provider });
}

/** Updates the thinking / reasoning effort level for the currently active provider. */
export function setThinkingLevel(level: ThinkingLevel | undefined) {
  const cfg = activeConfig();
  if (!cfg) return;
  setProviderSettings(cfg.provider, { thinkingLevel: level });
}

/** Turns the demo on and makes it the provider in use: the chat works without a key. */
export function startDemo() {
  setProviderSettings("demo", { enabled: true, model: providerInfo("demo").defaultModel });
  writeSettings({ active: "demo" });
}

/**
 * `STUDIO_DEMO=on`: a Studio set up for trying out starts with the demo on, and in use when no
 * other provider is ready. Only until the person decides: once they turn it off (or on), that
 * choice is kept and this does nothing.
 */
export function offerDemo() {
  const s = readSettings();
  if (s.providers.demo?.enabled !== undefined) return;
  setProviderSettings("demo", { enabled: true, model: providerInfo("demo").defaultModel });
  if (!s.active || !configuredProviders().includes(s.active)) writeSettings({ active: "demo" });
}

/** Turns the demo off; the chat falls back to a connected provider, if any. */
export function stopDemo() {
  const s = readSettings();
  writeSettings({ providers: { ...s.providers, demo: { ...s.providers.demo, enabled: false } }, active: s.active === "demo" ? null : s.active });
}

/**
 * The providers Studio lists (Connect AI, Settings → AI). The keyless demo is listed only in a
 * Studio set up for trying out (`STUDIO_DEMO=on`, `store.config.demo`); people never see it otherwise.
 */
export const listedProviders = (demo: boolean): ProviderInfo[] => PROVIDERS.filter((p) => demo || p.id !== "demo");

/** Outside `STUDIO_DEMO=on`: a demo still on (or in use) from an earlier run in this browser is turned off. */
export function retireDemo() {
  const s = readSettings();
  if (s.providers.demo?.enabled === true || s.active === "demo") stopDemo();
}

/** What the chat calls: the active provider, its key and model; null when nothing is set up. */
export function activeConfig(): ProviderConfig | null {
  const s = readSettings();
  const ready = configuredProviders();
  const id = s.active && ready.includes(s.active) ? s.active : ready[0];
  if (!id) return null;
  const cfg = providerConfig(id);
  return cfg.model ? cfg : null;
}

/**
 * Picks the fastest cheap configured API-key model for background utility tasks (auto-titling,
 * manual title regeneration, voice cleanup) without wasting heavy reasoning tokens or spawning a CLI.
 */
export function utilityConfig(): ProviderConfig | null {
  const ready = configuredProviders().filter((p) => p !== "agent" && p !== "demo");
  if (!ready.length) return null;
  const fastModels: Partial<Record<ProviderId, string[]>> = {
    anthropic: ["claude-haiku-5-5", "claude-3-5-haiku-latest"],
    openai: ["gpt-5-mini", "gpt-4o-mini"],
    gemini: ["gemini-2.5-flash", "gemini-2.0-flash"],
    deepseek: ["deepseek-flash"],
  };
  const order: Array<Exclude<ProviderId, "agent" | "demo">> = ["anthropic", "openai", "gemini", "deepseek", "openrouter", "custom"];
  for (const pid of order) {
    if (!ready.includes(pid)) continue;
    const base = providerConfig(pid);
    if (!base.model && !fastModels[pid]?.length) continue;
    const savedList = readSettings().providers[pid]?.models ?? [];
    const preferred = fastModels[pid]?.find((m) => savedList.length === 0 || savedList.includes(m));
    return {
      ...base,
      model: preferred || base.model,
      thinkingLevel: "off",
      webSearch: false,
    };
  }
  return null;
}

/**
 * The config of one provider (for "agent", of one local AI account: `agentId`, else the one in use),
 * as `activeConfig` gives it for the active one. The model picker lists any connected provider's
 * models with it; its `model` is empty when none is chosen and the provider has no default.
 */
export function providerConfig(id: ProviderId, agentId?: string): ProviderConfig {
  const s = readSettings();
  const p = s.providers[id] ?? {};
  if (id === "agent") {
    const aid = agentId?.trim() || resolveAgentId(p);
    const savedForAgent = p.agentModels?.[aid]?.trim();
    const rawModel = aid === resolveAgentId(p) ? p.model?.trim() || "" : "";
    const model = savedForAgent || (rawModel && !isAgentId(rawModel) ? rawModel : aid);
    return {
      provider: "agent",
      agentId: aid,
      model,
      ...(p.thinkingLevel ? { thinkingLevel: p.thinkingLevel } : {}),
    };
  }
  const model = p.model?.trim() || providerInfo(id).defaultModel;
  return {
    provider: id,
    key: getKey(id),
    model,
    ...(p.thinkingLevel ? { thinkingLevel: p.thinkingLevel } : {}),
    baseUrl: p.baseUrl,
    ...(s.webSearch && (id === "anthropic" || id === "openrouter") ? { webSearch: true } : {}),
  };
}

export interface ClaudeCaps {
  /** Takes `thinking: adaptive` and `output_config.effort` (4.6 and later); older ones take a token budget. */
  adaptive: boolean;
  /** Thinks without being asked to (5 and later). */
  thinksByDefault: boolean;
  /** Thinking can be turned off. */
  canTurnOff: boolean;
  /** Refuses reasoning whose conversation changed before it (see anthropic.ts). */
  checksReasoning: boolean;
  levels: ThinkingLevel[];
  /** The level used when none is sent. */
  defaultLevel: ThinkingLevel;
  maxOutput: number;
}

/** What a Claude model accepts, from its id (platform.claude.com: Thinking configuration, Effort). */
export function claudeCaps(model: string): ClaudeCaps {
  const low = model.trim().toLowerCase();
  // "claude-opus-4-20250514" is Opus 4: a date is not a minor version.
  const m = /claude-(opus|sonnet|haiku|fable|mythos)-(\d{1,2})(?!\d)(?:[-.](\d{1,2})(?!\d))?/.exec(low);
  if (!m) {
    const thinks = /claude-3[-.]7/.test(low);
    return { adaptive: false, thinksByDefault: false, canTurnOff: true, checksReasoning: false, levels: thinks ? ["low", "medium", "high"] : [], defaultLevel: "medium", maxOutput: thinks ? 64_000 : 8192 };
  }
  const family = m[1]!;
  const v = Number(m[2]) * 100 + Number(m[3] ?? 0);
  if (v < 406) {
    return { adaptive: false, thinksByDefault: false, canTurnOff: true, checksReasoning: false, levels: ["low", "medium", "high"], defaultLevel: "medium", maxOutput: family === "opus" && v < 405 ? 32_000 : 64_000 };
  }
  const canTurnOff = family === "haiku" ? v <= 505 : (family === "opus" || family === "sonnet") && v <= 500;
  const mediumByDefault = (family === "opus" && v >= 505) || (family === "sonnet" && v >= 506) || (family === "haiku" && v >= 505);
  return {
    adaptive: true,
    thinksByDefault: v >= 500,
    canTurnOff,
    checksReasoning: v >= (family === "fable" || family === "mythos" ? 501 : 505),
    levels: v >= 407 ? ["low", "medium", "high", "xhigh", "max"] : ["low", "medium", "high", "max"],
    defaultLevel: mediumByDefault ? "medium" : "high",
    maxOutput: 128_000,
  };
}

/** Whether leaving a model's thinking off is a real choice (else its own default applies). */
export function canTurnThinkingOff(provider: ProviderId, model: string): boolean {
  if (provider === "anthropic") return claudeCaps(model).canTurnOff;
  return provider === "gemini" && /gemini-2\.5-flash/.test(model);
}

/** "gpt-5.4-mini" → 504; undefined for anything that is not a numbered GPT. */
export function gptVersion(model: string): number | undefined {
  const m = /^gpt-(\d+)(?:\.(\d+))?/.exec(model.trim().toLowerCase().replace(/^.*\//, ""));
  return m ? Number(m[1]) * 100 + Number(m[2] ?? 0) : undefined;
}

/** Infers selectable thinking/reasoning effort levels for a model across all supported providers. */
export function thinkingLevelsForModel(provider: ProviderId, modelId: string, known?: ModelOption): ThinkingLevel[] {
  if (known?.thinkingLevels) return known.thinkingLevels;
  const low = modelId.trim().toLowerCase().replace(/^models\//, "");
  const bare = low.includes("/") ? low.slice(low.lastIndexOf("/") + 1) : low;
  if (!bare || provider === "demo") return [];

  if (bare.startsWith("claude-")) return claudeCaps(bare).levels;
  // OpenAI's reasoning models: o-series, and GPT-5 and later (not their "chat" variants).
  if (/^o[134](?:-|$)/.test(bare)) return ["low", "medium", "high"];
  const gpt = gptVersion(bare);
  if (gpt !== undefined && gpt >= 500 && !bare.includes("-chat")) {
    if (gpt >= 600) return ["low", "medium", "high", "xhigh", "max"];
    return gpt >= 502 || bare.includes("codex-max") ? ["low", "medium", "high", "xhigh"] : ["low", "medium", "high"];
  }
  // Google Gemini 2.5 and later.
  if (/^gemini-(2\.5|[3-9]|helium)/.test(bare)) return /^gemini-(4-neon|4-hydrogen|helium)/.test(bare) ? ["low", "medium", "high", "xhigh"] : ["low", "medium", "high"];
  // DeepSeek reasoning / V4 models
  if (bare.startsWith("deepseek-") && (bare.includes("reasoner") || bare.includes("r1") || bare.includes("v4"))) {
    return ["low", "medium", "high"];
  }
  return [];
}

const LEVEL_ORDER: ThinkingLevel[] = ["minimal", "low", "medium", "high", "xhigh", "max"];

/**
 * The level to send for the model in use. The chosen level is kept per provider, so it may come from
 * another model: one this model does not have becomes the nearest below it, and a model that takes
 * none gets none, since providers refuse a request with a level they do not know.
 */
export function levelToSend(cfg: Pick<ProviderConfig, "provider" | "model" | "thinkingLevel">): ThinkingLevel | undefined {
  const want = cfg.thinkingLevel;
  if (!want) return undefined;
  if (want === "off") return canTurnThinkingOff(cfg.provider, cfg.model) ? "off" : undefined;
  const levels = thinkingLevelsForModel(cfg.provider, cfg.model);
  // OpenRouter's own list says which models reason; it leaves out what a model does not take.
  if (!levels.length) return cfg.provider === "openrouter" ? want : undefined;
  if (levels.includes(want)) return want;
  const at = LEVEL_ORDER.indexOf(want);
  return [...levels].reverse().find((l) => LEVEL_ORDER.indexOf(l) <= at) ?? levels[0];
}

/** The level a model uses when none is chosen, as the picker names it. */
function defaultLevelOf(provider: ProviderId, model: string, levels: ThinkingLevel[]): ThinkingLevel | undefined {
  const bare = model.replace(/^.*\//, "").toLowerCase();
  if (bare.startsWith("claude-")) return claudeCaps(bare).defaultLevel;
  return levels.includes("medium") ? "medium" : levels[0];
}

/** Human-readable label for a thinking effort level. */
export function thinkingLevelLabel(level: ThinkingLevel | undefined): string {
  switch (level) {
    case "off":
      return "Off";
    case "minimal":
      return "Minimal";
    case "low":
      return "Low";
    case "medium":
      return "Medium";
    case "high":
      return "High";
    case "xhigh":
      return "Extra High";
    case "max":
      return "Max";
    default:
      return "Default";
  }
}

/** Converts plain model id strings into structured ModelOption entries with inferred names & thinking levels. */
export function toModelOptions(provider: ProviderId, ids: string[]): ModelOption[] {
  const seen = new Set<string>();
  const out: ModelOption[] = [];
  for (const raw of ids) {
    const id = raw.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const levels = thinkingLevelsForModel(provider, id);
    const group = id.includes("/") ? id.split("/")[0] : providerInfo(provider).label;
    out.push({
      id,
      name: modelLabel(id),
      group,
      ...(levels.length ? { thinkingLevels: levels, defaultThinkingLevel: defaultLevelOf(provider, id, levels) } : {}),
    });
  }
  return out;
}

/** A short name for the model pill: "Claude Sonnet 5.5", or the model id. */
export function modelLabel(model: string): string {
  if (!model) return "";
  if (model === "studio-demo") return "Demo";
  if (AGENT_LABELS[model]) return AGENT_LABELS[model]!;
  const clean = model.replace(/^models\//, "");
  const bare = clean.includes("/") ? clean.slice(clean.indexOf("/") + 1) : clean;
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d+))?/.exec(bare);
  if (m) return `Claude ${m[1]![0]!.toUpperCase()}${m[1]!.slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ""}`;
  return bare;
}

// Redaction -------------------------------------------------------------------------------------

const PATTERNS: RegExp[] = [
  /sk-ant-[A-Za-z0-9_-]{8,}/g,
  /sk-or-[A-Za-z0-9_-]{8,}/g,
  /sk-[A-Za-z0-9_-]{16,}/g,
  /AIza[A-Za-z0-9_-]{20,}/g,
  /(bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  /((?:x-api-key|x-goog-api-key|api[_-]?key|authorization)["']?\s*[:=]\s*["']?)[^"'\s,&}]{6,}/gi,
  /([?&](?:key|api_key|apikey)=)[^&\s"']+/gi,
];

/** A saved key shorter than this (a local server's placeholder) is a word of ordinary text. */
const MIN_KEY = 12;

/**
 * Text with every saved key (and anything that looks like an API key) replaced by "[redacted]".
 * Every provider error passes through here before it is shown, logged or stored.
 */
export function redact(text: string, extra: (string | undefined)[] = [], { patterns = true }: { patterns?: boolean } = {}): string {
  let out = String(text);
  const saved = [...Object.values(readJson<KeyMap>(savedKeys(), KEYS_KEY) ?? {}), ...Object.values(readJson<KeyMap>(storage("session"), KEYS_KEY) ?? {})];
  const known = [...saved.filter((k) => typeof k === "string" && k.length >= MIN_KEY), ...extra.filter((k) => typeof k === "string" && k.length >= 4)];
  for (const k of known) out = out.split(k!).join("[redacted]");
  if (patterns) for (const re of PATTERNS) out = out.replace(re, (_m, prefix?: string) => `${typeof prefix === "string" ? prefix : ""}[redacted]`);
  return out;
}
