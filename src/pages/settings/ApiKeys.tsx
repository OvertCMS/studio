/**
 * Site settings → API keys. Delivery keys read published content (a site's build); agent keys let
 * an assistant or a script draft, publish or change the schema, narrowed to the scopes ticked.
 * Advanced narrows further: which collections (read or write), which IP ranges, requests a minute,
 * writes and upload bytes a day (0: no limit). The key is shown once, when it is made, with the
 * prompt Core writes for it (GET /agent/v1/prompt) to paste into an assistant; afterwards only its
 * prefix. Core asks for a fresh second step to make or revoke one.
 */
import { useEffect, useState } from "react";
import { apiKeys as api } from "../../lib/api";
import { agentPrompt } from "../../lib/mcp";
import { store, useStore } from "../../lib/store";
import type { ApiKey, ApiKeyPreset, ApiKeyScope } from "../../lib/types";
import { CodeViewer } from "../../ui/CodeViewer";
import { Badge, Button, FieldShell, Modal, Segmented, TextInput, cx } from "../../ui/controls";
import { DatePicker } from "../../ui/DatePicker";
import { localZone, wallOf, ymd } from "../../ui/dates";
import { Icon } from "../../ui/Icon";
import { Select } from "../../ui/Select";
import { TagInput } from "../../ui/TagInput";
import { Confirm, Loading, OneTimeSecret, Section, Time, cancelled, errorText, useLoad } from "./kit";

/** Core's presets and the scopes each may carry (internal/auth/rbac.go). */
export const PRESET_SCOPES: Record<ApiKeyPreset, ApiKeyScope[]> = {
  public_read: ["delivery:read", "schema:read", "site:read", "entries:read", "media:read"],
  agent_drafter: ["delivery:read", "schema:read", "site:read", "entries:read", "entries:write", "media:read", "media:write"],
  agent_publisher: ["delivery:read", "schema:read", "site:read", "entries:read", "entries:write", "entries:publish", "entries:delete", "media:read", "media:write", "media:delete"],
  schema_admin: ["delivery:read", "schema:read", "schema:write", "site:read", "site:write", "entries:read", "entries:write", "entries:publish", "entries:delete", "media:read", "media:write", "media:delete"],
};

const AGENT_PRESETS: { value: ApiKeyPreset; label: string }[] = [
  { value: "agent_drafter", label: "Writes drafts" },
  { value: "agent_publisher", label: "Writes and publishes" },
  { value: "schema_admin", label: "Also changes the schema and site" },
];

export const presetLabel = (p: string) => (p === "public_read" ? "Delivery" : (AGENT_PRESETS.find((x) => x.value === p)?.label ?? p));

/** The body Core takes: no scopes when every scope of the preset is kept (the preset decides). */
export function apiKeyInput(name: string, preset: ApiKeyPreset, scopes: ApiKeyScope[], env: "live" | "test", expiresAt?: string) {
  const all = PRESET_SCOPES[preset];
  const kept = all.filter((sc) => scopes.includes(sc));
  return {
    name: name.trim(),
    preset,
    env,
    ...(kept.length > 0 && kept.length < all.length ? { scopes: kept } : {}),
    ...(expiresAt ? { expiresAt: new Date(`${expiresAt}T23:59:59`).toISOString() } : {}),
  };
}

/** Advanced limits on a key; every one optional, and 0 means no limit (Core's rule). */
interface Limits {
  types: Record<string, "read" | "write">;
  ips: string[];
  rpm: string;
  writes: string;
  mb: string;
}
const NO_LIMITS: Limits = { types: {}, ips: [], rpm: "", writes: "", mb: "" };
const count = (v: string) => Math.max(0, Math.floor(Number(v) || 0));

export function limitsInput(l: Limits) {
  return {
    ...(Object.keys(l.types).length ? { allowedPostTypes: l.types } : {}),
    ...(l.ips.length ? { allowedIps: l.ips } : {}),
    ...(count(l.rpm) ? { rateLimitRpm: count(l.rpm) } : {}),
    ...(count(l.writes) ? { dailyWriteCap: count(l.writes) } : {}),
    ...(count(l.mb) ? { dailyMediaBytesCap: count(l.mb) * 1024 * 1024 } : {}),
  };
}

