/**
 * One submission, beside the list: what was sent (as text, never as markup: anyone can send
 * anything), its status, star and notes, and where it came from.
 */
import { useEffect, useRef, useState } from "react";
import { SUBMISSION_STATUSES, submissionTitle, valueText, type Column } from "../../lib/forms";
import type { FormSubmission, SubmissionStatus } from "../../lib/types";
import { Button, FieldShell, cx, useDismiss } from "../../ui/controls";
import { Icon } from "../../ui/Icon";
import { Select } from "../../ui/Select";
import { CopyValue, Time } from "../settings/kit";

export interface PanelActions {
  update: (sub: FormSubmission, input: { status?: SubmissionStatus; starred?: boolean; notes?: string }) => Promise<boolean>;
  remove: (sub: FormSubmission) => void;
}

function Value({ value }: { value: unknown }) {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) return <pre className="fm-json">{JSON.stringify(value, null, 2)}</pre>;
  if (typeof value === "string") return value ? <>{value}</> : <span className="muted">—</span>;
  return <>{valueText(value) || <span className="muted">—</span>}</>;
}

export function SubmissionPanel({ sub, columns, editable, onClose, onStep, actions }: { sub: FormSubmission; columns: Column[]; editable: boolean; onClose: () => void; onStep: (by: number) => (() => void) | null; actions: PanelActions }) {
  const latest = useRef<(() => void) | null>(null);
  const body = useRef<HTMLDivElement>(null);
  const [notes, setNotes] = useState(sub.notes ?? "");
  const [saving, setSaving] = useState(false);
  useDismiss(null, onClose);
  // Another submission: its own notes, from the top.
  useEffect(() => {
    setNotes(sub.notes ?? "");
    body.current?.scrollTo(0, 0);
    // Moving on or closing keeps what was typed.
    return () => latest.current?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sub.id]);
  // After the effect above, so that its clean-up still finds the notes of the submission left.
  useEffect(() => {
    latest.current = editable && notes !== (sub.notes ?? "") ? () => void actions.update(sub, { notes }) : null;
  });
  const labels = new Map(columns.map((c) => [c.key, c.label]));
  const order = [...columns.map((c) => c.key).filter((k) => k in sub.data), ...Object.keys(sub.data).filter((k) => !labels.has(k))];
  const m = sub.meta ?? {};
  const facts: [string, string | undefined][] = [
    ["Spam check", m.spamReason],
    ["Page", m.pageUrl],
    ["Came from", m.referer && m.referer !== m.pageUrl ? m.referer : undefined],
    ["Site", m.origin],
    ["Language", m.locale],
    ["Browser", m.userAgent],
    ["IP address", sub.rawIp],
    ["Visitor", sub.rawIp ? undefined : sub.ipHash],
    ["ID", sub.id],
  ];
  const prev = onStep(-1);
  const next = onStep(1);
  return (
    <aside className="fm-panel" aria-label="Submission" data-submission-panel={sub.id}>
      <header className="fm-panel-head">
        <h2 className="ellipsis" data-tip={submissionTitle(sub, columns)} data-tip-overflow="">
          {submissionTitle(sub, columns)}
        </h2>
        <button type="button" className={cx("icon-btn", "fm-star", sub.starred && "on")} disabled={!editable} aria-pressed={sub.starred} aria-label={sub.starred ? "Unstar" : "Star"} data-tip={sub.starred ? "Unstar" : "Star"} onClick={() => void actions.update(sub, { starred: !sub.starred })} data-submission-star="">
          <Icon name={sub.starred ? "star-fill" : "star"} size={16} />
        </button>
        <Button kind="quiet" size="sm" icon="chevron-up" title="Previous" disabled={!prev} onClick={() => prev?.()} />
        <Button kind="quiet" size="sm" icon="chevron-down" title="Next" disabled={!next} onClick={() => next?.()} />
        <Button kind="quiet" size="sm" icon="x" title="Close" onClick={onClose} data-submission-close="" />
      </header>
      <div className="fm-panel-body" ref={body}>
        <div className="fm-panel-line">
          <Time iso={sub.createdAt} />
          <Select<SubmissionStatus> look="inline" value={sub.status} options={SUBMISSION_STATUSES} label="Status" disabled={!editable} onChange={(status) => void actions.update(sub, { status })} data-submission-status={sub.status} />
        </div>
        <dl className="fm-values">
          {order.map((k) => (
            <div key={k}>
              <dt>{labels.get(k) ?? k}</dt>
              <dd data-value={k}>
                <Value value={sub.data[k]} />
              </dd>
            </div>
          ))}
          {!order.length && <p className="muted">Nothing was filled in.</p>}
        </dl>
        {(editable || sub.notes) && (
          <FieldShell label="Notes" htmlFor="submission-notes" className="fm-notes">
            <textarea id="submission-notes" className="input textarea" rows={3} maxLength={4000} value={notes} readOnly={!editable} placeholder="For your team only" onChange={(e) => setNotes(e.target.value)} data-submission-notes="" />
            {editable && notes !== (sub.notes ?? "") && (
              <Button
                kind="outline"
                size="sm"
                disabled={saving}
                onClick={() => {
                  setSaving(true);
                  void actions.update(sub, { notes }).finally(() => setSaving(false));
                }}
                data-submission-notes-save=""
              >
                {saving ? "Saving…" : "Save notes"}
              </Button>
            )}
          </FieldShell>
        )}
        <dl className="fm-facts">
          {facts.map(([k, v]) =>
            v ? (
              <div key={k}>
                <dt>{k}</dt>
                <dd>
                  <CopyValue value={v} label={k} mono={k === "ID" || k === "Visitor" || k === "IP address"} />
                </dd>
              </div>
            ) : null,
          )}
        </dl>
        {editable && (
          <Button kind="ghost" size="sm" icon="trash" onClick={() => actions.remove(sub)} data-submission-delete="">
            Delete
          </Button>
        )}
      </div>
    </aside>
  );
}
