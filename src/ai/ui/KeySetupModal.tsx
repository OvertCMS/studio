/**
 * Connecting an AI provider: pick it, paste the key (masked; a saved key shows its last four
 * characters only), test the connection (which also loads the provider's models), choose a model
 * and save. Used by the key modal (from Home and the chat) and by Settings → AI & models, which
 * adds "Session only", the Schema tier and "Wipe all keys".
 */
import { useEffect, useId, useState, useSyncExternalStore } from "react";
import { Button, FieldShell, HelpTip, Modal, Segmented, Switch, cx } from "../../ui/controls";
import { Icon } from "../../ui/Icon";
import { Combobox } from "../../ui/Select";
import { isDesktop } from "../../desktop/desktop";
import { isCloudMode } from "../../lib/cloud";
import { store } from "../../lib/store";
import { useUnsaved } from "../../lib/unsaved";
import { configuredProviders, listedProviders, getKey, hasKey, keyHintOf, keysVersion, providerInfo, readSettings, removeKey, saveKey, setProviderSettings, setSessionOnly, startDemo, stopDemo, subscribeKeys, wipeKeys, writeSettings } from "../keys";
import { testConnection } from "../providers";
import { agentsAvailable } from "../agents";
import { AgentList } from "./Agents";
import type { ProviderConfig, ProviderId } from "../types";
import "../../styles/chat.css";

/** Re-renders when keys or AI settings change. */
export function useAiSettings() {
  useSyncExternalStore(subscribeKeys, keysVersion);
  return readSettings();
}

const sessionOnlyHelp = () => isDesktop() ? "Keeps keys until Studio closes, instead of in this computer's keychain." : "Keeps keys until this tab closes, instead of in this browser.";

type Test = { state: "idle" } | { state: "testing" } | { state: "ok"; models: number } | { state: "error"; message: string };

