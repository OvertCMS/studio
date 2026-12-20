/**
 * Small pieces the settings screens share: a titled section, loading a value, a one-time secret,
 * a confirmation, times in tabular figures, and the sidebar of a settings page.
 */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { ApiError } from "../../lib/api";
import { Button, Modal, cx } from "../../ui/controls";
import { Icon } from "../../ui/Icon";

export const errorText = (err: unknown) => (err instanceof ApiError ? (err.issues?.[0]?.message ?? err.message) : err instanceof Error ? err.message : String(err));
export const cancelled = (err: unknown) => err instanceof ApiError && err.cancelled;

/**
 * A titled part of a settings page. The title is a title; dynamic facts may sit beside it. A
 * `desc` is the muted line under the title, in the same column: the actions stay at the right,
 * centred on the title and its line together, never with the line running under them. A `page`
 * section is the whole page: its title is the page's title (an h1), so it is never said twice.
 */
export function Section({ title, meta, desc, actions, children, id, className, page = false }: { title: string; meta?: ReactNode; desc?: ReactNode; actions?: ReactNode; children?: ReactNode; id?: string; className?: string; page?: boolean }) {
  const Heading = page ? "h2" : "h3";
  return (
    <section className={cx("set-section", page && "set-section-page", className)} data-set-section={id}>
      {desc && !page ? (
        <header className="set-head with-desc">
          <div className="set-head-text">
            <div className="set-head-title">
              <Heading>{title}</Heading>
              {meta && <span className="set-meta">{meta}</span>}
            </div>
            <p className="set-head-desc">{desc}</p>
          </div>
          {actions && <div className="set-actions">{actions}</div>}
        </header>
      ) : (
        <header className={page ? "set-page-head" : "set-head"}>
          <Heading>{title}</Heading>
          {meta && <span className="set-meta">{meta}</span>}
          {actions && <div className="set-actions">{actions}</div>}
        </header>
      )}
      {children}
    </section>
  );
}

/** Loads a value once (and again on `reload`), with its error. */
export function useLoad<T>(load: () => Promise<T>, deps: unknown[] = []): { value: T | null; error: string | null; reload: () => void; set: (v: T) => void } {
  const [value, setValue] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const run = useCallback(load, deps);
  const reload = useCallback(() => {
    run().then(
      (v) => {
        setValue(v);
        setError(null);
      },
      (err: unknown) => setError(errorText(err)),
    );
  }, [run]);
  useEffect(reload, [reload]);
  return { value, error, reload, set: setValue };
}

export function Loading() {
  return (
    <div className="set-loading" role="status" aria-label="Loading">
      <span className="spinner" />
    </div>
  );
}

const pad = (n: number) => String(n).padStart(2, "0");

/** A date and time, short, in tabular figures; the full time on hover. */
export function Time({ iso, date = false }: { iso: string | undefined | null; date?: boolean }) {
  if (!iso) return <span className="muted">—</span>;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return <span className="muted">—</span>;
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const day = d.toLocaleDateString(undefined, { month: "short", day: "numeric", ...(d.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}) });
  const text = date ? day : sameDay ? `${pad(d.getHours())}:${pad(d.getMinutes())}` : `${day}, ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return (
    <time className="num" dateTime={d.toISOString()} data-tip={d.toLocaleString()}>
      {text}
    </time>
  );
}

/** A milliseconds duration, short. */
export const duration = (ms: number | undefined) => (ms === undefined ? "—" : ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`);

/** A secret Core shows once: monospaced, selectable, with Copy. */
export function OneTimeSecret({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="secret" data-secret>
      <p className="secret-note">
        <Icon name="lock" size={13} />
        Shown once. Copy it now.
      </p>
      <div className="secret-row">
        <input className="input mono" readOnly value={value} aria-label={label} onFocus={(e) => e.currentTarget.select()} data-secret-value />
        <Button
          size="md"
          kind="outline"
          icon={copied ? "check" : "copy"}
          onClick={() =>
            void navigator.clipboard?.writeText(value).then(
              () => {
                setCopied(true);
                setTimeout(() => setCopied(false), 1400);
              },
              () => undefined,
            )
          }
          data-secret-copy=""
        >
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
    </div>
  );
}

/** Are you sure? One sentence at most, then the action. */
export function Confirm({ title, children, action, danger = true, onConfirm, onClose }: { title: string; children?: ReactNode; action: string; danger?: boolean; onConfirm: () => void | Promise<void>; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  return (
    <Modal
      title={title}
      onClose={onClose}
      width={420}
      footer={
        <>
          <Button kind="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            kind={danger ? "danger" : "primary"}
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await onConfirm();
              } finally {
                setBusy(false);
              }
            }}
            data-confirm=""
          >
            {action}
          </Button>
        </>
      }
    >
      {children ? <p>{children}</p> : null}
    </Modal>
  );
}

/**
 * One setting, as Claude's rows: the label (and a muted line under it) at the left, the control
 * at the right, a hairline below. `wide` puts a long control (a textarea, a list) under the label.
 */
export function Row({ label, desc, htmlFor, error, wide = false, children, id }: { label: ReactNode; desc?: ReactNode; htmlFor?: string; error?: string; wide?: boolean; children?: ReactNode; id?: string }) {
  const Label = htmlFor ? "label" : "span";
  return (
    <div className={cx("set-row", wide && "wide", error && "has-error")} data-row={id}>
      <div className="set-row-text">
        <Label className="set-row-label" htmlFor={htmlFor}>
          {label}
        </Label>
        {desc && <span className="set-row-desc">{desc}</span>}
        {error && <span className="field-error">{error}</span>}
      </div>
      {children && <div className="set-row-control">{children}</div>}
    </div>
  );
}

/** An ID or a key, in tabular figures, with a copy icon beside it. */
export function CopyValue({ value, label, mono = true }: { value: string; label: string; mono?: boolean }) {
  const [copied, setCopied] = useState(false);
  return (
    <span className="copy-value">
      <span className={cx("copy-text", mono && "mono")} data-tip={value} data-tip-overflow="">
        {value}
      </span>
      <button
        type="button"
        className="copy-btn"
        aria-label={copied ? "Copied" : `Copy ${label}`}
        data-tip={copied ? "Copied" : "Copy"}
        onClick={() =>
          void navigator.clipboard?.writeText(value).then(
            () => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1400);
            },
            () => undefined,
          )
        }
        data-copy={label}
      >
        <Icon name={copied ? "check" : "copy"} size={14} />
      </button>
    </span>
  );
}

/** Facts as a two-column list. */
export function Facts({ rows }: { rows: [ReactNode, ReactNode][] }) {
  return (
    <dl className="facts">
      {rows.map(([k, v], i) => (
        <div key={i}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}
