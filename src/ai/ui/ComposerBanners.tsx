/**
 * Priority-ordered interactive banner stack docked directly above the chat composer:
 * 1. Pending approval request (with optional session-scoped grant + 1 of N queue indicator)
 * 2. Pending encrypted environment variable request
 * 3. Structured multi-choice / free-text user question panel
 * 4. Queued follow-up prompts tray (Steer now / Edit / Remove)
 */
import { useEffect, useState } from "react";
import { isCommandMod } from "../../lib/shortcuts";
import { Badge, Button, cx } from "../../ui/controls";
import { Icon } from "../../ui/Icon";
import type { ChatRuntime } from "../runtime";
import type { Approval, ApprovalScope, ArtifactTab, EnvRequest, QueuedPrompt, UserQuestionAnswers, UserQuestionRequest } from "../types";

const MAX_ROWS = 4;

function compactChanges(changes: NonNullable<Approval["rows"][number]["changes"]>): string {
  if (changes.length === 1) {
    const c = changes[0]!;
    if (c.before.length <= 28 && c.after.length <= 28) return `${c.label}: ${c.before} → ${c.after}`;
    return `Updated ${c.label}`;
  }
  const names = changes.slice(0, 3).map((c) => c.label);
  const extra = changes.length - names.length;
  return `Updated ${names.join(", ")}${extra > 0 ? ` +${extra}` : ""}`;
}

