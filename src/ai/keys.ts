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
import type { ProviderConfig, ProviderId } from "./types";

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
  { id: "anthropic", label: "Anthropic", keyRequired: true, keyHint: "sk-ant-…", defaultModel: "claude-sonnet-5-5", suggestions: ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5", "claude-fable-5-2"], listsModels: false },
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
  listsModels: false,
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

export const providerInfo = (id: ProviderId) => (id === "agent" ? AGENT_PROVIDER_INFO : PROVIDERS.find((p) => p.id === id)!);
export const isProviderId = (v: unknown): v is ProviderId => v === "agent" || (typeof v === "string" && PROVIDERS.some((p) => p.id === v));

export interface ProviderSettings {
  model?: string;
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
  /** Enable native provider web search where supported (Anthropic, OpenRouter). */
  webSearch: boolean;
}

const DEFAULTS: AiSettings = { session: false, active: null, providers: {}, schemaTier: "auto", webSearch: true };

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
    schemaTier: raw.schemaTier === "auto" ? "auto" : DEFAULTS.schemaTier,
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

export function saveKey(id: ProviderId, key: string) {
  const trimmed = key.trim();
  if (useCloudVault()) {
    if (id === "demo" || id === "agent") return;
    if (!trimmed) {
      delete cloudProviders[id];
      changed();
      void cloudDeleteProvider(id).catch(() => undefined);
      return;
    }
    cloudProviders = { ...cloudProviders, [id]: { configured: true, keyHint: mask(trimmed) } };
    changed();
    const cur = readSettings().providers[id];
    void cloudSaveProvider(id, {
      apiKey: trimmed,
      ...(cur?.model ? { model: cur.model } : {}),
      ...(cur?.baseUrl ? { baseUrl: cur.baseUrl } : {}),
    })
      .then((summary) => {
        cloudProviders = { ...cloudProviders, [id]: { configured: summary.configured, keyHint: summary.keyHint ?? mask(trimmed) } };
        changed();
      })
      .catch(() => undefined);
    return;
  }
  const keys = readKeys();
  if (trimmed) keys[id] = trimmed;
  else delete keys[id];
  write(keyStorage(), KEYS_KEY, Object.keys(keys).length ? keys : null);
  changed();
}

export function removeKey(id: ProviderId) {
  saveKey(id, "");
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

/** Removes every saved key, from both storages. Settings (models, base URLs) stay. */
export function wipeKeys() {
  write(savedKeys(), KEYS_KEY, null);
  write(storage("session"), KEYS_KEY, null);
  if (useCloudVault()) {
    cloudProviders = {};
    void cloudWipeProviders().catch(() => undefined);
  }
  changed();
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
  if (isDesktop() && s.providers.agent?.enabled === true && s.providers.agent?.model) {
    return ["agent", ...list];
  }
  return list;
}

/** Selects a local CLI AI account (Claude Code, Codex, Gemini CLI, etc.) on this computer. */
export function useLocalAgent(agentId: string) {
  setProviderSettings("agent", { enabled: true, model: agentId });
  writeSettings({ active: "agent" });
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

/** What the chat calls: the active provider, its key and model; null when nothing is set up. */
export function activeConfig(): ProviderConfig | null {
  const s = readSettings();
  const ready = configuredProviders();
  const id = s.active && ready.includes(s.active) ? s.active : ready[0];
  if (!id) return null;
  const p = s.providers[id] ?? {};
  const model = p.model?.trim() || providerInfo(id).defaultModel;
  if (!model) return null;
  return {
    provider: id,
    key: getKey(id),
    model,
    baseUrl: p.baseUrl,
    ...(s.webSearch && (id === "anthropic" || id === "openrouter") ? { webSearch: true } : {}),
  };
}

/** A short name for the model pill: "Claude Sonnet 5.5", or the model id. */
export function modelLabel(model: string): string {
  if (model === "studio-demo") return "Demo";
  if (AGENT_LABELS[model]) return AGENT_LABELS[model]!;
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d+))?$/.exec(model);
  if (m) return `Claude ${m[1]![0]!.toUpperCase()}${m[1]!.slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ""}`;
  return model.replace(/^models\//, "");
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

/**
 * Text with every saved key (and anything that looks like an API key) replaced by "[redacted]".
 * Every provider error passes through here before it is shown, logged or stored.
 */
export function redact(text: string, extra: (string | undefined)[] = [], { patterns = true }: { patterns?: boolean } = {}): string {
  let out = String(text);
  const known = [...Object.values(readJson<KeyMap>(savedKeys(), KEYS_KEY) ?? {}), ...Object.values(readJson<KeyMap>(storage("session"), KEYS_KEY) ?? {}), ...extra];
  for (const k of known) {
    if (typeof k === "string" && k.length >= 4) out = out.split(k).join("[redacted]");
  }
  if (patterns) for (const re of PATTERNS) out = out.replace(re, (_m, prefix?: string) => `${typeof prefix === "string" ? prefix : ""}[redacted]`);
  return out;
}
