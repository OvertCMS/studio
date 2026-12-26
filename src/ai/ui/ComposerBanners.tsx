/**
 * Priority-ordered interactive banner stack docked directly above the chat composer:
 * 1. Pending approval request (with typing-idle guard, optional session grant & 1 of N queue)
 * 2. Pending encrypted environment variable request
 * 3. Structured multi-choice / free-text user question panel (1-by-1 pagination, 200ms auto-advance,
 *    collapsible header, focus-aware 1–9 / ⌥1–9 shortcuts)
 * 4. Held-send notice while attached images finish uploading
 * 5. Rate-limit recovery notice when approaching or hitting a provider quota window
 * 6. Queued follow-up prompts tray (Send now / Edit / Remove)
 */
import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { isCommandMod } from "../../lib/shortcuts";
import { Badge, Button, ExternalLink, MenuButton, Modal, cx } from "../../ui/controls";
import { Icon } from "../../ui/Icon";
import type { ChatRuntime } from "../runtime";
import type { Approval, ApprovalScope, ArtifactTab, EnvRequest, QueuedPrompt, RateLimitInfo, UserQuestionAnswers, UserQuestionRequest } from "../types";

const MAX_ROWS = 4;
const TYPING_GUARD_MS = 1500;
const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

function compactChanges(changes: NonNullable<Approval["rows"][number]["changes"]>): string {
  if (changes.length === 1) {
    const c = changes[0]!;
    if (c.before.length <= 28 && c.after.length <= 28) return `${c.label}: ${c.before} → ${c.after}`;
    return `Updated ${c.label}`;
  }
  const names = changes.slice(0, 3).map((c) => c.label);
  const extra = changes.length - names.length;
  return `Updated ${names.join(", ")}${extra > 0 ? ` and ${extra} more` : ""}`;
}

/** Whether a key pressed now may answer this banner: it is on screen, nothing lies over it, and nothing else took the key. */
export function keysReach(e: Pick<KeyboardEvent, "isTrusted" | "defaultPrevented">, banner: Pick<HTMLElement, "checkVisibility"> | null, doc: Pick<Document, "querySelector"> = document): boolean {
  // Only the person's own key press answers: never one a script made (a page in the Canvas can cause those).
  if (!e.isTrusted || e.defaultPrevented || !banner) return false;
  if (typeof banner.checkVisibility === "function" && !banner.checkVisibility()) return false;
  return !doc.querySelector(".modal-backdrop, .popover, .lightbox-backdrop, .auth-overlay");
}