function DockedApprovalBanner({
  approval,
  tab,
  queueCount,
  onApprove,
  onDecline,
}: {
  approval: Approval;
  tab?: ArtifactTab;
  queueCount: number;
  onApprove: (scope: ApprovalScope) => void;
  onDecline: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const isImport = tab?.kind === "import";
  const rows = isImport ? [] : approval.rows;
  const shownRows = expanded ? rows : rows.slice(0, MAX_ROWS);
  const hiddenCount = rows.length - shownRows.length;
  const facts = (approval.facts ?? []).filter(([, v]) => Boolean(v && v.trim()));

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inInput = target && (target.tagName === "TEXTAREA" || target.tagName === "INPUT" || target.isContentEditable);
      if (e.key === "Escape" && !inInput) {
        e.preventDefault();
        onDecline();
      } else if (isCommandMod(e) && e.key === "Enter" && !inInput) {
        e.preventDefault();
        onApprove("once");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onApprove, onDecline]);

  return (
    <div className={cx("approval", "composer-banner", approval.danger && "danger")} role="group" aria-label={approval.title} data-approval="" data-composer-approval="">
      <div className="approval-head">
        <p className="approval-title">
          <Icon name={approval.danger ? "warning" : "shield"} size={14} />
          <span>{approval.title}</span>
        </p>
        {queueCount > 1 && <span className="banner-badge num">1 of {queueCount}</span>}
      </div>
      {shownRows.length > 0 && (
        <ul className="approval-rows">
          {shownRows.map((r, i) => (
            <li key={i} data-approval-row={r.mono ?? r.label}>
              <div className="approval-row-head">
                <div className="approval-row-main">
                  <strong>{r.label}</strong>
                  {r.detail && <span className="approval-row-detail">{r.detail}</span>}
                </div>
                {r.tone && r.tone !== "danger" && (
                  <Badge tone={r.tone === "new" ? "draft" : r.tone === "deleted" ? "danger" : "changed"}>
                    {r.tone === "new" ? "New" : r.tone === "deleted" ? "Deleted" : "Changed"}
                  </Badge>
                )}
              </div>
              {r.mono && <p className="approval-row-mono mono">{r.mono}</p>}
              {r.changes && r.changes.length > 0 && <p className="approval-diff-summary">{compactChanges(r.changes)}</p>}
            </li>
          ))}
        </ul>
      )}
      {hiddenCount > 0 && (
        <button type="button" className="approval-more" onClick={() => setExpanded(true)}>
          Show {hiddenCount} more
        </button>
      )}
      {expanded && rows.length > MAX_ROWS && (
        <button type="button" className="approval-more" onClick={() => setExpanded(false)}>
          Show fewer
        </button>
      )}
      {isImport && (
        <div className="approval-import" data-approval-import="">
          <div className="approval-import-head">
            <span className="approval-import-status">
              <Icon name={tab.valid ? "check" : "warning"} size={13} />
              {tab.valid ? "Ready to import" : "Cannot import"}
            </span>
            <span className="mono muted">
              {tab.lines} {tab.lines === 1 ? "line" : "lines"}
            </span>
          </div>
          <div className="approval-import-grid">
            {(
              [
                ["Models", tab.summary.postTypes],
                ["Components", tab.summary.components],
                ["Entries", tab.summary.entries],
                ["Media", tab.summary.media],
                ["Redirects", tab.summary.redirects],
              ] as const
            ).map(([label, n]) => (
              <div key={label} className={cx("approval-import-stat", n === 0 && "zero")}>
                <span>{label}</span>
                <strong className="num">{n}</strong>
              </div>
            ))}
            <div className={cx("approval-import-stat", !tab.summary.siteUpdated && "zero")}>
              <span>Site</span>
              <strong>{tab.summary.siteUpdated ? "Updated" : "Same"}</strong>
            </div>
          </div>
          {(tab.summary.warnings?.length ?? 0) > 0 && (
            <p className="approval-import-warn">
              {tab.summary.warnings!.length} {tab.summary.warnings!.length === 1 ? "warning" : "warnings"}: {tab.summary.warnings![0]}
            </p>
          )}
        </div>
      )}
      {facts.length > 0 && (
        <dl className="approval-facts">
          {facts.map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      )}
      <div className="approval-actions">
        <Button kind="ghost" onClick={onDecline} data-decline="">
          Cancel
        </Button>
        {approval.allowSession && (
          <Button kind="outline" onClick={() => onApprove("session")} data-approve-session="">
            {approval.sessionLabel ?? "Allow for this chat"}
          </Button>
        )}
        <Button kind={approval.danger ? "danger" : "primary"} onClick={() => onApprove("once")} data-approve="">
          {approval.action}
        </Button>
      </div>
    </div>
  );
}

function DockedEnvBanner({
  req,
  onSubmit,
  onSkip,
}: {
  req: EnvRequest;
  onSubmit: (value: string) => Promise<void>;
  onSkip: () => void;
}) {
  const [value, setValue] = useState("");
  const [show, setShow] = useState(!req.secret);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!value.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onSubmit(value.trim());
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save environment variable.");
      setBusy(false);
    }
  };

  return (
    <form className="approval env-req composer-banner" role="group" aria-label={req.label} onSubmit={(e) => void save(e)} data-env-request={req.key}>
      <div className="approval-head">
        <p className="approval-title">
          <Icon name="key" size={14} />
          <span>{req.label}</span>
        </p>
        <span className={cx("env-req-scope", req.isPublic && "public")}>{req.isPublic ? "Public" : "Build-only"}</span>
      </div>
      <p className="env-req-reason small muted">
        {req.reason}{" "}
        {req.docsUrl && (
          <a href={req.docsUrl} target="_blank" rel="noreferrer" className="link-btn">
            Where to find this
          </a>
        )}
      </p>
      <div className="env-req-keyline">
        <code className="mono small">{req.key}</code>
        <span className="small muted">Saved encrypted · never shown to the AI</span>
      </div>
      <div className="env-req-field">
        <input
          type={show ? "text" : "password"}
          className="input mono"
          placeholder={req.placeholder ?? "Paste value…"}
          aria-label={req.label}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          disabled={busy}
          autoFocus
          autoComplete="off"
          spellCheck={false}
          data-env-request-input={req.key}
        />
        <Button type="button" size="sm" kind="ghost" onClick={() => setShow((v) => !v)} disabled={busy}>
          {show ? "Hide" : "Show"}
        </Button>
      </div>
      {error && (
        <p className="field-error small" role="alert">
          {error}
        </p>
      )}
      <div className="approval-actions">
        <Button type="button" kind="ghost" onClick={onSkip} disabled={busy} data-env-request-skip={req.key}>
          Skip
        </Button>
        <Button type="submit" kind="primary" disabled={busy || !value.trim()} data-env-request-save={req.key}>
          {busy ? "Saving…" : "Save & continue"}
        </Button>
      </div>
    </form>
  );
}

