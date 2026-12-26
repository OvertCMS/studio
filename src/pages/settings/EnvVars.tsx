/**
 * Settings → Environment: user-defined build-time environment variables for the active site.
 * Platform-managed variables (OVERTCMS_*, SITE_URL, NODE_*) are injected automatically and never
 * listed here. Values are masked by default and only decrypted on explicit Reveal.
 */
import { useCallback, useEffect, useState } from "react";
import {
  deleteSiteEnvVar,
  listSiteEnvVars,
  parseDotEnvText,
  revealSiteEnvVar,
  setSiteEnvVar,
  setSiteEnvVars,
  siteEnvAvailable,
  validateEnvKey,
  type SiteEnvSummary,
} from "../../lib/siteEnv";
import { isCloudMode } from "../../lib/cloud";
import { useUnsaved } from "../../lib/unsaved";
import { store, useStore } from "../../lib/store";
import { scheduleSyncRefresh } from "../../lib/sync/engine";
import { markCloudRebuildNeeded, refreshPreview } from "../../lib/workspace";
import { Badge, Button, Empty, FieldShell, MenuButton, Modal } from "../../ui/controls";
import { Confirm, CopyValue, Loading, Section } from "./kit";

export function EnvVarsSettings() {
  const s = useStore();
  const available = siteEnvAvailable();
  const [vars, setVars] = useState<SiteEnvSummary[]>([]);
  const [loading, setLoading] = useState(available);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [mode, setMode] = useState<"single" | "bulk" | null>(null);
  const [keyInput, setKeyInput] = useState("");
  const [valInput, setValInput] = useState("");
  const [showInputVal, setShowInputVal] = useState(false);
  const [bulkText, setBulkText] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  /** The variable being edited; null while adding one. */
  const [editing, setEditing] = useState<string | null>(null);
  useUnsaved(Boolean(keyInput || valInput || bulkText.trim()));

  const [revealed, setRevealed] = useState<Record<string, string>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!available) return;
    setLoading(true);
    setLoadError(null);
    try {
      setVars(await listSiteEnvVars(s.slug ?? undefined));
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "Could not load environment variables.");
    } finally {
      setLoading(false);
    }
  }, [available, s.slug]);

  useEffect(() => {
    setRevealed({});
    void load();
  }, [load]);

  const close = () => {
    setMode(null);
    setEditing(null);
    setKeyInput("");
    setValInput("");
    setShowInputVal(false);
    setBulkText("");
    setFormError(null);
  };

  if (!available) {
    return (
      <Section title="Environment variables" id="env">
        <Empty icon="key" title="Available in Studio Desktop and OvertCMS Cloud">
          Open this site in either one to add variables.
        </Empty>
      </Section>
    );
  }

  const saveSingle = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    const check = validateEnvKey(keyInput);
    if (!check.ok) {
      setFormError(check.error);
      return;
    }
    setSaving(true);
    try {
      const next = await setSiteEnvVar(check.key, valInput, s.slug ?? undefined);
      setVars(next);
      close();
      setRevealed((prev) => {
        const copy = { ...prev };
        delete copy[check.key];
        return copy;
      });
      scheduleSyncRefresh();
      markCloudRebuildNeeded();
      void refreshPreview({ content: true });
      store.toast(`Saved ${check.key}`, "success");
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Could not save variable.");
    } finally {
      setSaving(false);
    }
  };

  const saveBulk = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    const { pairs, errors } = parseDotEnvText(bulkText);
    if (errors.length) {
      setFormError(errors.slice(0, 3).join(" "));
      return;
    }
    if (!pairs.length) {
      setFormError("Paste at least one KEY=VALUE line.");
      return;
    }
    setSaving(true);
    try {
      const next = await setSiteEnvVars(pairs, s.slug ?? undefined);
      setVars(next);
      close();
      setRevealed({});
      scheduleSyncRefresh();
      markCloudRebuildNeeded();
      void refreshPreview({ content: true });
      store.toast(`Saved ${pairs.length} ${pairs.length === 1 ? "variable" : "variables"}`, "success");
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Could not import variables.");
    } finally {
      setSaving(false);
    }
  };

  const toggleReveal = async (key: string) => {
    if (key in revealed) {
      setRevealed((prev) => {
        const copy = { ...prev };
        delete copy[key];
        return copy;
      });
      return;
    }
    setBusyKey(key);
    try {
      const val = await revealSiteEnvVar(key, s.slug ?? undefined);
      setRevealed((prev) => ({ ...prev, [key]: val }));
    } catch (err) {
      store.toast(err instanceof Error ? err.message : "Could not reveal value.", "error");
    } finally {
      setBusyKey(null);
    }
  };

  const startEdit = async (key: string) => {
    setBusyKey(key);
    try {
      const val = key in revealed ? revealed[key]! : await revealSiteEnvVar(key, s.slug ?? undefined);
      setMode("single");
      setEditing(key);
      setKeyInput(key);
      setValInput(val);
      setShowInputVal(false);
      setFormError(null);
    } catch (err) {
      store.toast(err instanceof Error ? err.message : "Could not load value for editing.", "error");
    } finally {
      setBusyKey(null);
    }
  };

  const remove = async (key: string) => {
    setBusyKey(key);
    try {
      await deleteSiteEnvVar(key, s.slug ?? undefined);
      setVars((prev) => prev.filter((v) => v.key !== key));
      setRevealed((prev) => {
        const copy = { ...prev };
        delete copy[key];
        return copy;
      });
      scheduleSyncRefresh();
      markCloudRebuildNeeded();
      void refreshPreview({ content: true });
      store.toast(`Removed ${key}`, "success");
    } catch (err) {
      store.toast(err instanceof Error ? err.message : "Could not remove variable.", "error");
    } finally {
      setBusyKey(null);
    }
  };

  const [removing, setRemoving] = useState<string | null>(null);
  const normalizedKey = keyInput.trim().toUpperCase();
  const isPublic = normalizedKey.startsWith("PUBLIC_");
  const typed = Boolean(keyInput || valInput || bulkText.trim());

  return (
    <Section
      title="Environment variables"
      id="env"
      desc="Values the site uses when it is built. Visitors can see the ones that start with PUBLIC_."
      actions={
        <>
          <Button kind="outline" onClick={() => setMode("bulk")} data-env-mode-toggle="">
            Paste .env
          </Button>
          <Button kind="outline" icon="plus" onClick={() => setMode("single")} data-env-add="">
            Add variable
          </Button>
        </>
      }
    >
      {loading ? (
        <Loading />
      ) : loadError ? (
        <p className="field-error" role="alert">
          {loadError}
        </p>
      ) : vars.length === 0 ? (
        <p className="muted set-empty" data-env-empty="">
          No variables yet
        </p>
      ) : (
        <table className="htable" data-env-list="">
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Value</th>
              <th scope="col" className="hide-narrow">
                Seen by
              </th>
              <th scope="col">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {vars.map((v) => {
              const shown = v.key in revealed;
              const busy = busyKey === v.key;
              return (
                <tr key={v.key} data-env-row={v.key}>
                  <td className="mono env-key">{v.key}</td>
                  <td className="mono muted ellipsis">{shown ? <CopyValue value={revealed[v.key]!} label={v.key} /> : v.masked || "••••••••"}</td>
                  <td className="nowrap hide-narrow">
                    <Badge>{v.isPublic ? "Visitors" : "Build only"}</Badge>
                  </td>
                  <td className="cell-end">
                    <span className="row-actions">
                      <Button size="sm" kind="quiet" icon={shown ? "eye-off" : "eye"} title={`${shown ? "Hide" : "Show"} ${v.key}`} disabled={busy} onClick={() => void toggleReveal(v.key)} data-env-reveal={v.key} />
                      <MenuButton
                        kind="quiet"
                        title={`More for ${v.key}`}
                        items={[
                          { label: "Edit", icon: "pen", disabled: busy, onSelect: () => void startEdit(v.key), data: { "data-env-edit": v.key } },
                          { label: "Remove", icon: "trash", danger: true, disabled: busy, onSelect: () => setRemoving(v.key), data: { "data-env-delete": v.key } },
                        ]}
                      />
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {mode === "single" && (
        <Modal
          title={editing ? `Edit ${editing}` : "Add a variable"}
          onClose={close}
          keep={typed || saving}
          width={460}
          footer={
            <>
              <Button kind="ghost" disabled={saving} onClick={close}>
                Cancel
              </Button>
              <Button type="submit" form="env-form" kind="primary" disabled={saving || !keyInput.trim()} data-env-save="">
                {saving ? "Saving…" : editing ? "Save" : vars.some((v) => v.key === normalizedKey) ? "Replace value" : "Add variable"}
              </Button>
            </>
          }
        >
          <form id="env-form" className="set-form" onSubmit={(e) => void saveSingle(e)} data-env-form="">
            {!editing && (
              <FieldShell label="Name" htmlFor="env-key-input">
                <input
                  id="env-key-input"
                  type="text"
                  className="input mono"
                  placeholder="PUBLIC_POSTHOG_KEY"
                  value={keyInput}
                  onChange={(e) => setKeyInput(e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, ""))}
                  maxLength={64}
                  autoComplete="off"
                  spellCheck={false}
                  autoFocus
                  data-env-key=""
                />
              </FieldShell>
            )}
            <FieldShell label="Value" htmlFor="env-val-input">
              <div className="inline-row">
                <input
                  id="env-val-input"
                  type={showInputVal ? "text" : "password"}
                  className="input mono"
                  value={valInput}
                  onChange={(e) => setValInput(e.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                  autoFocus={Boolean(editing)}
                  data-env-value=""
                />
                <Button kind="quiet" icon={showInputVal ? "eye-off" : "eye"} title={showInputVal ? "Hide value" : "Show value"} onClick={() => setShowInputVal((v) => !v)} />
              </div>
              {normalizedKey && <p className="set-hint">{isPublic ? "Visitors can see this value in the site's code." : "Used only while the site is built. Visitors cannot see it."}</p>}
            </FieldShell>
            {formError && (
              <p className="field-error" role="alert">
                {formError}
              </p>
            )}
          </form>
        </Modal>
      )}
      {mode === "bulk" && (
        <Modal
          title="Paste variables"
          onClose={close}
          keep={typed || saving}
          width={520}
          footer={
            <>
              <Button kind="ghost" disabled={saving} onClick={close}>
                Cancel
              </Button>
              <Button type="submit" form="env-bulk-form" kind="primary" disabled={saving || !bulkText.trim()} data-env-bulk-save="">
                {saving ? "Adding…" : "Add variables"}
              </Button>
            </>
          }
        >
          <form id="env-bulk-form" className="set-form" onSubmit={(e) => void saveBulk(e)} data-env-bulk-form="">
            <FieldShell label="Contents of a .env file" htmlFor="env-bulk-input" help="One NAME=value on each line. Lines starting with # are skipped, and a name already here gets the new value.">
              <textarea
                id="env-bulk-input"
                className="input textarea mono"
                rows={8}
                placeholder={"PUBLIC_POSTHOG_KEY=phc_...\nGITHUB_TOKEN=ghp_..."}
                value={bulkText}
                onChange={(e) => setBulkText(e.target.value)}
                spellCheck={false}
                autoFocus
                data-env-bulk=""
              />
            </FieldShell>
            {formError && (
              <p className="field-error" role="alert">
                {formError}
              </p>
            )}
          </form>
        </Modal>
      )}
      {removing && (
        <Confirm
          title={`Remove ${removing}?`}
          action="Remove variable"
          onClose={() => setRemoving(null)}
          onConfirm={async () => {
            await remove(removing);
            setRemoving(null);
          }}
        >
          Its saved value is deleted{isCloudMode() ? "" : " from this computer"}. The live site keeps it until you publish again.
        </Confirm>
      )}
    </Section>
  );
}
