/** AI keys: where they are kept, the Session only switch, wiping, masking and redaction. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activeConfig, configuredProviders, getKey, KEYS_KEY, listedProviders, mask, modelLabel, offerDemo, providerConfig, readSettings, redact, removeKey, saveKey, setProviderSettings, retireDemo, setSessionOnly, SETTINGS_KEY, stopDemo, wipeKeys, writeSettings } from "../src/ai/keys";

class MemoryStorage implements Storage {
  private m = new Map<string, string>();
  get length() {
    return this.m.size;
  }
  clear() {
    this.m.clear();
  }
  getItem(k: string) {
    return this.m.has(k) ? this.m.get(k)! : null;
  }
  key(i: number) {
    return [...this.m.keys()][i] ?? null;
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
  setItem(k: string, v: string) {
    this.m.set(k, String(v));
  }
}

let local: MemoryStorage;
let session: MemoryStorage;
beforeEach(() => {
  local = new MemoryStorage();
  session = new MemoryStorage();
  vi.stubGlobal("localStorage", local);
  vi.stubGlobal("sessionStorage", session);
});
afterEach(() => vi.unstubAllGlobals());

// Fake keys, assembled so the repository's secret scan has nothing to flag.
const fake = (...parts: string[]) => parts.join("-");
const ANT = fake("sk", "ant", "api03", "abcdefghijklmnopqrstuvwxyz0123");
const OR = fake("sk", "or", "v1", "0123456789abcdef0123");
const OAI = fake("sk", "proj", "ABCDEFGHIJKLMNOPQRSTUVWX9876");

describe("AI keys", () => {
  it("are kept in localStorage under one key, apart from the settings", () => {
    saveKey("anthropic", ` ${ANT} `);
    expect(getKey("anthropic")).toBe(ANT);
    expect(JSON.parse(local.getItem(KEYS_KEY)!)).toEqual({ anthropic: ANT });
    writeSettings({ active: "anthropic" });
    expect(local.getItem(SETTINGS_KEY)).not.toContain(ANT);
    removeKey("anthropic");
    expect(local.getItem(KEYS_KEY)).toBeNull();
  });

  it("Session only moves the keys to sessionStorage and back", () => {
    saveKey("anthropic", ANT);
    saveKey("openai", OAI);
    setSessionOnly(true);
    expect(readSettings().session).toBe(true);
    expect(local.getItem(KEYS_KEY)).toBeNull();
    expect(JSON.parse(session.getItem(KEYS_KEY)!)).toEqual({ anthropic: ANT, openai: OAI });
    expect(getKey("openai")).toBe(OAI);
    // New keys go to the session too.
    saveKey("gemini", "AIzaSyTESTTESTTESTTESTTESTTEST");
    expect(local.getItem(KEYS_KEY)).toBeNull();
    setSessionOnly(false);
    expect(session.getItem(KEYS_KEY)).toBeNull();
    expect(Object.keys(JSON.parse(local.getItem(KEYS_KEY)!))).toEqual(["anthropic", "openai", "gemini"]);
  });

  it("Wipe removes every key from both storages and keeps the settings", () => {
    saveKey("anthropic", ANT);
    setProviderSettings("anthropic", { model: "claude-sonnet-5-5" });
    session.setItem(KEYS_KEY, JSON.stringify({ openai: OAI }));
    wipeKeys();
    expect(local.getItem(KEYS_KEY)).toBeNull();
    expect(session.getItem(KEYS_KEY)).toBeNull();
    expect(readSettings().providers.anthropic?.model).toBe("claude-sonnet-5-5");
    expect(activeConfig()).toBeNull();
  });

  it("show at most the last four characters", () => {
    expect(mask(ANT)).toBe("••••0123");
    expect(mask("short-key")).toBe("••••");
    expect(mask("")).toBe("");
    expect(mask(ANT)).not.toContain(ANT.slice(0, -4));
  });

  it("the active provider: a saved key, or a custom server saved without one", () => {
    expect(activeConfig()).toBeNull();
    setProviderSettings("custom", { baseUrl: "http://localhost:11434/v1", model: "llama", keyless: true });
    expect(configuredProviders()).toEqual(["custom"]);
    expect(activeConfig()).toEqual({ provider: "custom", key: undefined, model: "llama", baseUrl: "http://localhost:11434/v1" });
    saveKey("anthropic", ANT);
    writeSettings({ active: "anthropic" });
    expect(activeConfig()).toMatchObject({ provider: "anthropic", key: ANT, model: "claude-sonnet-5-6" });
    // A custom server saved with a key is not ready once the key is wiped.
    setProviderSettings("custom", { keyless: false });
    saveKey("custom", "sk-local-0000000000000000");
    expect(configuredProviders()).toContain("custom");
    wipeKeys();
    expect(configuredProviders()).toEqual([]);
  });

  it("providerConfig: any connected provider or local account, as activeConfig gives the active one", () => {
    // A key with no model chosen (and no default) lists its models, but is not ready to chat.
    saveKey("openai", OAI);
    writeSettings({ active: "openai" });
    expect(providerConfig("openai")).toMatchObject({ provider: "openai", key: OAI, model: "" });
    expect(activeConfig()).toBeNull();
    setProviderSettings("openai", { model: "gpt-5", thinkingLevel: "high" });
    expect(activeConfig()).toEqual(providerConfig("openai"));
    expect(activeConfig()).toMatchObject({ model: "gpt-5", thinkingLevel: "high" });
    // Local accounts: each keeps its own model; another account never takes the one in use's.
    setProviderSettings("agent", { enabled: true, agentId: "opencode", model: "opencode/big-pickle", agentModels: { opencode: "opencode/big-pickle", claude: "claude-opus-5-5" } });
    expect(providerConfig("agent")).toEqual({ provider: "agent", agentId: "opencode", model: "opencode/big-pickle" });
    expect(providerConfig("agent", "claude")).toMatchObject({ agentId: "claude", model: "claude-opus-5-5" });
    expect(providerConfig("agent", "codex")).toMatchObject({ agentId: "codex", model: "codex" });
  });

  it("model labels", () => {
    expect(modelLabel("claude-sonnet-5-5")).toBe("Claude Sonnet 5.5");
    expect(modelLabel("claude-fable-5-2")).toBe("Claude Fable 5.2");
    expect(modelLabel("models/gemini-x")).toBe("gemini-x");
  });

  it("persists schemaTier='confirm' across reloads", () => {
    expect(readSettings().schemaTier).toBe("auto");
    writeSettings({ schemaTier: "confirm" });
    expect(readSettings().schemaTier).toBe("confirm");
    writeSettings({ schemaTier: "auto" });
    expect(readSettings().schemaTier).toBe("auto");
  });
});

describe("STUDIO_DEMO: offerDemo", () => {
  it("turns the demo on and in use when nothing is set up", () => {
    offerDemo();
    expect(configuredProviders()).toEqual(["demo"]);
    expect(activeConfig()).toMatchObject({ provider: "demo", model: "studio-demo" });
  });

  it("keeps a connected provider in use, with the demo on beside it", () => {
    saveKey("anthropic", ANT);
    writeSettings({ active: "anthropic" });
    offerDemo();
    expect(configuredProviders()).toContain("demo");
    expect(activeConfig()?.provider).toBe("anthropic");
  });

  it("never overrides the person's choice: once turned off, it stays off", () => {
    offerDemo();
    stopDemo();
    offerDemo();
    expect(configuredProviders()).not.toContain("demo");
    expect(activeConfig()).toBeNull();
  });
});

describe("the demo outside STUDIO_DEMO=on", () => {
  it("is listed only when Studio runs with the demo", () => {
    expect(listedProviders(false).map((p) => p.id)).not.toContain("demo");
    expect(listedProviders(true).map((p) => p.id)).toContain("demo");
    expect(listedProviders(false)).toHaveLength(listedProviders(true).length - 1);
  });

  it("is turned off when an earlier run left it on and in use", () => {
    offerDemo();
    retireDemo();
    expect(configuredProviders()).not.toContain("demo");
    expect(activeConfig()).toBeNull();
  });

  it("leaves a connected provider in use", () => {
    saveKey("anthropic", ANT);
    writeSettings({ active: "anthropic" });
    offerDemo();
    retireDemo();
    expect(configuredProviders()).toEqual(["anthropic"]);
    expect(activeConfig()?.provider).toBe("anthropic");
  });

  it("changes nothing when the demo was never on", () => {
    retireDemo();
    expect(readSettings().providers.demo).toBeUndefined();
  });
});

describe("redact", () => {
  it("replaces every saved key, in either storage", () => {
    saveKey("anthropic", ANT);
    session.setItem(KEYS_KEY, JSON.stringify({ custom: "local-secret-123" }));
    const out = redact(`401: key ${ANT} and local-secret-123 refused`);
    expect(out).not.toContain(ANT);
    expect(out).not.toContain("local-secret-123");
    expect(out).toContain("[redacted]");
  });

  it("replaces what looks like a key even when it is not saved", () => {
    const text = [
      `x-api-key: ${ANT}`,
      `Authorization: Bearer ${OAI}`,
      "https://example.com/v1?key=AIzaSyAAAAAAAAAAAAAAAAAAAAAAAAAAAA&x=1",
      OR,
      '{"api_key":"abcdef123456"}',
    ].join("\n");
    const out = redact(text);
    for (const secret of [ANT, OAI, "AIzaSyAAAAAAAAAAAAAAAAAAAAAAAAAAAA", OR, "abcdef123456"]) expect(out).not.toContain(secret);
    expect(out).toContain("x=1");
  });

  it("an extra key passed by the caller, and plain text left alone", () => {
    expect(redact("the key was zzzz-9999", ["zzzz-9999"])).toBe("the key was [redacted]");
    expect(redact("Rate limit reached. Wait a moment.")).toBe("Rate limit reached. Wait a moment.");
  });
});