function Advanced({ value, onChange, writes }: { value: Limits; onChange: (l: Limits) => void; writes: boolean }) {
  const s = useStore();
  const [open, setOpen] = useState(false);
  const n = Object.keys(limitsInput(value)).length;
  return (
    <div className="key-advanced" data-key-advanced={open ? "open" : "closed"}>
      <button type="button" className="key-advanced-toggle" aria-expanded={open} onClick={() => setOpen(!open)} data-key-advanced-toggle="">
        <Icon name={open ? "chevron-down" : "chevron-right"} size={14} />
        Advanced
        {n > 0 && <span className="muted small">· {n} set</span>}
      </button>
      {open && (
        <div className="key-advanced-body">
          <FieldShell label="Collections" help="Leave all unticked for every collection. A ticked one is readable, or writable too.">
            <div className="key-types">
              {s.schema.postTypes.map((p) => {
                const level = value.types[p.slug];
                return (
                  <div key={p.slug} className="key-type">
                    <span>{p.pluralName || p.slug}</span>
                    <Select<"" | "read" | "write">
                      look="inline"
                      value={level ?? ""}
                      label={`${p.pluralName || p.slug} access`}
                      options={[{ value: "", label: Object.keys(value.types).length ? "No access" : "Every collection" }, { value: "read", label: "Read" }, ...(writes ? [{ value: "write" as const, label: "Read and write" }] : [])]}
                      onChange={(v) => {
                        const types = { ...value.types };
                        if (v) types[p.slug] = v;
                        else delete types[p.slug];
                        onChange({ ...value, types });
                      }}
                      data-key-type={p.slug}
                    />
                  </div>
                );
              })}
            </div>
          </FieldShell>
          <FieldShell label="Allowed IP ranges" help="Addresses or CIDR ranges, for example 203.0.113.0/24. Empty: anywhere.">
            <TagInput value={value.ips} onChange={(ips) => onChange({ ...value, ips })} max={50} label="Add an address or range" />
          </FieldShell>
          <div className="fields">
            <FieldShell label="Requests a minute" htmlFor="key-rpm" className="w-third">
              <input id="key-rpm" className="input num" type="number" min={0} placeholder="No limit" value={value.rpm} onChange={(e) => onChange({ ...value, rpm: e.target.value })} data-key-rpm="" />
            </FieldShell>
            {writes && (
              <FieldShell label="Writes a day" htmlFor="key-writes" className="w-third">
                <input id="key-writes" className="input num" type="number" min={0} placeholder="No limit" value={value.writes} onChange={(e) => onChange({ ...value, writes: e.target.value })} data-key-writes="" />
              </FieldShell>
            )}
            {writes && (
              <FieldShell label="Uploads a day (MB)" htmlFor="key-mb" className="w-third">
                <input id="key-mb" className="input num" type="number" min={0} placeholder="No limit" value={value.mb} onChange={(e) => onChange({ ...value, mb: e.target.value })} data-key-mb="" />
              </FieldShell>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** The prompt Core writes for a new key, while its secret is still here; nothing if it cannot. */
function KeyPrompt({ secret }: { secret: string }) {
  const [prompt, setPrompt] = useState<string | null | undefined>(undefined);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    let live = true;
    void agentPrompt(secret).then((p) => live && setPrompt(p));
    return () => {
      live = false;
    };
  }, [secret]);
  if (prompt === undefined) return <p className="muted small">Writing the prompt for this key…</p>;
  if (!prompt) return null;
  return (
    <div className="key-prompt" data-key-prompt="">
      <div className="key-prompt-head">
        <span className="field-label">Prompt to paste into your AI</span>
        <span className="fill" />
        <Button
          size="sm"
          kind="outline"
          icon={copied ? "check" : "copy"}
          onClick={() =>
            void navigator.clipboard?.writeText(prompt).then(
              () => {
                setCopied(true);
                setTimeout(() => setCopied(false), 1400);
              },
              () => undefined,
            )
          }
          data-key-prompt-copy=""
        >
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
      <CodeViewer label="Prompt" text={prompt} maxHeight={220} />
    </div>
  );
}

function CreateKey({ onClose, onCreated, initialKind = "delivery" }: { onClose: () => void; onCreated: () => void; initialKind?: "delivery" | "agent" }) {
  const [kind, setKind] = useState<"delivery" | "agent">(initialKind);
  const [agentPreset, setAgentPreset] = useState<ApiKeyPreset>("agent_drafter");
  const preset: ApiKeyPreset = kind === "delivery" ? "public_read" : agentPreset;
  const [name, setName] = useState("");
  const [env, setEnv] = useState<"live" | "test">("live");
  const [scopes, setScopes] = useState<ApiKeyScope[]>(PRESET_SCOPES[initialKind === "agent" ? "agent_drafter" : "public_read"]);
  const [expires, setExpires] = useState("");
  const [limits, setLimits] = useState<Limits>(NO_LIMITS);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<{ key: string; name: string; prompt: boolean } | null>(null);
  const choose = (p: ApiKeyPreset) => setScopes(PRESET_SCOPES[p]);
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await api.create({ ...apiKeyInput(name, preset, scopes, env, expires || undefined), ...limitsInput(limits) });
      setCreated({ key: r.plaintextKey, name: name.trim(), prompt: scopes.includes("schema:read") });
      onCreated();
    } catch (err) {
      if (!cancelled(err)) setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  if (created)
    return (
      <Modal
        title={created.name}
        onClose={onClose}
        width={560}
        footer={
          <Button kind="primary" onClick={onClose} data-key-done="">
            Done
          </Button>
        }
      >
        <div className="set-form" data-key-created>
          <OneTimeSecret value={created.key} label="API key" />
          {created.prompt && <KeyPrompt secret={created.key} />}
        </div>
      </Modal>
    );
  // Today on this computer's calendar: a key can expire at the end of today at the soonest.
  const today = ymd(wallOf(Date.now(), localZone()));
  return (
    <Modal
      title="New API key"
      onClose={onClose}
      width={520}
      footer={
        <>
          <Button kind="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button kind="primary" disabled={busy || !name.trim() || scopes.length === 0} onClick={() => void submit()} data-key-create="">
            {busy ? "Creating…" : "Create"}
          </Button>
        </>
      }
    >
      <form
        className="set-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim()) void submit();
        }}
        data-key-form
      >
        <FieldShell label="Name" htmlFor="key-name">
          <TextInput id="key-name" value={name} onChange={(v) => setName(v ?? "")} maxLength={200} autoFocus placeholder={kind === "delivery" ? "Site build" : "Writing assistant"} />
        </FieldShell>
        <FieldShell label="Kind" help="Delivery keys read what is published. Agent keys write through the Agent API and MCP.">
          <Segmented
            value={kind}
            options={[
              { value: "delivery", label: "Delivery" },
              { value: "agent", label: "Agent" },
            ]}
            onChange={(v) => {
              setKind(v as "delivery" | "agent");
              choose(v === "delivery" ? "public_read" : agentPreset);
            }}
            label="Kind"
          />
        </FieldShell>
        {kind === "agent" && (
          <FieldShell label="Access" htmlFor="key-preset">
            <Select<ApiKeyPreset>
              id="key-preset"
              value={agentPreset}
              options={AGENT_PRESETS.map((p) => ({ value: p.value, label: p.label }))}
              onChange={(v) => {
                setAgentPreset(v);
                choose(v);
              }}
              data-key-preset=""
            />
          </FieldShell>
        )}
        <fieldset className="fset event-set">
          <legend className="field-label">Scopes</legend>
          <div className="event-grid">
            {PRESET_SCOPES[preset].map((sc) => (
              <label key={sc} className="check">
                <input type="checkbox" checked={scopes.includes(sc)} onChange={(e) => setScopes(e.target.checked ? [...scopes, sc] : scopes.filter((x) => x !== sc))} data-scope={sc} />
                <span className="mono">{sc}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <div className="fields">
          <FieldShell label="Environment" htmlFor="key-env" className="w-half">
            <Select<"live" | "test">
              id="key-env"
              value={env}
              options={[
                { value: "live", label: "Live" },
                { value: "test", label: "Test" },
              ]}
              onChange={setEnv}
              data-key-env=""
            />
          </FieldShell>
          <FieldShell label="Expires" htmlFor="key-expires" className="w-half">
            <DatePicker id="key-expires" min={today} value={expires} onChange={setExpires} placeholder="Never" clearable data-key-expires="" />
          </FieldShell>
        </div>
        <Advanced value={limits} onChange={setLimits} writes={scopes.some((sc) => sc.endsWith(":write") || sc === "entries:publish")} />
        {error && <p className="field-error">{error}</p>}
      </form>
    </Modal>
  );
}

/**
 * The site's API keys. `create` (from the MCP card's "New agent key") opens the form for an agent
 * key; `onCreating` hands the form's state back.
 */
export function ApiKeySettings({ create = null, onCreating }: { create?: "delivery" | "agent" | null; onCreating?: (kind: "delivery" | "agent" | null) => void } = {}) {
  const s = useStore();
  const { value: keys, error, reload } = useLoad(() => api.list(), [s.slug]);
  const [own, setOwn] = useState<"delivery" | "agent" | null>(null);
  const creating = create ?? own;
  const setCreating = (v: boolean) => (onCreating ? onCreating(v ? "delivery" : null) : setOwn(v ? "delivery" : null));
  const [revoking, setRevoking] = useState<ApiKey | null>(null);
  if (error || !keys)
    return (
      <Section title="API keys" id="api-keys">
        {error ? <p className="field-error">{error}</p> : <Loading />}
      </Section>
    );
  const active = keys.filter((k) => !k.revokedAt);
  const revoked = keys.filter((k) => k.revokedAt);
  const row = (k: ApiKey) => (
    <tr key={k.id} className={cx(k.revokedAt && "dim")} data-key-row={k.name}>
      <td>
        <span className="cell-2">
          <strong>{k.name}</strong>
          <small className="mono muted">{k.keyPrefix}…</small>
        </span>
      </td>
      <td>{k.revokedAt ? <Badge>Revoked</Badge> : <Badge tone={k.preset === "public_read" ? undefined : "draft"}>{presetLabel(k.preset)}</Badge>}</td>
      <td className="hide-narrow nowrap">{k.lastUsedAt ? <Time iso={k.lastUsedAt} /> : <span className="muted">Never</span>}</td>
      <td className="hide-narrow nowrap">{k.expiresAt ? <Time iso={k.expiresAt} date /> : <span className="muted">—</span>}</td>
      <td className="cell-end">
        {!k.revokedAt && (
          <Button size="sm" kind="ghost" onClick={() => setRevoking(k)} data-key-revoke={k.name}>
            Revoke
          </Button>
        )}
      </td>
    </tr>
  );
  return (
    <>
      <Section
        title="API keys"
        id="api-keys"
        meta={active.length ? <span className="num">{active.length}</span> : undefined}
        actions={
          <Button size="sm" kind="outline" icon="plus" onClick={() => setCreating(true)} data-key-new="">
            API key
          </Button>
        }
      >
        {keys.length === 0 ? (
          <p className="muted set-empty" data-keys-empty="">
            No keys yet
          </p>
        ) : (
          <table className="htable" data-keys-table>
            <thead>
              <tr>
                <th scope="col">Key</th>
                <th scope="col">Access</th>
                <th scope="col" className="hide-narrow">
                  Last used
                </th>
                <th scope="col" className="hide-narrow">
                  Expires
                </th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {active.map(row)}
              {revoked.map(row)}
            </tbody>
          </table>
        )}
      </Section>
      {creating && <CreateKey initialKind={creating} onClose={() => setCreating(false)} onCreated={reload} />}
      {revoking && (
        <Confirm
          title={`Revoke ${revoking.name}?`}
          action="Revoke"
          onClose={() => setRevoking(null)}
          onConfirm={async () => {
            try {
              await api.revoke(revoking.id);
              store.toast(`${revoking.name} revoked.`, "success");
              reload();
            } catch (err) {
              if (!cancelled(err)) store.toast(errorText(err), "error");
            } finally {
              setRevoking(null);
            }
          }}
        >
          Anything using it stops working at once.
        </Confirm>
      )}
    </>
  );
}