function DockedQuestionBanner({
  req,
  onSubmit,
  onSkip,
}: {
  req: UserQuestionRequest;
  onSubmit: (answers: UserQuestionAnswers) => void;
  onSkip: () => void;
}) {
  const [selected, setSelected] = useState<Record<string, string[]>>({});
  const [custom, setCustom] = useState<Record<string, string>>({});

  const toggleOption = (qId: string, label: string, multi: boolean) => {
    setSelected((prev) => {
      const cur = prev[qId] ?? [];
      if (multi) {
        const next = cur.includes(label) ? cur.filter((x) => x !== label) : [...cur, label];
        return { ...prev, [qId]: next };
      }
      return { ...prev, [qId]: [label] };
    });
  };

  const singleQ = req.questions.length === 1 && !req.questions[0]?.multiSelect && (req.questions[0]?.options?.length ?? 0) > 0 ? req.questions[0]! : null;
  useEffect(() => {
    if (!singleQ) return;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "TEXTAREA" || target.tagName === "INPUT" || target.isContentEditable)) return;
      const n = Number(e.key);
      if (n >= 1 && n <= (singleQ.options?.length ?? 0)) {
        const opt = singleQ.options![n - 1];
        if (opt) {
          e.preventDefault();
          toggleOption(singleQ.id, opt.label, false);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [singleQ]);

  const canSubmit = req.questions.some((q) => (selected[q.id]?.length ?? 0) > 0 || Boolean(custom[q.id]?.trim()));

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const out: UserQuestionAnswers = {};
    for (const q of req.questions) {
      const picks = selected[q.id] ?? [];
      const extra = custom[q.id]?.trim() ?? "";
      if (q.multiSelect) {
        const merged = extra ? [...picks, extra] : picks;
        if (merged.length) out[q.id] = merged;
      } else {
        const val = extra || picks[0] || "";
        if (val) out[q.id] = val;
      }
    }
    onSubmit(out);
  };

  return (
    <form className="approval ask-user-panel composer-banner" role="group" aria-label={req.title ?? "Question"} onSubmit={submit} data-ask-user="">
      <div className="approval-head">
        <p className="approval-title">
          <Icon name="help" size={14} />
          <span>{req.title || "Quick question"}</span>
        </p>
      </div>
      <div className="ask-user-list">
        {req.questions.map((q) => {
          const picks = selected[q.id] ?? [];
          return (
            <div key={q.id} className="ask-user-q">
              <p className="ask-user-qtext">{q.question}</p>
              {q.options && q.options.length > 0 && (
                <div className="ask-user-opts">
                  {q.options.map((opt, idx) => {
                    const on = picks.includes(opt.label);
                    return (
                      <button
                        key={opt.label}
                        type="button"
                        className={cx("ask-user-opt", on && "on")}
                        aria-pressed={on}
                        onClick={() => toggleOption(q.id, opt.label, Boolean(q.multiSelect))}
                      >
                        <span className="ask-user-opt-num num">{idx + 1}</span>
                        <span className="ask-user-opt-body">
                          <strong>{opt.label}</strong>
                          {opt.description && <span className="muted small">{opt.description}</span>}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
              <input
                type="text"
                className="input ask-user-custom"
                placeholder={q.options?.length ? "Or type your own answer…" : "Type your answer…"}
                value={custom[q.id] ?? ""}
                onChange={(e) => setCustom((prev) => ({ ...prev, [q.id]: e.target.value }))}
              />
            </div>
          );
        })}
      </div>
      <div className="approval-actions">
        <Button type="button" kind="ghost" onClick={onSkip} data-ask-user-skip="">
          Skip
        </Button>
        <Button type="submit" kind="primary" disabled={!canSubmit} data-ask-user-submit="">
          Continue
        </Button>
      </div>
    </form>
  );
}

function QueuedPromptsTray({
  prompts,
  onSteer,
  onEdit,
  onRemove,
}: {
  prompts: QueuedPrompt[];
  onSteer: (q: QueuedPrompt) => void;
  onEdit: (q: QueuedPrompt) => void;
  onRemove: (id: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  if (!prompts.length) return null;
  const shown = expanded ? prompts : prompts.slice(0, 3);
  const hidden = prompts.length - shown.length;

  return (
    <div className="queued-tray composer-banner" role="region" aria-label="Queued follow-up messages" data-queued-tray="">
      <div className="queued-tray-head">
        <span className="small muted">Queued ({prompts.length})</span>
        {hidden > 0 && (
          <button type="button" className="link-btn small" onClick={() => setExpanded(true)}>
            Show {hidden} more
          </button>
        )}
        {expanded && prompts.length > 3 && (
          <button type="button" className="link-btn small" onClick={() => setExpanded(false)}>
            Show fewer
          </button>
        )}
      </div>
      <ul className="queued-tray-list">
        {shown.map((q) => (
          <li key={q.id} className="queued-row" data-queued-item={q.id}>
            <span className="queued-row-text">{q.text}</span>
            <div className="queued-row-actions">
              <button type="button" className="queued-btn" onClick={() => onSteer(q)} data-tip="Interrupt current turn and run now">
                Steer now
              </button>
              <button type="button" className="queued-icon-btn" onClick={() => onEdit(q)} aria-label="Edit queued message" data-tip="Edit">
                <Icon name="pen" size={12} />
              </button>
              <button type="button" className="queued-icon-btn" onClick={() => onRemove(q.id)} aria-label="Remove queued message" data-tip="Remove">
                <Icon name="x" size={12} />
              </button>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function ComposerBanners({
  rt,
  onEditQueued,
}: {
  rt: ChatRuntime | null;
  onEditQueued: (q: QueuedPrompt) => void;
}) {
  if (!rt) return null;
  const approvals = rt.pendingApprovals;
  const envReqs = rt.pendingEnvRequests;
  const questions = rt.pendingQuestions;
  const queued = rt.queuedPrompts;

  const topApproval = approvals[0];
  const topEnv = !topApproval ? envReqs[0] : undefined;
  const topQuestion = !topApproval && !topEnv ? questions[0] : undefined;

  if (!topApproval && !topEnv && !topQuestion && !queued.length) return null;

  return (
    <div className="composer-banners" data-composer-banners="">
      {topApproval && (
        <DockedApprovalBanner
          key={topApproval.id}
          approval={topApproval.approval!}
          tab={topApproval.tab ? rt.thread.tabs.find((t) => t.id === topApproval.tab) : undefined}
          queueCount={approvals.length}
          onApprove={(scope) => rt.approve(topApproval.id, scope)}
          onDecline={() => rt.decline(topApproval.id)}
        />
      )}
      {topEnv && (
        <DockedEnvBanner
          key={topEnv.id}
          req={topEnv.envRequest!}
          onSubmit={(val) => rt.submitEnvVar(topEnv.id, topEnv.envRequest!.key, val)}
          onSkip={() => rt.skipEnvVar(topEnv.id, topEnv.envRequest!.key)}
        />
      )}
      {topQuestion && (
        <DockedQuestionBanner
          key={topQuestion.id}
          req={topQuestion.questionRequest!}
          onSubmit={(answers) => rt.answerQuestion(topQuestion.id, answers)}
          onSkip={() => rt.answerQuestion(topQuestion.id, null)}
        />
      )}
      <QueuedPromptsTray
        prompts={queued}
        onSteer={(q) => rt.steerNow(q.text, q.attachments, q.id)}
        onEdit={(q) => {
          const popped = rt.popQueuedPrompt(q.id);
          if (popped) onEditQueued(popped);
        }}
        onRemove={(id) => rt.removeQueuedPrompt(id)}
      />
    </div>
  );
}
