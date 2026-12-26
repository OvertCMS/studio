/**
 * Connecting an AI provider: pick it, paste the key (masked; a saved key shows its last four
 * characters only), test the connection (which also loads the provider's models), choose a model
 * and save. Used by the key modal (from Home and the chat) and by Settings → AI & models, which
 * opens the same form in a dialog and adds "Session only", what the assistant may do, and deleting
 * every key.
 */
import { useId, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { Badge, Button, ExternalLink, FieldShell, HelpTip, MenuButton, Modal, Segmented, Switch, cx } from "../../ui/controls";
import { Icon } from "../../ui/Icon";
import { Combobox } from "../../ui/Select";
import { isDesktop } from "../../desktop/desktop";
import { isCloudMode } from "../../lib/cloud";
import { store } from "../../lib/store";
import { useUnsaved } from "../../lib/unsaved";
import { configuredProviders, listedProviders, getKey, hasKey, keyHintOf, keysVersion, providerInfo, readSettings, removeKey, saveKey, setProviderSettings, setSessionOnly, startDemo, stopDemo, subscribeKeys, wipeKeys, writeSettings } from "../keys";
import { testConnection } from "../providers";
import { agentsAvailable } from "../agents";
import { Confirm, Row, Section } from "../../pages/settings/kit";
import { AgentList } from "./Agents";
import type { ProviderConfig, ProviderId } from "../types";
import "../../styles/chat.css";

/** Re-renders when keys or AI settings change. */
export function useAiSettings() {
  useSyncExternalStore(subscribeKeys, keysVersion);
  return readSettings();
}

const sessionOnlyHelp = () => `Forget keys when ${isDesktop() ? "Studio" : "this tab"} closes.`;

type Test = { state: "idle" } | { state: "testing" } | { state: "ok"; models: number } | { state: "error"; message: string };

/** One provider's key, address, model, Test connection and Save. */
export function ProviderForm({ provider, onSaved }: { provider: ProviderId; onSaved?: (cfg: ProviderConfig) => void }) {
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
  // Before paint, so another provider never shows the last one's values.
  useLayoutEffect(() => {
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
    <div className="ai-form" data-provider-form={provider}>
      {provider === "custom" && (
        <FieldShell label="Server address" htmlFor={`${id}-base`} help={`An OpenAI-compatible address ending in /v1${cloud ? ". It must be public" : ""}.`}>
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
        help={cloud ? "Stored encrypted in your OvertCMS Cloud account." : `${info.keyRequired ? "" : "Optional. "}Stored only in ${keptIn}.`}
        aside={
          info.keyUrl ? (
            <ExternalLink href={info.keyUrl} data-ai-key-link={provider}>
              Get a key
            </ExternalLink>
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
      <FieldShell label="Model" htmlFor={`${id}-model`} help={info.listsModels ? "Test the connection to list every model, or type a model’s name." : "Pick a model or type its name."}>
        <Combobox id={`${id}-model`} className="mono" value={model} onChange={setModel} suggestions={options} placeholder={info.listsModels ? "Test to load models" : info.defaultModel} data-ai-model="" />
      </FieldShell>
      <div className="ai-form-foot">
        <span className={cx("ai-test", test.state)} role="status" data-ai-test={test.state}>
          {test.state === "testing" && <span className="spinner" />}
          {test.state === "ok" && (
            <>
              <Icon name="check" size={14} />
              <span>
                Connected, <span className="num">{test.models}</span> {test.models === 1 ? "model" : "models"}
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
        Try the chat with scripted replies. Its changes are real drafts you can undo.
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
              <p className="muted small">AI apps signed in on this computer use your own plan. No key needed.</p>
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
        {demo && (
          <div className="ai-modal-intro">
            <p>No key yet?</p>
            <Button
              kind="outline"
              icon="sparkle"
              onClick={() => {
                startDemo();
                onSaved?.();
                onClose();
              }}
              data-ai-try-demo=""
            >
              Try the demo
            </Button>
          </div>
        )}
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
  const [editing, setEditing] = useState<ProviderId | null>(null);
  const [removing, setRemoving] = useState<ProviderId | "all" | null>(null);
  const ready = configuredProviders();
  const cloud = isCloudMode() && !agentsAvailable();
  const providers = listedProviders(Boolean(store.config.demo));
  const savedKeyCount = providers.filter((p) => p.id !== "demo" && hasKey(p.id)).length;
  const nameOf = (id: ProviderId) => providers.find((p) => p.id === id)?.label ?? id;
  const remove = async () => {
    const why = removing === "all" ? await wipeKeys() : removing ? await removeKey(removing) : null;
    if (why) store.toast(removing === "all" ? `Your keys were not deleted. ${why}` : `The key was not removed. ${why}`, "error");
    setRemoving(null);
  };
  return (
    <div className="ai-settings" data-ai-settings="">
      {agentsAvailable() && (
        <Section id="ai-accounts" title="Your AI accounts" desc="AI apps signed in on this computer. They use your own plan, so no key is needed.">
          <AgentList />
        </Section>
      )}
      <Section id="providers" title="Providers" desc="Connect an AI provider with your own key.">
        <ul className="ai-providers">
          {providers.map((p) => {
            const hasSaved = p.id !== "demo" && hasKey(p.id);
            const hint = keyHintOf(p.id);
            const on = ready.includes(p.id);
            const s = settings.providers[p.id];
            return (
              <li key={p.id} className="ai-provider" data-provider={p.id}>
                <div className="ai-provider-row">
                  <span className={cx("ai-dot", on && "on")} aria-hidden="true" />
                  <strong>{p.label}</strong>
                  <span className="mono muted ai-provider-key">{hasSaved ? hint || "••••" : on ? "No key" : ""}</span>
                  <span className="mono muted ai-provider-model" data-tip={on ? s?.model : undefined} data-tip-overflow="">
                    {on ? s?.model : ""}
                  </span>
                  <span className="ai-provider-status">{on && settings.active === p.id && <Badge tone="live">In use</Badge>}</span>
                  <span className="ai-provider-actions">
                    {on && settings.active !== p.id && (
                      <Button kind="outline" onClick={() => writeSettings({ active: p.id })} data-use-provider={p.id}>
                        Use
                      </Button>
                    )}
                    <Button kind="outline" onClick={() => setEditing(p.id)} aria-haspopup="dialog" data-edit-provider={p.id}>
                      {on ? "Edit" : "Connect"}
                    </Button>
                    {hasSaved && <MenuButton size="md" title={`More for ${p.label}`} items={[{ label: "Remove key", icon: "trash", danger: true, onSelect: () => setRemoving(p.id), data: { "data-remove-key": p.id } }]} />}
                  </span>
                </div>
              </li>
            );
          })}
        </ul>
      </Section>
      <Section id="ai-keys" title="Keys" desc={cloud ? "Stored encrypted in your OvertCMS Cloud account." : `Stored only ${isDesktop() ? "on this computer" : "in this browser"}.`}>
        {!cloud && (
          <Row label="Session only" desc={sessionOnlyHelp()}>
            <Switch checked={settings.session} onChange={setSessionOnly} label="Session only" />
          </Row>
        )}
        <Row label="Delete all keys" desc={savedKeyCount === 0 ? "No keys saved." : savedKeyCount === 1 ? "1 key saved." : `${savedKeyCount} keys saved.`}>
          <Button kind="danger" disabled={savedKeyCount === 0} onClick={() => setRemoving("all")} data-wipe-keys="">
            Delete all keys
          </Button>
        </Row>
      </Section>
      <Section id="ai-tools" title="Tools" desc="What the assistant may do while it works.">
        <Row label="Web search" desc="Search the web with Anthropic and OpenRouter models.">
          <Switch checked={settings.webSearch} onChange={(v) => writeSettings({ webSearch: v })} label="Web search" />
        </Row>
        <Row label="Content structure" desc="Adding or changing content types and components. Publishing and deleting always ask first.">
          <Segmented<"confirm" | "auto">
            value={settings.schemaTier}
            onChange={(v) => writeSettings({ schemaTier: v })}
            label="Content structure"
            options={[
              { value: "confirm", label: "Ask first" },
              { value: "auto", label: "Allow" },
            ]}
          />
        </Row>
      </Section>
      {editing && (
        <Modal title={ready.includes(editing) ? nameOf(editing) : `Connect ${nameOf(editing)}`} onClose={() => setEditing(null)} width={480}>
          <ProviderForm provider={editing} onSaved={() => setEditing(null)} />
        </Modal>
      )}
      {removing && (
        <Confirm title={removing === "all" ? "Delete all saved keys?" : `Remove the ${nameOf(removing)} key?`} action={removing === "all" ? "Delete all keys" : "Remove key"} onClose={() => setRemoving(null)} onConfirm={remove}>
          {removing === "all" ? "The assistant stops working with every provider here until you add a key again." : `The assistant cannot use ${nameOf(removing)} until you add a key again.`}
        </Confirm>
      )}
    </div>
  );
}
