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
import { refreshPreview } from "../../lib/workspace";
import { Button, Empty, FieldShell, cx } from "../../ui/controls";
import { Icon } from "../../ui/Icon";
import { Confirm, Loading, Section } from "./kit";

export function EnvVarsSettings() {
  const s = useStore();
  const available = siteEnvAvailable();
  const [vars, setVars] = useState<SiteEnvSummary[]>([]);
  const [loading, setLoading] = useState(available);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [mode, setMode] = useState<"single" | "bulk">("single");
  const [keyInput, setKeyInput] = useState("");
  const [valInput, setValInput] = useState("");
  const [showInputVal, setShowInputVal] = useState(false);
  const [bulkText, setBulkText] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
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

  if (!available) {
    return (
      <Section title="Environment variables" id="env">
        <Empty icon="key" title="Available in Studio Desktop and OvertCMS Cloud">
          Connect a local site workspace or OvertCMS Cloud project to configure build-time variables.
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
      setKeyInput("");
      setValInput("");
      setShowInputVal(false);
      setRevealed((prev) => {
        const copy = { ...prev };
        delete copy[check.key];
        return copy;
      });
      scheduleSyncRefresh();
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
      setBulkText("");
      setMode("single");
      setRevealed({});
      scheduleSyncRefresh();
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
  const isPublicPreview = normalizedKey.startsWith("PUBLIC_");

  return (
    <Section
      title="Environment variables"
      id="env"
      desc="Build-time variables for this site (analytics keys, embeds, API tokens). Names starting with PUBLIC_ are included in browser code; all others are build-time only. OvertCMS platform variables are managed automatically."
      meta={
        <Button
          size="sm"
          kind="ghost"
          onClick={() => {
            setMode(mode === "single" ? "bulk" : "single");
            setFormError(null);
          }}
          data-env-mode-toggle=""
        >
          {mode === "single" ? "Paste .env" : "Single variable"}
        </Button>
      }
    >
      {mode === "single" ? (
        <form className="env-form" onSubmit={(e) => void saveSingle(e)} data-env-form="">
          <div className="env-form-grid">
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
                data-env-key=""
              />
            </FieldShell>
            <FieldShell
              label={normalizedKey ? (isPublicPreview ? "Value (Public)" : "Value (Build-only)") : "Value"}
              htmlFor="env-val-input"
            >
              <div className="env-val-wrap">
                <input
                  id="env-val-input"
                  type={showInputVal ? "text" : "password"}
                  className="input mono"
                  placeholder="Enter value…"
                  value={valInput}
                  onChange={(e) => setValInput(e.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                  data-env-value=""
                />
                <Button
                  type="button"
                  size="sm"
                  kind="ghost"
                  onClick={() => setShowInputVal((v) => !v)}
                  aria-label={showInputVal ? "Hide value" : "Show value"}
                >
                  {showInputVal ? "Hide" : "Show"}
                </Button>
              </div>
            </FieldShell>
          </div>
          {formError && (
            <p className="field-error" role="alert">
              {formError}
            </p>
          )}
          <div className="env-form-actions">
            <Button type="submit" kind="primary" size="sm" disabled={saving || !keyInput.trim()} data-env-save="">
              {saving ? "Saving…" : vars.some((v) => v.key === normalizedKey) ? "Update variable" : "Add variable"}
            </Button>
          </div>
        </form>
      ) : (
        <form className="env-form" onSubmit={(e) => void saveBulk(e)} data-env-bulk-form="">
          <FieldShell label="Paste .env lines" htmlFor="env-bulk-input" help="One KEY=VALUE per line. Comments starting with # are ignored.">
            <textarea
              id="env-bulk-input"
              className="input textarea mono"
              rows={5}
              placeholder={"PUBLIC_POSTHOG_KEY=phc_...\nGITHUB_TOKEN=ghp_..."}
              value={bulkText}
              onChange={(e) => setBulkText(e.target.value)}
              spellCheck={false}
              data-env-bulk=""
            />
          </FieldShell>
          {formError && (
            <p className="field-error" role="alert">
              {formError}
            </p>
          )}
          <div className="env-form-actions">
            <Button type="submit" kind="primary" size="sm" disabled={saving || !bulkText.trim()} data-env-bulk-save="">
              {saving ? "Importing…" : "Import variables"}
            </Button>
          </div>
        </form>
      )}

      {loading ? (
        <Loading />
      ) : loadError ? (
        <p className="field-error" role="alert">
          {loadError}
        </p>
      ) : vars.length === 0 ? (
        <p className="muted small env-empty" data-env-empty="">
          No custom environment variables configured for this site yet.
        </p>
      ) : (
        <ul className="env-list" data-env-list="">
          {vars.map((v) => {
            const shown = v.key in revealed;
            const busy = busyKey === v.key;
            return (
              <li key={v.key} className="env-row" data-env-row={v.key}>
                <div className="env-row-main">
                  <div className="env-row-head">
                    <span className="mono env-row-key">{v.key}</span>
                    <span className={cx("env-scope", v.isPublic && "public")}>{v.isPublic ? "Public" : "Build-only"}</span>
                  </div>
                  <span className="mono small muted env-row-val">{shown ? revealed[v.key] : v.masked || "••••••••"}</span>
                </div>
                <div className="env-row-actions">
                  <Button size="sm" kind="ghost" disabled={busy} onClick={() => void toggleReveal(v.key)} data-env-reveal={v.key}>
                    {shown ? "Hide" : "Reveal"}
                  </Button>
                  <Button size="sm" kind="ghost" disabled={busy} onClick={() => void startEdit(v.key)} data-env-edit={v.key}>
                    Edit
                  </Button>
                  <Button size="sm" kind="ghost" disabled={busy} onClick={() => setRemoving(v.key)} aria-label={`Remove ${v.key}`} data-env-delete={v.key}>
                    <Icon name="trash" size={14} />
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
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
