/**
 * Importing a site's `.ndjson` (a template's seed, or another Core's export), always in two steps:
 * Core checks the file first (`?dryRun=true`) and says what it would add or change, then Apply
 * writes it. Both steps ask for a fresh second step when Core wants one (StepUpModal). The
 * preview is its own component, so the chat's Import tab can show the same thing. Export is one
 * click: the whole site as one file.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ApiError, saveFile, siteApi } from "../lib/api";
import { store } from "../lib/store";
import type { ImportResult } from "../lib/types";
import { Button, Modal, cx } from "../ui/controls";
import { Icon } from "../ui/Icon";
import "../styles/pages.css";

const ROWS: { key: "postTypes" | "components" | "entries" | "media" | "redirects" | "forms"; label: string }[] = [
  { key: "postTypes", label: "Models" },
  { key: "components", label: "Components" },
  { key: "entries", label: "Entries" },
  { key: "media", label: "Media" },
  { key: "redirects", label: "Redirects" },
  { key: "forms", label: "Forms" },
];

export const errorText = (err: unknown) => (err instanceof ApiError ? (err.issues?.[0]?.message ?? err.message) : err instanceof Error ? err.message : String(err));

/** What an import would do (or did): counts by kind, then Core's warnings and errors. */
export function ImportPreview({ result, file }: { result: ImportResult; file?: string }) {
  const s = result.summary;
  const errors = s.errors ?? [];
  const warnings = s.warnings ?? [];
  const ok = result.valid && errors.length === 0;
  return (
    <div className="import-preview" data-import-preview={ok ? "valid" : "invalid"}>
      <p className={cx("import-verdict", ok ? "ok" : "bad")}>
        <Icon name={ok ? "check" : "warning"} size={14} />
        <span>{s.dryRun ? (ok ? "Ready to import" : "Cannot import this file") : ok ? "Imported" : "Imported with problems"}</span>
        {file && <span className="mono muted import-file">{file}</span>}
      </p>
      <table className="htable import-counts">
        <tbody>
          {ROWS.map((r) => (
            <tr key={r.key} className={cx(!s[r.key] && "zero")}>
              <th scope="row">{r.label}</th>
              <td className="num" data-import-count={r.key}>
                {s[r.key] ?? 0}
              </td>
            </tr>
          ))}
          <tr className={cx(!s.siteUpdated && "zero")}>
            <th scope="row">Site details</th>
            <td>{s.siteUpdated ? "Updated" : "Unchanged"}</td>
          </tr>
        </tbody>
      </table>
      {errors.length > 0 && <Notes tone="bad" title="Errors" items={errors} />}
      {warnings.length > 0 && <Notes tone="warn" title="Warnings" items={warnings} />}
    </div>
  );
}

function Notes({ tone, title, items }: { tone: "bad" | "warn"; title: string; items: string[] }) {
  const [all, setAll] = useState(false);
  const shown = all ? items : items.slice(0, 6);
  return (
    <div className={cx("import-notes", tone)} data-import-notes={tone}>
      <p className="import-notes-title">
        {title} <span className="num muted">{items.length}</span>
      </p>
      <ul>
        {shown.map((t, i) => (
          <li key={i}>{t}</li>
        ))}
      </ul>
      {items.length > shown.length && (
        <button type="button" className="link-btn" onClick={() => setAll(true)}>
          Show all
        </button>
      )}
    </div>
  );
}

const isNdjson = (f: File) => /\.(nd)?jsonl?$/i.test(f.name) || /ndjson|json/.test(f.type);

/** A place to drop a `.ndjson` file, or click to pick one. */
export function ImportDrop({ onFile, children, className }: { onFile: (file: File) => void; children?: ReactNode; className?: string }) {
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const take = (files: FileList | null) => {
    const f = files?.[0];
    if (!f) return;
    if (!isNdjson(f)) {
      store.toast("Choose an .ndjson export.", "error");
      return;
    }
    onFile(f);
  };
  return (
    <div
      className={cx("dropzone", over && "over", className)}
      onDragOver={(e) => {
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        take(e.dataTransfer.files);
      }}
      data-import-drop
    >
      {children ?? (
        <>
          <Icon name="upload" size={16} />
          <span>Drop an .ndjson file</span>
          <Button size="sm" kind="outline" onClick={() => input.current?.click()}>
            Choose file
          </Button>
        </>
      )}
      <input
        ref={input}
        type="file"
        accept=".ndjson,.jsonl,application/x-ndjson,application/json"
        hidden
        onChange={(e) => {
          take(e.target.files);
          e.target.value = "";
        }}
        data-import-file
      />
    </div>
  );
}

/** Downloads the site as one `.ndjson` file. */
export async function exportSite(site: string): Promise<boolean> {
  try {
    saveFile(await siteApi(site).portable.export());
    return true;
  } catch (err) {
    if (!(err instanceof ApiError && err.cancelled)) store.toast(errorText(err), "error");
    return false;
  }
}

/**
 * The import itself: checks the file at once (a dry run), shows the preview, and applies it on
 * Apply. A site open in the workspace is reloaded afterwards, so its new content shows at once.
 */
export function ImportDialog({ site, siteName, file, onClose, onApplied }: { site: string; siteName?: string; file: File; onClose: () => void; onApplied?: (result: ImportResult) => void }) {
  const [dry, setDry] = useState<ImportResult | null>(null);
  const [done, setDone] = useState<ImportResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  useEffect(() => {
    let live = true;
    siteApi(site)
      .portable.import(file, { dryRun: true })
      .then(
        (r) => live && setDry(r),
        (err: unknown) => {
          if (!live) return;
          if (err instanceof ApiError && err.cancelled) onClose();
          else setError(errorText(err));
        },
      )
      .finally(() => live && setBusy(false));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [site, file]);
  const apply = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await siteApi(site).portable.import(file);
      setDone(r);
      store.toast("Imported.", "success");
      if (store.slug === site) void store.load();
      onApplied?.(r);
    } catch (err) {
      if (!(err instanceof ApiError && err.cancelled)) {
        const summary = err instanceof ApiError ? (err.details?.summary as ImportResult["summary"] | undefined) : undefined;
        if (summary) setDone({ valid: false, summary });
        setError(errorText(err));
      }
    } finally {
      setBusy(false);
    }
  };
  const valid = Boolean(dry?.valid && !(dry.summary.errors ?? []).length);
  return (
    <Modal
      title={`Import into ${siteName ?? site}`}
      onClose={onClose}
      width={480}
      footer={
        done ? (
          <Button kind="primary" onClick={onClose} data-import-done="">
            Done
          </Button>
        ) : (
          <>
            <Button kind="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button kind="primary" disabled={busy || !valid} onClick={() => void apply()} data-import-apply="">
              {busy && dry ? "Importing…" : "Apply import"}
            </Button>
          </>
        )
      }
    >
      <div className="import-dialog" data-import-dialog={done ? "done" : dry ? "preview" : "checking"}>
        {done ? (
          <ImportPreview result={done} file={file.name} />
        ) : dry ? (
          <ImportPreview result={dry} file={file.name} />
        ) : !error ? (
          <p className="muted import-checking">
            <span className="spinner" /> Checking <span className="mono">{file.name}</span>
          </p>
        ) : null}
        {error && <p className="field-error">{error}</p>}
      </div>
    </Modal>
  );
}