/** One provider's key, address, model, Test connection and Save. */
export function ProviderForm({ provider, onSaved, compact = false }: { provider: ProviderId; onSaved?: (cfg: ProviderConfig) => void; compact?: boolean }) {
  const settings = useAiSettings();
  const info = providerInfo(provider);
  const saved = settings.providers[provider] ?? {};
  const savedKey = getKey(provider);
  const hasSavedKey = hasKey(provider);
  const savedHint = keyHintOf(provider);
  const cloud = isCloudMode() && !agentsAvailable();
  const id = useId();
  const [key, setKey] = useState("");
  const [baseUrl, setBaseUrl] = useState(saved.baseUrl ?? (provider === "custom" ? "http://localhost:11434/v1" : ""));
  const [model, setModel] = useState(saved.model ?? info.defaultModel);
  const [models, setModels] = useState<string[]>(saved.models ?? []);
  const [test, setTest] = useState<Test>({ state: "idle" });
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setKey("");
    setBaseUrl(saved.baseUrl ?? (provider === "custom" ? "http://localhost:11434/v1" : ""));
    setModel(saved.model ?? info.defaultModel);
    setModels(saved.models ?? []);
    setTest({ state: "idle" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [provider]);

  useUnsaved(Boolean(key.trim()) || baseUrl !== (saved.baseUrl ?? (provider === "custom" ? "http://localhost:11434/v1" : "")) || model !== (saved.model ?? info.defaultModel));

  const keptIn = settings.session ? "this window" : isDesktop() ? "this computer's keychain" : "this browser";

  const cfg = (): ProviderConfig => ({ provider, key: key.trim() || savedKey, model: model.trim(), baseUrl: provider === "custom" ? baseUrl.trim() : undefined });

  const runTest = async (): Promise<boolean> => {
    setTest({ state: "testing" });
    try {
      const list = await testConnection(cfg());
      const all = [...new Set([...info.suggestions, ...list])];
      setModels(all);
      if (!model.trim() && all[0]) setModel(info.defaultModel || all[0]);
      setTest({ state: "ok", models: list.length });
      return true;
    } catch (err) {
      setTest({ state: "error", message: err instanceof Error ? err.message : "The test failed." });
      return false;
    }
  };

  const save = async () => {
    setBusy(true);
    try {
      if (test.state !== "ok" && !(await runTest())) return;
      if (!model.trim()) {
        setTest({ state: "error", message: "Choose a model." });
        return;
      }
      const refused = key.trim() ? await saveKey(provider, key.trim()) : null;
      if (refused) {
        setTest({ state: "error", message: `The key was not saved. ${refused}` });
        return;
      }
      setProviderSettings(provider, { model: model.trim(), baseUrl: provider === "custom" ? baseUrl.trim() : undefined, models: models.slice(0, 400), keyless: provider === "custom" ? !(key.trim() || hasSavedKey) : undefined });
      writeSettings({ active: provider });
      setKey("");
      onSaved?.(cfg());
    } finally {
      setBusy(false);
    }
  };

  if (provider === "demo") return <DemoForm onSaved={() => onSaved?.({ provider, model: info.defaultModel })} />;
  const options = [...new Set([...info.suggestions, ...models])];
  const canTest = provider === "custom" ? /^https?:\/\//i.test(baseUrl.trim()) : Boolean(key.trim() || hasSavedKey);
  return (
    <div className={cx("ai-form", compact && "compact")} data-provider-form={provider}>
      {provider === "custom" && (
        <FieldShell label="Base URL" htmlFor={`${id}-base`} help={cloud ? "Public OpenAI-compatible address ending in /v1. Requests are proxied securely from OvertCMS Cloud." : "The server's OpenAI-compatible address, ending in /v1. It must allow requests from this page (CORS)."}>
          <input
            id={`${id}-base`}
            className="input mono"
            value={baseUrl}
            onChange={(e) => {
              setBaseUrl(e.target.value);
              setTest({ state: "idle" });
            }}
            placeholder={cloud ? "https://api.example.com/v1" : "http://localhost:11434/v1"}
            spellCheck={false}
            autoComplete="off"
            data-ai-base=""
          />
        </FieldShell>
      )}
      <FieldShell
        label="API key"
        htmlFor={`${id}-key`}
        help={cloud ? "Encrypted at rest in your OvertCMS Cloud account and used only to proxy your model requests." : `${info.keyRequired ? "" : "Optional. "}Stored in ${keptIn} only${info.keyRequired ? " and sent only to the provider" : ""}.`}
        aside={
          info.keyUrl ? (
            <a className="link-btn" href={info.keyUrl} target="_blank" rel="noopener noreferrer" data-ai-key-link={provider}>
              Get a key
            </a>
          ) : undefined
        }
      >
        <input
          id={`${id}-key`}
          className="input mono"
          type="password"
          value={key}
          onChange={(e) => {
            setKey(e.target.value);
            setTest({ state: "idle" });
          }}
          placeholder={savedHint || info.keyHint}
          autoComplete="off"
          spellCheck={false}
          data-ai-key=""
        />
      </FieldShell>
      <FieldShell label="Model" htmlFor={`${id}-model`} help={info.listsModels ? "Test the connection to load this provider's models, or type any model id." : "Pick a suggested model or type any model id."}>
        <Combobox id={`${id}-model`} className="mono" value={model} onChange={setModel} suggestions={options} placeholder={info.listsModels ? "Test to load models" : info.defaultModel} data-ai-model="" />
      </FieldShell>
      <div className="ai-form-foot">
        <span className={cx("ai-test", test.state)} role="status" data-ai-test={test.state}>
          {test.state === "testing" && <span className="spinner" />}
          {test.state === "ok" && (
            <>
              <Icon name="check" size={14} />
              <span>
                Connected · <span className="num">{test.models}</span> {test.models === 1 ? "model" : "models"}
              </span>
            </>
          )}
          {test.state === "error" && (
            <>
              <Icon name="warning" size={14} />
              <span>{test.message}</span>
            </>
          )}
        </span>
        <Button kind="outline" size="md" disabled={!canTest || test.state === "testing"} onClick={() => void runTest()} data-ai-test-button="">
          Test connection
        </Button>
        <Button kind="primary" size="md" disabled={busy || !canTest} onClick={() => void save()} data-ai-save="">
          Save
        </Button>
      </div>
    </div>
  );
}

/** The demo has no key or model to set: it is turned on or off. */
function DemoForm({ onSaved }: { onSaved?: () => void }) {
  const settings = useAiSettings();
  const on = settings.providers.demo?.enabled === true;
  const inUse = on && settings.active === "demo";
  return (
    <div className="ai-form ai-demo" data-provider-form="demo">
      <p className="ai-demo-note">
        Scripted replies, no key needed.
        <HelpTip label="About the demo">
          Try the chat, its tabs and approval cards before connecting a provider. The demo answers a few requests (rewrite the Home hero, add a block, draft a post, show a model, audit llms.txt, publish) by running Studio's real tools, so its changes are real drafts you can undo.
        </HelpTip>
      </p>
      <div className="ai-form-foot">
        <span className="ai-test" />
        {on && (
          <Button kind="outline" size="md" onClick={stopDemo} data-ai-demo-off="">
            Turn off
          </Button>
        )}
        <Button
          kind="primary"
          size="md"
          disabled={inUse}
          onClick={() => {
            startDemo();
            onSaved?.();
          }}
          data-ai-demo=""
        >
          {inUse ? "In use" : "Use the demo"}
        </Button>
      </div>
    </div>
  );
}

/** The key modal: choose a provider, connect it, then the prompt that asked for it runs. */
export function KeySetupModal({ onClose, onSaved, initial }: { onClose: () => void; onSaved?: () => void; initial?: ProviderId }) {
  const settings = useAiSettings();
  // The keyless demo only in a Studio set up for trying out (STUDIO_DEMO=on).
  const demo = Boolean(store.config.demo);
  const providers = listedProviders(demo);
  const listed = (id: ProviderId | null | undefined): id is ProviderId => Boolean(id) && id !== "agent" && providers.some((p) => p.id === id);
  const defaultProvider: ProviderId = listed(initial) ? initial : listed(settings.active) ? settings.active : "anthropic";
  const [provider, setProvider] = useState<ProviderId>(defaultProvider);
  const cloud = isCloudMode() && !agentsAvailable();
  return (
    <Modal title="Connect AI" onClose={onClose} width={agentsAvailable() ? 520 : 480}>
      <div className="ai-modal" data-key-modal="">
        {agentsAvailable() && (
          <>
            <section className="ai-accounts" data-ai-accounts="">
              <div className="ai-accounts-head">Use an account you already have</div>
              <p className="muted small">Claude, ChatGPT, Gemini and others, signed in on this computer. Your plan pays; no key needed.</p>
              <AgentList
                compact
                onUsed={() => {
                  onSaved?.();
                  onClose();
                }}
              />
            </section>
            <div className="auth-divider" aria-hidden="true">
              <span>or use an API key</span>
            </div>
          </>
        )}
        <div className="ai-modal-intro">
          <p>{cloud ? "Encrypted in your OvertCMS Cloud vault." : agentsAvailable() ? "Your key stays on this computer." : "Your key stays in this browser."}</p>
          {demo && (
            <Button
              kind="quiet"
              size="sm"
              icon="sparkle"
              onClick={() => {
                startDemo();
                onSaved?.();
                onClose();
              }}
              data-ai-try-demo=""
            >
              No key? Try the demo
            </Button>
          )}
        </div>
        <FieldShell label="Provider" htmlFor="ai-provider">
          <Segmented<ProviderId> id="ai-provider" value={provider} onChange={setProvider} options={providers.map((p) => ({ value: p.id, label: p.label }))} label="Provider" />
        </FieldShell>
        <ProviderForm
          provider={provider}
          onSaved={() => {
            onSaved?.();
            onClose();
          }}
        />
        {!cloud && (
          <label className="ai-session">
            <Switch checked={settings.session} onChange={setSessionOnly} label="Session only" />
            <span>Session only</span>
            <HelpTip label="About Session only">{sessionOnlyHelp()}</HelpTip>
          </label>
        )}
      </div>
    </Modal>
  );
}

/** Settings → AI & models. */
export function AiSettings() {
  const settings = useAiSettings();
  const [open, setOpen] = useState<ProviderId | null>(null);
  const [wiped, setWiped] = useState(false);
  const ready = configuredProviders();
  const cloud = isCloudMode() && !agentsAvailable();
  const providers = listedProviders(Boolean(store.config.demo));
  const savedKeyCount = providers.filter((p) => p.id !== "demo" && hasKey(p.id)).length;
  return (
    <div className="ai-settings" data-ai-settings="">
      {agentsAvailable() && (
        <section className="set-section" data-set-section="ai-accounts">
          <header className="set-head with-desc">
            <div className="set-head-text">
              <div className="set-head-title">
                <h3>Your AI accounts</h3>
              </div>
              <p className="set-head-desc">The coding agents signed in on this computer. Studio uses your own plan through them: no key, nothing to pay twice.</p>
            </div>
          </header>
          <AgentList />
        </section>
      )}
      <section className="set-section" data-set-section="providers">
        <header className={cx("set-head", agentsAvailable() && "with-desc")}>
          {agentsAvailable() ? (
            <div className="set-head-text">
              <div className="set-head-title">
                <h3>API keys</h3>
              </div>
              <p className="set-head-desc">Or connect a provider with a key.</p>
            </div>
          ) : (
            <h3>Providers</h3>
          )}
        </header>
        <ul className="ai-providers">
          {providers.map((p) => {
            const hasSaved = p.id !== "demo" && hasKey(p.id);
            const hint = keyHintOf(p.id);
            const on = ready.includes(p.id);
            const s = settings.providers[p.id];
            const expanded = open === p.id;
            return (
              <li key={p.id} className={cx("ai-provider", expanded && "open")} data-provider={p.id}>
                <div className="ai-provider-row">
                  <span className={cx("ai-dot", on && "on")} aria-hidden="true" />
                  <strong>{p.label}</strong>
                  <span className="mono muted ai-provider-key">{hasSaved ? hint || "••••" : on ? "No key" : ""}</span>
                  <span className="mono muted ai-provider-model" data-tip={on ? s?.model : undefined} data-tip-overflow="">
                    {on ? s?.model : ""}
                  </span>
                  <span className="ai-provider-status">{on && settings.active === p.id && <span className="badge badge-live">In use</span>}</span>
                  <span className="ai-provider-actions">
                    {on && settings.active !== p.id && (
                      <Button size="sm" kind="ghost" onClick={() => writeSettings({ active: p.id })} data-use-provider={p.id}>
                        Use
                      </Button>
                    )}
                    {hasSaved && <Button size="sm" kind="quiet" icon="trash" title={`Remove the ${p.label} key`} onClick={() => void removeKey(p.id).then((why) => why && store.toast(`The key was not removed. ${why}`, "error"))} data-remove-key={p.id} />}
                    <Button size="sm" kind="outline" onClick={() => setOpen(expanded ? null : p.id)} data-edit-provider={p.id}>
                      {expanded ? "Close" : on ? "Edit" : "Connect"}
                    </Button>
                  </span>
                </div>
                {expanded && <ProviderForm provider={p.id} compact onSaved={() => setOpen(null)} />}
              </li>
            );
          })}
        </ul>
      </section>
      <section className="set-section" data-set-section="ai-keys">
        <header className="set-head">
          <h3>Keys</h3>
        </header>
        {!cloud && (
          <div className="ai-setting-row">
            <span className="ai-setting-label">
              Session only
              <HelpTip label="About Session only">{sessionOnlyHelp()} Turning it on or off moves the saved keys.</HelpTip>
            </span>
            <Switch checked={settings.session} onChange={setSessionOnly} label="Session only" />
          </div>
        )}
        <div className="ai-setting-row">
          <span className="ai-setting-label">
            Saved keys <span className="muted num">{savedKeyCount}</span>
            <HelpTip label="About wiping keys">{cloud ? "Wiping deletes every encrypted API key stored in your OvertCMS Cloud account. Models and addresses stay." : `Wiping removes every saved key from this ${isDesktop() ? "computer" : "browser"}. Models and addresses stay.`}</HelpTip>
          </span>
          <Button
            kind="danger"
            size="md"
            disabled={savedKeyCount === 0}
            onClick={() => {
              setWiped(true);
              void wipeKeys().then((why) => why && store.toast(`The keys were not wiped from OvertCMS Cloud. ${why}`, "error"));
            }}
            data-wipe-keys=""
          >
            {wiped && savedKeyCount === 0 ? "Wiped" : "Wipe all keys"}
          </Button>
        </div>
      </section>
      <section className="set-section" data-set-section="ai-tools">
        <header className="set-head">
          <h3>Tools</h3>
        </header>
        <div className="ai-setting-row">
          <span className="ai-setting-label">
            Web search
            <HelpTip label="About web search">Allows providers with native web search (Anthropic, OpenRouter) to search the web while building. All providers can also use web_fetch on public URLs.</HelpTip>
          </span>
          <Switch checked={settings.webSearch} onChange={(v) => writeSettings({ webSearch: v })} label="Web search" />
        </div>
        <div className="ai-setting-row">
          <span className="ai-setting-label">
            Schema changes
            <HelpTip label="About schema changes">New or changed models and components. Publishing, unpublishing, permanent deletes, batches, site imports and the agent switch still ask first.</HelpTip>
          </span>
          <Segmented<"confirm" | "auto">
            value={settings.schemaTier}
            onChange={(v) => writeSettings({ schemaTier: v })}
            label="Schema changes"
            options={[
              { value: "confirm", label: "Ask first" },
              { value: "auto", label: "Run at once" },
            ]}
          />
        </div>
      </section>
    </div>
  );
}