/** What the action touches, a row each. */
function ApprovalRows({ rows }: { rows: Approval["rows"] }) {
  return (
    <ul className="approval-rows">
      {rows.map((r, i) => (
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
  );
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
  const [showAll, setShowAll] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const isImport = tab?.kind === "import";
  const rows = isImport ? [] : approval.rows;
  const shownRows = rows.slice(0, MAX_ROWS);
  const facts = (approval.facts ?? []).filter(([, v]) => Boolean(v && v.trim()));

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!keysReach(e, box.current)) return;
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
    <div ref={box} className={cx("approval", "composer-banner", approval.danger && "danger")} role="group" aria-label={approval.title} data-approval="" data-composer-approval="">
      <div className="approval-head">
        <p className="approval-title">
          <Icon name={approval.danger ? "warning" : "shield"} size={14} />
          <span>{approval.title}</span>
        </p>
        {queueCount > 1 && <span className="banner-badge num">1 of {queueCount}</span>}
      </div>
      {shownRows.length > 0 && <ApprovalRows rows={shownRows} />}
      {rows.length > MAX_ROWS && (
        <Button kind="ghost" className="approval-more" onClick={() => setShowAll(true)} aria-haspopup="dialog">
          View all {rows.length}
        </Button>
      )}
      {showAll && (
        <Modal title={approval.title} onClose={() => setShowAll(false)}>
          <ApprovalRows rows={rows} />
        </Modal>
      )}
      {isImport && (
        <div className="approval-import" data-approval-import="">
          <div className="approval-import-head">
            <span className={cx("approval-import-status", !tab.valid && "bad")}>
              <Icon name={tab.valid ? "check" : "warning"} size={13} />
              {tab.valid ? "Ready to import" : "Cannot import"}
            </span>
          </div>
          <div className="approval-import-grid">
            {(
              [
                ["Content types", tab.summary.postTypes],
                ["Components", tab.summary.components],
                ["Entries", tab.summary.entries],
                ["Media", tab.summary.media],
                ["Redirects", tab.summary.redirects],
              ] as const
            )
              .filter(([, n]) => n > 0)
              .map(([label, n]) => (
                <div key={label} className="approval-import-stat">
                  <span>{label}</span>
                  <strong className="num">{n}</strong>
                </div>
              ))}
            {tab.summary.siteUpdated && (
              <div className="approval-import-stat">
                <span>Site settings</span>
                <strong>Updated</strong>
              </div>
            )}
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
        {approval.allowSession && (
          <MenuButton
            title="More ways to approve"
            kind="quiet"
            size="md"
            items={[{ label: approval.sessionLabel ?? "Allow for this chat", icon: "check", onSelect: () => onApprove("session"), data: { "data-approve-session": "" } }]}
          />
        )}
        <Button kind="ghost" onClick={onDecline} data-decline="">
          Cancel
        </Button>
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
      setError(err instanceof Error ? err.message : "Could not save the value.");
      setBusy(false);
    }
  };

  return (
    <form className="approval composer-banner" role="group" aria-label={req.label} onSubmit={(e) => void save(e)} data-env-request={req.key}>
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
          <ExternalLink href={req.docsUrl}>Where to find this</ExternalLink>
        )}
      </p>
      <div className="env-req-keyline">
        <code className="mono small">{req.key}</code>
        <span className="small muted">Saved encrypted, never sent in the chat</span>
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
        <Button type="button" kind="outline" onClick={() => setShow((v) => !v)} disabled={busy}>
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
          {busy ? "Saving…" : "Save and continue"}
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
  const [step, setStep] = useState(0);
  const [collapsed, setCollapsed] = useState(false);
  const [inputFocused, setInputFocused] = useState(false);
  const box = useRef<HTMLFormElement>(null);
  const advanceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const total = req.questions.length;
  const currentQ = req.questions[Math.min(step, total - 1)];

  useEffect(() => {
    const checkFocus = () => {
      const el = document.activeElement as HTMLElement | null;
      setInputFocused(Boolean(el && (el.tagName === "TEXTAREA" || el.tagName === "INPUT" || el.isContentEditable)));
    };
    checkFocus();
    document.addEventListener("focusin", checkFocus);
    document.addEventListener("focusout", checkFocus);
    return () => {
      document.removeEventListener("focusin", checkFocus);
      document.removeEventListener("focusout", checkFocus);
      if (advanceTimer.current) clearTimeout(advanceTimer.current);
    };
  }, []);

  /** Goes to a question, in place of the move a picked answer was about to make. */
  const go = (to: number) => {
    if (advanceTimer.current) clearTimeout(advanceTimer.current);
    advanceTimer.current = null;
    setStep(Math.max(0, Math.min(total - 1, to)));
  };

  const buildAnswers = (selMap: Record<string, string[]>, custMap: Record<string, string>): UserQuestionAnswers => {
    const out: UserQuestionAnswers = {};
    for (const q of req.questions) {
      const picks = selMap[q.id] ?? [];
      const extra = custMap[q.id]?.trim() ?? "";
      if (q.multiSelect) {
        const merged = extra ? [...picks, extra] : picks;
        if (merged.length) out[q.id] = merged;
      } else {
        const val = extra || picks[0] || "";
        if (val) out[q.id] = val;
      }
    }
    return out;
  };

  const toggleOption = (qId: string, label: string, multi: boolean) => {
    const nextSel = (() => {
      const cur = selected[qId] ?? [];
      if (multi) {
        const next = cur.includes(label) ? cur.filter((x) => x !== label) : [...cur, label];
        return { ...selected, [qId]: next };
      }
      return { ...selected, [qId]: [label] };
    })();
    setSelected(nextSel);
    // For single-select questions with multiple steps, briefly highlight then auto-advance after 200ms.
    if (!multi && total > 1 && step < total - 1) {
      if (advanceTimer.current) clearTimeout(advanceTimer.current);
      advanceTimer.current = setTimeout(() => flushSync(() => go(step + 1)), 200);
    }
  };

  useEffect(() => {
    if (!currentQ || collapsed || !(currentQ.options?.length ?? 0)) return;
    const onKey = (e: KeyboardEvent) => {
      if (!keysReach(e, box.current)) return;
      const target = e.target as HTMLElement | null;
      const inInput = Boolean(target && (target.tagName === "TEXTAREA" || target.tagName === "INPUT" || target.isContentEditable));
      const useAlt = inInput;
      if (useAlt && !e.altKey) return;
      if (!useAlt && (e.metaKey || e.ctrlKey || e.altKey)) return;
      const digitMatch = /^Digit([1-9])$/.exec(e.code);
      const n = digitMatch ? Number(digitMatch[1]) : Number(e.key);
      if (n >= 1 && n <= (currentQ.options?.length ?? 0)) {
        const opt = currentQ.options![n - 1];
        if (opt) {
          e.preventDefault();
          toggleOption(currentQ.id, opt.label, Boolean(currentQ.multiSelect));
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentQ, collapsed, selected, step]);

  if (!currentQ) return null;
  const canSubmit = req.questions.some((q) => (selected[q.id]?.length ?? 0) > 0 || Boolean(custom[q.id]?.trim()));
  const picks = selected[currentQ.id] ?? [];

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    // Enter answers the question in view; only the last one sends them all.
    if (step < total - 1) go(step + 1);
    else if (canSubmit) onSubmit(buildAnswers(selected, custom));
  };

  return (
    <form ref={box} className="approval composer-banner" role="group" aria-label={req.title ?? "Question"} onSubmit={submit} data-ask-user="">
      <div className="approval-head">
        <button
          type="button"
          className="ask-user-head-btn"
          onClick={() => setCollapsed((c) => !c)}
          aria-expanded={!collapsed}
        >
          <Icon name={collapsed ? "chevron-right" : "chevron-down"} size={13} />
          <Icon name="help" size={14} />
          <span>{collapsed ? currentQ.question : req.title || "Quick question"}</span>
        </button>
        {total > 1 && (
          <div className="ask-user-pager">
            <button type="button" className="queued-icon-btn" disabled={step === 0} onClick={() => go(step - 1)} aria-label="Previous question">
              <Icon name="chevron-left" size={12} />
            </button>
            <span className="banner-badge num">
              {step + 1} of {total}
            </span>
            <button type="button" className="queued-icon-btn" disabled={step >= total - 1} onClick={() => go(step + 1)} aria-label="Next question">
              <Icon name="chevron-right" size={12} />
            </button>
          </div>
        )}
      </div>
      {!collapsed && (
        <>
          <div className="ask-user-list">
            <div key={currentQ.id} className="ask-user-q">
              <p className="ask-user-qtext">{currentQ.question}</p>
              {currentQ.options && currentQ.options.length > 0 && (
                <div className="ask-user-opts">
                  {currentQ.options.map((opt, idx) => {
                    const on = picks.includes(opt.label);
                    const kbd = inputFocused ? `${IS_MAC ? "⌥" : "Alt+"}${idx + 1}` : String(idx + 1);
                    return (
                      <button
                        key={opt.label}
                        type="button"
                        className={cx("ask-user-opt", on && "on")}
                        aria-pressed={on}
                        onClick={() => toggleOption(currentQ.id, opt.label, Boolean(currentQ.multiSelect))}
                      >
                        <span className="ask-user-opt-num num">{kbd}</span>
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
                placeholder={currentQ.options?.length ? "Or type your own answer…" : "Type your answer…"}
                aria-label={currentQ.question}
                value={custom[currentQ.id] ?? ""}
                onChange={(e) => setCustom((prev) => ({ ...prev, [currentQ.id]: e.target.value }))}
              />
            </div>
          </div>
          <div className="approval-actions">
            <Button type="button" kind="ghost" onClick={onSkip} data-ask-user-skip="">
              Skip
            </Button>
            {total > 1 && step < total - 1 ? (
              <Button type="button" kind="primary" onClick={() => go(step + 1)}>
                Next
              </Button>
            ) : (
              <Button type="submit" kind="primary" disabled={!canSubmit} data-ask-user-submit="">
                Continue
              </Button>
            )}
          </div>
        </>
      )}
    </form>
  );
}

function RateLimitBanner({ limit, onDismiss }: { limit: RateLimitInfo; onDismiss: () => void }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!limit.resetsAt) return;
    const id = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(id);
  }, [limit.resetsAt]);
  const resetText = limit.resetsAt && limit.resetsAt > now
    ? `Resets at ${new Date(limit.resetsAt).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}`
    : null;
  return (
    <div className="held-send-banner composer-banner" role="status" data-rate-limit-banner="">
      <Icon name="clock" size={14} />
      <span>
        {limit.windowLabel} at {Math.round(limit.usedPercent)}% of its limit.{resetText ? ` ${resetText}.` : ""}
      </span>
      <button type="button" className="queued-icon-btn" onClick={onDismiss} aria-label="Dismiss usage notice">
        <Icon name="x" size={12} />
      </button>
    </div>
  );
}

function QueuedPromptsTray({
  items,
  onSteer,
  onEdit,
  onRemove,
}: {
  items: QueuedPrompt[];
  onSteer: (q: QueuedPrompt) => void;
  onEdit: (q: QueuedPrompt) => void;
  onRemove: (id: string) => void;
}) {
  if (!items.length) return null;
  return (
    <div className="queued-tray composer-banner" role="region" aria-label="Queued follow-ups" data-queue-tray="">
      <div className="queued-tray-head">
        <span className="small muted">{items.length === 1 ? "1 message waiting" : `${items.length} messages waiting`}</span>
      </div>
      <ul className="queued-tray-list">
        {items.map((q) => (
          <li key={q.id} className="queued-row" data-queued-prompt={q.id}>
            <span className="queued-row-text">{q.text}</span>
            <div className="queued-row-actions">
              <Button size="sm" kind="outline" onClick={() => onSteer(q)} title="Stops the current reply and sends this" data-queue-steer={q.id}>
                Send now
              </Button>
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

/**
 * Renders the priority-ordered interactive banner stack directly above the composer.
 * Holds newly arriving approval/question banners for 1.5s if the user is actively typing.
 */
export function ComposerBanners({
  rt,
  onEditQueued,
  lastTypedAt = 0,
  heldSendCount = 0,
  onCancelHeldSend,
}: {
  rt: ChatRuntime | null;
  onEditQueued: (q: QueuedPrompt) => void;
  lastTypedAt?: number;
  heldSendCount?: number;
  onCancelHeldSend?: () => void;
}) {
  /** The usage window whose notice was closed: the next window, or another chat's, speaks for itself. */
  const [dismissedLimit, setDismissedLimit] = useState<string | null>(null);
  const [guardTick, setGuardTick] = useState(0);
  const seenInteractiveIds = useRef(new Set<string>());

  const pendingApprovals = rt ? rt.pendingApprovals : [];
  const pendingEnvs = rt ? rt.pendingEnvRequests : [];
  const pendingQuestions = rt ? rt.pendingQuestions : [];
  const queued = rt ? rt.queuedPrompts : [];
  const limit = rt?.thread.rateLimit;

  const topInteractiveId = pendingApprovals[0]?.id ?? pendingEnvs[0]?.id ?? pendingQuestions[0]?.id ?? null;
  const elapsed = Date.now() - lastTypedAt;
  const isNewRequest = Boolean(topInteractiveId && !seenInteractiveIds.current.has(topInteractiveId));
  const shouldHoldForTyping = isNewRequest && lastTypedAt > 0 && elapsed < TYPING_GUARD_MS;

  useEffect(() => {
    if (!topInteractiveId) return;
    if (!shouldHoldForTyping) {
      seenInteractiveIds.current.add(topInteractiveId);
      return;
    }
    const wait = Math.max(50, TYPING_GUARD_MS - elapsed);
    const t = setTimeout(() => {
      seenInteractiveIds.current.add(topInteractiveId);
      setGuardTick((n) => n + 1);
    }, wait);
    return () => clearTimeout(t);
  }, [topInteractiveId, shouldHoldForTyping, elapsed, guardTick]);

  const showInteractive = !shouldHoldForTyping;
  const topApproval = showInteractive ? pendingApprovals[0] : undefined;
  const topEnv = showInteractive && !topApproval ? pendingEnvs[0] : undefined;
  const topQuestion = showInteractive && !topApproval && !topEnv ? pendingQuestions[0] : undefined;
  const limitKey = `${rt?.thread.id}:${limit?.windowLabel}:${limit?.resetsAt ?? ""}`;
  const showLimit = Boolean(limit && limit.usedPercent >= 90 && dismissedLimit !== limitKey);

  if (!topApproval && !topEnv && !topQuestion && !queued.length && heldSendCount === 0 && !showLimit) return null;

  return (
    <div className="composer-banners" data-composer-banners="">
      {topApproval && rt && (
        <DockedApprovalBanner
          key={topApproval.id}
          approval={topApproval.approval!}
          tab={topApproval.tab ? rt.thread.tabs.find((t) => t.id === topApproval.tab) : undefined}
          queueCount={pendingApprovals.length}
          onApprove={(scope) => rt.approve(topApproval.id, scope)}
          onDecline={() => rt.decline(topApproval.id)}
        />
      )}
      {topEnv && rt && (
        <DockedEnvBanner
          key={topEnv.id}
          req={topEnv.envRequest!}
          onSubmit={(val) => rt.submitEnvVar(topEnv.id, topEnv.envRequest!.key, val)}
          onSkip={() => rt.skipEnvVar(topEnv.id, topEnv.envRequest!.key)}
        />
      )}
      {topQuestion && rt && (
        <DockedQuestionBanner
          key={topQuestion.id}
          req={topQuestion.questionRequest!}
          onSubmit={(answers) => rt.answerQuestion(topQuestion.id, answers)}
          onSkip={() => rt.answerQuestion(topQuestion.id, null)}
        />
      )}
      {heldSendCount > 0 && onCancelHeldSend && (
        <div className="held-send-banner composer-banner" role="status" data-held-send="">
          <span className="spinner" />
          <span>
            Sending once {heldSendCount === 1 ? "1 image is" : `${heldSendCount} images are`} ready
          </span>
          <Button size="sm" kind="outline" onClick={onCancelHeldSend}>
            Cancel
          </Button>
        </div>
      )}
      {showLimit && limit && <RateLimitBanner limit={limit} onDismiss={() => setDismissedLimit(limitKey)} />}
      {rt && (
        <QueuedPromptsTray
          items={queued}
          onSteer={(q) => rt.steerNow(q.text, q.attachments, q.id)}
          onEdit={(q) => {
            const popped = rt.popQueuedPrompt(q.id);
            if (popped) onEditQueued(popped);
          }}
          onRemove={(id) => rt.removeQueuedPrompt(id)}
        />
      )}
    </div>
  );
}
