/**
 * The conversation and the split it lives in. Prose is 13.5px on 19.4, at most 670px wide; the
 * person's messages are quiet bubbles, the assistant's unboxed. Tool calls read the way Claude
 * Code's do: each run of them is one muted line, the step at work while it runs ("Updating Home ·
 * Hero…", with a shimmer), then a summary of what it did and the words it changed ("Listed 5
 * pages, read Home, updated Home +4 −1 ›"). Open, the run's steps are rows of a quiet card, and a
 * row opens to its input, output and "Show Home on the canvas". Approval cards and errors always
 * stay in view. A turn that changed entries ends with an "Edited 2 pages" card and View changes.
 * Under the latest reply: Copy, Undo changes (while that turn can still be taken back) and when it
 * ended. The header has the chat's title and a ⋯ menu: Rename (the title becomes a field), Pin and
 * Delete chat, as the sidebar's row menu has them.
 *
 * The split: the conversation (about 42%) beside the canvas, with a divider that drags,
 * answers the arrow keys and remembers where it was; below 900px a Chat | Browser switch.
 */
import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { onDesktopEvent } from "../../desktop/browser";
import { isCommandMod } from "../../lib/shortcuts";
import { pageOf, viewKey } from "../../lib/routes";
import { store, useStore, type Store } from "../../lib/store";
import { Confirm, OneTimeSecret } from "../../pages/settings/kit";
import { follow, navigate } from "../../router";
import { setSplitOpen } from "../../shell/split";
import { switchSite } from "../../shell/site";
import { CodeViewer } from "../../ui/CodeViewer";
import { Badge, Button, Empty, Popover, Segmented, cx } from "../../ui/controls";
import { Icon } from "../../ui/Icon";
import { activeConfig } from "../keys";
import { rememberChat, takeAttachments, takePending } from "../pending";
import { loadThread, runtimeFor, type ChatRuntime } from "../runtime";
import { deleteThread, pinThread, renameThread, subscribeThreads, threadsVersion, useThreads } from "../threads";
import { activeLabel, editedTitle, formatWorkedDuration, stepLabel, wordsOf, workedLabel, type Words } from "../steps";
import type { Approval, ArtifactTab, Attachment, EnvRequest, TranscriptItem } from "../types";
import { Composer, withAttachment } from "./Composer";
import { Markdown } from "./Markdown";
import { PreviewBrowser } from "./PreviewBrowser";
import { useRuntime } from "./useRuntime";
import { CanvasToggle, startChat } from "./WorkspaceView";
import "../../styles/browser.css";

const KeySetupModal = lazy(() => import("./KeySetupModal").then((m) => ({ default: m.KeySetupModal })));

type ToolItem = Extract<TranscriptItem, { kind: "tool" }>;

// Approval cards ------------------------------------------------------------------------------------

const MAX_APPROVAL_ROWS = 4;

/** Compact 1-line summary of field changes on an approval row (avoids sprawling multi-line diff tables). */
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

function ApprovalCard({ approval, tab, onApprove, onDecline }: { approval: Approval; tab?: ArtifactTab; onApprove: () => void; onDecline: () => void }) {
  const [expanded, setExpanded] = useState(false);
  const isImport = tab?.kind === "import";
  const rows = isImport ? [] : approval.rows;
  const shownRows = expanded ? rows : rows.slice(0, MAX_APPROVAL_ROWS);
  const hiddenCount = rows.length - shownRows.length;
  const facts = (approval.facts ?? []).filter(([, v]) => Boolean(v && v.trim()));

  return (
    <div className={cx("approval", approval.danger && "danger")} role="group" aria-label={approval.title} data-approval="">
      <div className="approval-head">
        <p className="approval-title">
          <Icon name={approval.danger ? "warning" : "shield"} size={14} />
          <span>{approval.title}</span>
        </p>
        {rows.length > 1 && <span className="approval-count num">{rows.length}</span>}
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
                  <Badge tone={r.tone === "new" ? "draft" : r.tone === "deleted" ? "danger" : "changed"}>{r.tone === "new" ? "New" : r.tone === "deleted" ? "Deleted" : "Changed"}</Badge>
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
      {expanded && rows.length > MAX_APPROVAL_ROWS && (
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
            <span className="mono muted">{tab.lines} {tab.lines === 1 ? "line" : "lines"}</span>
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
        <Button kind={approval.danger ? "danger" : "primary"} onClick={onApprove} data-approve="">
          {approval.action}
        </Button>
      </div>
    </div>
  );
}

/** Inline encrypted input card when the AI needs a build-time API key or embed variable. */
function EnvRequestCard({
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
    <form className="approval env-req" role="group" aria-label={req.label} onSubmit={(e) => void save(e)} data-env-request={req.key}>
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

// Steps ---------------------------------------------------------------------------------------------

/** The page a finished step showed or changed (by name, its address on hover), its changes, or its file. Schema stays out of sight. */
const routePath = (s: Store, tab: ArtifactTab) => (tab.kind === "preview" ? pageOf(s, tab.view).path : undefined);

function showOf(s: Store, tab: ArtifactTab | undefined): { text: string; title: string; page: boolean } | null {
  if (!tab) return null;
  switch (tab.kind) {
    case "preview": {
      const p = pageOf(s, tab.view);
      return { text: `Show ${p.name} on the canvas`, title: p.path ? `Show ${p.name} (${p.path}) on the canvas` : `Show ${p.name} on the canvas`, page: true };
    }
    case "diff":
      return { text: "Show the changes", title: "Show the changes", page: false };
    case "visibility":
      return { text: `Show ${tab.artifact}`, title: `Show ${tab.artifact} in Files`, page: false };
    case "document":
      return { text: `Preview ${tab.title} in Canvas`, title: `Preview ${tab.path} in Canvas`, page: false };
    default:
      return null;
  }
}

/** "+4 −1": words added in green, removed in red; a zero side is left out. */
function Counts({ words }: { words: Words }) {
  if (!words.added && !words.removed) return null;
  return (
    <span className="diff-counts" data-word-counts={`+${words.added} -${words.removed}`}>
      {words.added > 0 && <span className="diff-add">+{words.added}</span>}
      {words.removed > 0 && <span className="diff-del">−{words.removed}</span>}
    </span>
  );
}

/** A step opened: what it was given and what it returned, and where to see it. */
function StepDetail({ item, rt, onPill }: { item: ToolItem; rt: ChatRuntime; onPill: (id: string) => void }) {
  const s = useStore();
  const tab = item.tab ? rt.thread.tabs.find((t) => t.id === item.tab) : undefined;
  const show = item.status === "done" && s.ready && s.slug === rt.thread.site ? showOf(s, tab) : null;
  return (
    <div className="step-detail" data-step-detail="">
      <CodeViewer label="Input" text={JSON.stringify(item.input, null, 2)} maxHeight={200} wrap />
      {item.output !== undefined && <CodeViewer label={item.status === "done" ? "Output" : "Error"} text={item.output} maxHeight={240} wrap />}
      {show && tab && (
        <button type="button" className="step-show" onClick={() => onPill(tab.id)} data-tip={show.title} data-tool-pill={tab.id} data-pill-path={show.page ? routePath(s, tab) : undefined}>
          {show.text}
        </button>
      )}
    </div>
  );
}

/** What a step worked on, for the open run's row: a file of the site's code, or a fetched address. */
export function stepWhere(item: Pick<ToolItem, "input">): string | null {
  const input = (item.input ?? {}) as Record<string, unknown>;
  if (typeof input.path === "string" && input.path.trim()) return input.path.trim().replace(/^\.?\//, "");
  if (typeof input.url === "string" && /^https?:\/\//i.test(input.url)) return input.url.replace(/^https?:\/\//i, "").replace(/\/$/, "");
  return null;
}

/** One step in an open run: its receipt, cut by a fade, what it worked on (muted), and a chevron that opens its detail. */
function StepRow({ item, rt, onPill }: { item: ToolItem; rt: ChatRuntime; onPill: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const where = stepWhere(item);
  return (
    <div className={cx("step", item.status, open && "open")} data-tool={item.name} data-tool-status={item.status}>
      <button type="button" className="step-row" onClick={() => setOpen(!open)} aria-expanded={open} data-tool-toggle="">
        <span className="step-text">{stepLabel(item)}</span>
        {where && (
          <span className="step-where mono" data-tip={where} data-tip-overflow="" data-step-where="">
            {where}
          </span>
        )}
        <Icon name={open ? "chevron-down" : "chevron-right"} size={14} className="step-chev" />
      </button>
      {open && <StepDetail item={item} rt={rt} onPill={onPill} />}
    </div>
  );
}

const RECEIPT_TOOLS = new Set([
  "create_post_type",
  "update_post_type",
  "delete_post_type",
  "create_component",
  "update_component",
  "delete_component",
  "publish_entries",
  "unpublish_entry",
  "schedule_entry",
  "cancel_schedule",
  "archive_entry",
  "trash_entry",
  "restore_entry",
  "purge_entry",
  "batch_entries",
  "create_redirect",
  "delete_redirect",
  "create_webhook",
  "update_webhook",
  "delete_webhook",
  "test_webhook",
  "replay_webhook_delivery",
  "delete_media",
  "pause_agent_writes",
  "resume_agent_writes",
  "import_site_ndjson",
]);

const active = (i: ToolItem) => i.status === "running" || i.status === "awaiting";

/**
 * A run of consecutive tool calls as one muted line: the step at work while it runs (closed, with
 * a shimmer), then the summary of its receipts and the words it changed ("Read Home, updated Home
 * +4 −1 ›"). Open, the steps are rows of a quiet card; one step alone opens straight to its detail.
 * Approval cards and one-time secrets stay under the line, always in view; a failed run opens.
 */
function Steps({ items, rt, onPill, working = false }: { items: ToolItem[]; rt: ChatRuntime; onPill: (id: string) => void; working?: boolean }) {
  const [manual, setManual] = useState<boolean | null>(null);
  const running = items.some(active);
  // Between two steps of the run (the model choosing the next), the line goes on shimmering.
  const busy = running || working;
  const runStart = items.reduce<number | null>((min, i) => (typeof i.startedAt === "number" ? (min === null ? i.startedAt : Math.min(min, i.startedAt)) : min), null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!busy || runStart === null) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [busy, runStart]);
  const failed = items.some((i) => i.status === "error");
  const open = manual ?? (!running && failed);
  const one = items.length === 1 ? items[0]! : null;
  const elapsed = busy && runStart !== null ? formatWorkedDuration(Math.max(1000, now - runStart)) : null;
  const activeText = (running && activeLabel(items)) || "Working…";
  const label = busy ? (elapsed ? `${activeText} · ${elapsed}` : activeText) : workedLabel(items);
  const words = wordsOf(items.filter((i) => i.status === "done"));
  const waiting = items.filter((i) => i.status === "awaiting" && i.approval);
  const envWaiting = items.filter((i) => i.status === "awaiting" && i.envRequest);
  const receipts = !busy ? items.filter((i) => i.status === "done" && RECEIPT_TOOLS.has(i.name)) : [];
  const secrets = items.flatMap((i) => {
    const secret = rt.secrets.get(i.id);
    return secret ? [{ id: i.id, ...secret }] : [];
  });
  const oneAttrs = one ? { "data-tool": one.name, "data-tool-status": one.status } : {};
  return (
    <div className={cx("steps", open && "open", busy && "running", one && "one", one?.status === "error" && "error")} data-tool-group={items.length} data-tool-group-state={running ? "running" : working ? "working" : "done"} {...oneAttrs}>
      <button type="button" className="steps-line" aria-expanded={open} onClick={() => setManual(!open)} data-tool-group-toggle="" {...(one ? { "data-tool-toggle": "" } : {})}>
        <span className={cx("steps-text", busy && "shimmer")}>{label}</span>
        {!busy && <Counts words={words} />}
        <Icon name={open ? "chevron-down" : "chevron-right"} size={14} className="steps-chev" />
      </button>
      {receipts.length > 0 && !open && (
        <ul className="step-receipts" data-step-receipts="">
          {receipts.map((i) => (
            <li key={i.id}>
              <Icon name="check" size={12} />
              <span>{i.label}</span>
            </li>
          ))}
        </ul>
      )}
      {waiting.map((i) => {
        const tab = i.tab ? rt.thread.tabs.find((t) => t.id === i.tab) : undefined;
        return <ApprovalCard key={i.id} approval={i.approval!} tab={tab} onApprove={() => rt.approve(i.id)} onDecline={() => rt.decline(i.id)} />;
      })}
      {envWaiting.map((i) => (
        <EnvRequestCard
          key={i.id}
          req={i.envRequest!}
          onSubmit={(val) => rt.submitEnvVar(i.id, i.envRequest!.key, val)}
          onSkip={() => rt.skipEnvVar(i.id, i.envRequest!.key)}
        />
      ))}
      {secrets.map((x) => (
        <OneTimeSecret key={x.id} label={x.label} value={x.value} />
      ))}
      {one ? (
        open && <StepDetail item={one} rt={rt} onPill={onPill} />
      ) : (
        <div className="steps-card" hidden={!open} data-steps-card="">
          {items.map((i) => (
            <StepRow key={i.id} item={i} rt={rt} onPill={onPill} />
          ))}
        </div>
      )}
    </div>
  );
}

/** At the end of a turn that changed entries: each one with its words, and View changes. Gone once undone. */
function EditedCard({ item, onChanges }: { item: Extract<TranscriptItem, { kind: "edits" }>; onChanges: (ids: string[]) => void }) {
  if (item.undone) return null;
  const title = editedTitle(item.entries);
  return (
    <section className="edited" aria-label={title} data-edited-card={item.entries.length}>
      <p className="edited-head">{title}</p>
      <ul className="edited-rows">
        {item.entries.map((e) => (
          <li key={e.id} className="edited-row" data-edited-entry={e.label}>
            <Icon name={e.page ? "pages" : "file"} size={14} />
            <span className="edited-label">{e.label}</span>
            <Counts words={e} />
          </li>
        ))}
      </ul>
      <button type="button" className="edited-foot" onClick={() => onChanges(item.entries.map((e) => e.id))} data-view-changes="">
        <span className="edited-view">View changes</span>
        <Counts words={wordsOf(item.entries.map((e) => ({ words: e })))} />
      </button>
    </section>
  );
}

// The transcript --------------------------------------------------------------------------------------

type Row = { kind: "line"; item: TranscriptItem } | { kind: "group"; items: ToolItem[] };

/** The transcript as turns (each starts with the person's message), with each run of tool calls (one or more) grouped. */
export function turnsOf(items: TranscriptItem[]): Row[][] {
  const turns: Row[][] = [];
  let turn: Row[] = [];
  let run: ToolItem[] = [];
  const flush = () => {
    if (run.length) turn.push({ kind: "group", items: run });
    run = [];
  };
  for (const it of items) {
    if (it.kind === "tool") {
      run.push(it);
      continue;
    }
    flush();
    if (it.kind === "user" && turn.length) {
      turns.push(turn);
      turn = [];
    }
    turn.push({ kind: "line", item: it });
  }
  flush();
  if (turn.length) turns.push(turn);
  return turns;
}

/** At a turn's end, shown on hover or focus: Copy its reply; for the latest turn, always shown, also Undo changes and when it ended. */
function ReplyActions({ text, at, onUndo }: { text?: string; at?: number; onUndo?: () => void }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    void navigator.clipboard?.writeText(text ?? "").then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1400);
      },
      () => undefined,
    );
  };
  return (
    <div className={cx("msg-actions", at !== undefined && "latest")} data-reply-actions="">
      {text !== undefined && (
        <button type="button" className="msg-action" onClick={copy} aria-label={copied ? "Copied" : "Copy reply"} data-tip={copied ? "Copied" : "Copy"} data-copy-reply="">
          <Icon name={copied ? "check" : "copy"} size={14} />
        </button>
      )}
      {onUndo && (
        <button type="button" className="msg-action" onClick={onUndo} aria-label="Undo changes" data-tip="Undo changes" data-undo-turn="">
          <Icon name="undo" size={14} />
        </button>
      )}
      {at !== undefined && (
        <time className="msg-time" dateTime={new Date(at).toISOString()}>
          {new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}
        </time>
      )}
    </div>
  );
}

function Line({ item, rt, onPill, onChanges }: { item: TranscriptItem; rt: ChatRuntime; onPill: (id: string) => void; onChanges: (ids: string[]) => void }) {
  switch (item.kind) {
    case "user":
      return (
        <div className="msg msg-user" data-msg="user">
          {item.context && (
            <div className="msg-context">
              {item.context.map((c) => (
                <span key={c} className="ctx-chip">
                  <Icon name="file" size={11} />
                  <span>{c}</span>
                </span>
              ))}
            </div>
          )}
          <p>{item.text}</p>
        </div>
      );
    case "assistant":
      return (
        <div className="msg msg-assistant" data-msg="assistant">
          <Markdown text={item.text} />
        </div>
      );
    case "tool":
      return <Steps items={[item]} rt={rt} onPill={onPill} />;
    case "edits":
      return <EditedCard item={item} onChanges={onChanges} />;
    case "notice":
      return (
        <p className={cx("msg-notice", item.tone === "error" && "error")} data-notice={item.tone ?? "info"}>
          {item.text}
        </p>
      );
  }
}

// The conversation ------------------------------------------------------------------------------------

function Transcript({ rt, onPill }: { rt: ChatRuntime; onPill: (id: string) => void }) {
  const items = rt.thread.items;
  const turns = useMemo(() => turnsOf(items), [items]);
  const running = rt.status === "running";
  const lastTurn = turns.at(-1);
  const hasRunningTool = items.some((i) => i.kind === "tool" && active(i));
  const lastRow = lastTurn?.at(-1);
  const streamingAssistant = lastRow?.kind === "line" && lastRow.item.kind === "assistant";
  // Between two tool calls the run's own line keeps working (Steps `working`); "Thinking…" is for
  // a turn with nothing to show yet, in the place the first step or the answer then takes.
  const betweenSteps = running && !hasRunningTool && lastRow?.kind === "group";
  const thinking = running && !hasRunningTool && !streamingAssistant && !betweenSteps;
  // View changes: the browser's Changes, for the entries the turn changed.
  const onChanges = (ids: string[]) => {
    rt.openTab({ id: "diff", kind: "diff", title: "Changes", entryIds: ids });
    onPill("diff");
  };
  return (
    <div className="chat-lines" aria-live="polite">
      {turns.map((turn, t) => {
        const latest = t === turns.length - 1;
        // The reply's actions come at the turn's end, once it has ended.
        const reply = latest && running ? undefined : turn.findLast((row): row is { kind: "line"; item: Extract<TranscriptItem, { kind: "assistant" }> } => row.kind === "line" && row.item.kind === "assistant");
        const turnKey = turn[0]?.kind === "line" ? turn[0].item.id : turn[0]?.items[0]?.id ?? String(t);
        return (
          <div key={turnKey} className="turn">
            {turn.map((row) => (row.kind === "group" ? <Steps key={row.items[0]!.id} items={row.items} rt={rt} onPill={onPill} working={latest && betweenSteps && row === lastRow} /> : <Line key={row.item.id} item={row.item} rt={rt} onPill={onPill} onChanges={onChanges} />))}
            {latest && thinking && (
              <p className="chat-thinking" role="status" data-thinking="">
                <span className="shimmer">Thinking…</span>
              </p>
            )}
            {(reply || (latest && rt.canUndo)) && <ReplyActions text={reply?.item.text} at={latest ? rt.thread.updatedAt : undefined} onUndo={latest && rt.canUndo ? () => void rt.undoLastTurn() : undefined} />}
          </div>
        );
      })}
    </div>
  );
}

/** Before the first message (the preview opened on a new chat): keep the space calm and blank. */
function Welcome() {
  return <div className="chat-welcome" />;
}

/** The chat's title, and its ⋯ menu: Rename (in place), Pin, Delete chat. */
function ChatTitle({ rt, site }: { rt: ChatRuntime | null; site: string }) {
  const threads = useThreads(site);
  const meta = rt ? threads.find((t) => t.id === rt.thread.id) : undefined;
  const title = meta?.title ?? rt?.thread.title ?? "New chat";
  const [menu, setMenu] = useState<DOMRect | null>(null);
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(title);
  const [doomed, setDoomed] = useState(false);
  const more = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (editing) input.current?.select();
  }, [editing]);
  const save = () => {
    setEditing(false);
    if (rt && name.trim()) renameThread(rt.thread.id, name);
  };
  return (
    <>
      {editing ? (
        <input
          ref={input}
          className="chat-title-input"
          value={name}
          aria-label="Chat name"
          maxLength={120}
          onChange={(e) => setName(e.target.value)}
          onBlur={save}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              save();
            } else if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              setEditing(false);
            }
          }}
          data-chat-rename-input=""
        />
      ) : (
        <h1 className="chat-title" data-tip={title} data-tip-overflow="" data-chat-title="">
          {meta?.pinned && <Icon name="pin" size={12} className="chat-pin" />}
          {title}
        </h1>
      )}
      {/* The title (or the rename field) at the left; ⋯ and the Canvas toggle at the far right. */}
      {!editing && <span className="chat-head-fill" />}
      {rt && meta && (
        <button ref={more} type="button" className="icon-btn chat-more" aria-label="More for this chat" aria-haspopup="menu" aria-expanded={Boolean(menu)} data-tip="More" onClick={(e) => setMenu(e.currentTarget.getBoundingClientRect())} data-chat-menu="">
          <Icon name="more" size={16} />
        </button>
      )}
      {menu && rt && meta && (
        <Popover
          anchor={{ x: menu.left, y: menu.top, w: menu.width, h: menu.height }}
          onClose={() => {
            setMenu(null);
            more.current?.focus();
          }}
          placement="bottom-end"
          className="menu"
          width={180}
          label="Chat"
        >
          <div role="menu" aria-label="Chat">
            <button
              type="button"
              role="menuitem"
              className="menu-item"
              autoFocus
              onClick={() => {
                setMenu(null);
                setName(title);
                setEditing(true);
              }}
              data-chat-rename=""
            >
              <Icon name="pen" size={16} />
              <span>Rename</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="menu-item"
              onClick={() => {
                setMenu(null);
                pinThread(rt.thread.id, !meta.pinned);
              }}
              data-chat-pin={meta.pinned ? "on" : "off"}
            >
              <Icon name="pin" size={16} />
              <span>{meta.pinned ? "Unpin" : "Pin"}</span>
            </button>
            <div className="menu-sep" role="separator" />
            <button
              type="button"
              role="menuitem"
              className="menu-item danger"
              onClick={() => {
                setMenu(null);
                setDoomed(true);
              }}
              data-chat-delete=""
            >
              <Icon name="trash" size={16} />
              <span>Delete chat</span>
            </button>
          </div>
        </Popover>
      )}
      {doomed && rt && (
        <Confirm
          title={`Delete “${title}”?`}
          action="Delete"
          onClose={() => setDoomed(false)}
          onConfirm={() => {
            deleteThread(rt.thread.id);
            setDoomed(false);
            navigate("/");
          }}
        >
          The chat is removed from this browser. Changes it made to the site stay.
        </Confirm>
      )}
    </>
  );
}

function ChatPane({
  rt,
  site,
  attachments,
  onAttachments,
  textareaRef,
  onPill,
  ask,
  canvasOpen,
  onToggleCanvas,
}: {
  rt: ChatRuntime | null;
  site: string;
  attachments: Attachment[];
  onAttachments: (fn: (list: Attachment[]) => Attachment[]) => void;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  onPill: (id: string) => void;
  /** Words the canvas puts in the composer (its "Translate" button), to read and send. */
  ask?: { text: string; n: number } | null;
  /** Whether the Canvas stands beside the chat; the toggle at the head's right hides or shows it. */
  canvasOpen?: boolean;
  onToggleCanvas?: () => void;
}) {
  const s = useStore();
  const [text, setText] = useState("");
  useEffect(() => {
    if (!ask) return;
    setText(ask.text);
    textareaRef.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ask?.n]);
  const [keyModal, setKeyModal] = useState<string | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const running = rt?.status === "running";
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isCommandMod(e) && !e.altKey && !e.shiftKey && e.key === "." && rt?.status === "running") {
        e.preventDefault();
        rt.stop();
      }
    };
    window.addEventListener("keydown", onKey);
    const offMenu = onDesktopEvent((ev) => {
      if (ev.type === "menu-action" && ev.action === "stop-agent" && rt?.status === "running") {
        rt.stop();
      }
    });
    return () => {
      window.removeEventListener("keydown", onKey);
      offMenu();
    };
  }, [rt]);
  const version = rt?.getVersion() ?? 0;
  useLayoutEffect(() => {
    const el = list.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [version]);
  const send = (prompt = text) => {
    if (!prompt.trim() || running) return;
    if (!activeConfig()) {
      setKeyModal(prompt);
      return;
    }
    setText("");
    const a = attachments;
    onAttachments(() => []);
    stick.current = true;
    if (rt) void rt.send(prompt, a);
    else startChat(site, prompt, a);
  };
  return (
    <section className="chat-pane" aria-label="Chat" data-chat-pane="">
      <header className="chat-head" data-tauri-drag-region="deep">
        <ChatTitle rt={rt} site={site} />
        {onToggleCanvas && <CanvasToggle open={Boolean(canvasOpen)} onClick={onToggleCanvas} />}
      </header>
      <div
        className="chat-scroll"
        ref={list}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
        }}
      >
        {rt && rt.thread.items.length > 0 ? <Transcript rt={rt} onPill={onPill} /> : <Welcome />}
      </div>
      <div className="chat-compose">
        <Composer
          site={site}
          value={text}
          onChange={setText}
          onSend={() => send()}
          onStop={() => rt?.stop()}
          running={running}
          autoFocus
          textareaRef={textareaRef}
          attachments={attachments}
          onAttachments={onAttachments}
          onConnect={() => setKeyModal("")}
          placeholder={rt?.thread.items.length ? "Reply…" : undefined}
        />
      </div>
      {keyModal !== null && (
        <Suspense fallback={null}>
          <KeySetupModal
            onClose={() => setKeyModal(null)}
            onSaved={() => {
              const prompt = keyModal;
              setKeyModal(null);
              if (prompt) send(prompt);
            }}
          />
        </Suspense>
      )}
    </section>
  );
}

// The split ---------------------------------------------------------------------------------------------

const SPLIT_KEY = "overtcms.studio.ai.split";
/** The chat's share at first: on a wide window the browser gets most of it, as in Claude. */
const defaultRatio = () => (typeof window !== "undefined" && window.innerWidth >= 1280 ? 36 : 42);
const clampRatio = (v: number) => Math.min(72, Math.max(28, Math.round(v)));
const readSplit = () => {
  try {
    const v = Number(localStorage.getItem(SPLIT_KEY));
    return v >= 28 && v <= 72 ? v : defaultRatio();
  } catch {
    return defaultRatio();
  }
};
const saveSplit = (v: number) => {
  try {
    localStorage.setItem(SPLIT_KEY, String(v));
  } catch {
    // Not remembered.
  }
};

function useNarrow(width = 900) {
  const [narrow, setNarrow] = useState(() => typeof window !== "undefined" && window.innerWidth < width);
  useEffect(() => {
    const on = () => setNarrow(window.innerWidth < width);
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, [width]);
  return narrow;
}

/** The thread the address names; a prompt sent from a new chat runs in it once. */
function useThread(threadId: string | null) {
  const tv = useSyncExternalStore(subscribeThreads, threadsVersion);
  const thread = useMemo(() => (threadId ? loadThread(threadId) : null), [threadId, tv]);
  useEffect(() => {
    if (!threadId || !thread) return;
    rememberChat(thread.site, threadId);
    const pending = takePending(threadId);
    if (pending) void runtimeFor(thread).send(pending.text, pending.attachments);
  }, [threadId, thread]);
  return { thread };
}

/** `/chat/:threadId`, or `/` with the preview open (no thread until the first message). */
export function ChatSplit({ threadId }: { threadId: string | null }) {
  const s = useStore();
  const { thread } = useThread(threadId);
  const rt = thread ? runtimeFor(thread) : null;
  // The same split before and after the first message, so the preview never reloads.
  useRuntime(rt);
  if (threadId && !thread)
    return (
      <div className="page-center">
        <Empty
          icon="sparkle"
          title="Chat not found"
          action={
            <a className="btn btn-primary btn-md" href="/" onClick={follow}>
              New chat
            </a>
          }
        />
      </div>
    );
  const site = thread?.site ?? s.slug;
  if (!site) return null;
  return <SplitView rt={rt} site={site} />;
}

function SplitView({ rt, site }: { rt: ChatRuntime | null; site: string }) {
  const s = useStore();
  const [ratio, setRatio] = useState(readSplit);
  const [resizing, setResizing] = useState(false);
  const [view, setView] = useState<"chat" | "browser">("chat");
  // Expand: the browser takes the whole width, the chat steps aside (the button again, or Esc).
  const [expanded, setExpanded] = useState(false);
  // Closing the last (default) Canvas tab collapses the Canvas pane; clicking Canvas, a pill, ⌘K, ⇧⌘B or a tool opens it again.
  const [canvasClosed, setCanvasClosed] = useState(false);
  useEffect(() => {
    setCanvasClosed(false);
  }, [rt?.thread.id, site]);
  useEffect(() => {
    return onDesktopEvent((ev) => {
      if (ev.type === "menu-action" && ev.action === "toggle-preview") {
        setCanvasClosed((c) => !c);
      }
    });
  }, []);
  const focusSeq = rt?.focus?.seq ?? 0;
  const lastFocusSeq = useRef(focusSeq);
  useEffect(() => {
    if (focusSeq > lastFocusSeq.current) setCanvasClosed(false);
    lastFocusSeq.current = focusSeq;
  }, [focusSeq]);
  const currentViewKey = viewKey(s.ui.view);
  const lastViewKey = useRef(currentViewKey);
  useEffect(() => {
    if (currentViewKey !== lastViewKey.current) {
      lastViewKey.current = currentViewKey;
      setCanvasClosed(false);
    }
  }, [currentViewKey]);
  useEffect(() => {
    if (!expanded) return;
    const off = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && !document.querySelector(".popover, .modal, [data-point-hint]")) setExpanded(false);
    };
    window.addEventListener("keydown", off);
    return () => window.removeEventListener("keydown", off);
  }, [expanded]);
  // Media's "Use in chat" may have handed this composer a file.
  const [attachments, setAttachments] = useState<Attachment[]>(() => takeAttachments(site));
  const prompt = useRef<HTMLTextAreaElement>(null);
  const narrow = useNarrow();
  const box = useRef<HTMLDivElement>(null);
  // The thread's site is the active one (UI + desktop server in lockstep, N2).
  useEffect(() => {
    if (s.slug !== site || (!s.ready && !s.loadError)) void switchSite(site, { keepRoute: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [site]);
  // A chat that last looked at a page opens on it.
  useEffect(() => {
    const tab = rt?.thread.tabs.find((t) => t.id === rt.thread.activeTab);
    if (tab?.kind === "preview" && s.ready && s.slug === site) s.setUi({ view: tab.view });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rt?.thread.id, s.ready && s.slug === site]);

  const onDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    const el = box.current;
    if (!el) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    setResizing(true);
    const r = el.getBoundingClientRect();
    let last = ratio;
    const move = (ev: PointerEvent) => {
      last = clampRatio(((ev.clientX - r.left) / r.width) * 100);
      setRatio(last);
    };
    const up = (ev: PointerEvent) => {
      move(ev);
      setResizing(false);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      saveSplit(last);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  const onKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const next = e.key === "ArrowLeft" ? ratio - 2 : e.key === "ArrowRight" ? ratio + 2 : e.key === "Home" ? 28 : e.key === "End" ? 72 : e.key === "Enter" ? defaultRatio() : null;
    if (next === null) return;
    e.preventDefault();
    const v = clampRatio(next);
    setRatio(v);
    saveSplit(v);
  };
  // A pill in the chat shows its page on the canvas (and, in a narrow window, the canvas itself).
  const onPill = (id: string) => {
    setCanvasClosed(false);
    rt?.focusTab(id);
    if (narrow) setView("browser");
  };
  // Point to ask: the picked part of the page joins the prompt's context, and the prompt takes the focus.
  const onPoint = (a: Attachment) => {
    setAttachments((list) => withAttachment(list, a));
    setExpanded(false);
    if (narrow) setView("chat");
    // After the chip renders (and, when narrow, the chat shows again); the click left focus in the page.
    const focusComposer = () => {
      window.focus();
      prompt.current?.focus();
    };
    requestAnimationFrame(focusComposer);
    setTimeout(focusComposer, 60);
  };
  // The browser's "Translate": its words go into the composer, the same way, for the person to send.
  const [ask, setAsk] = useState<{ text: string; n: number } | null>(null);
  const onAsk = (text: string) => {
    setAsk((a) => ({ text, n: (a?.n ?? 0) + 1 }));
    setExpanded(false);
    if (narrow) setView("chat");
  };
  const drafts = s.ready && s.slug === site ? s.pending.length : 0;
  // Away from a chat (the preview opened on a new one), closing the Canvas goes back to the new chat.
  const closeCanvas = () => {
    if (rt) {
      setCanvasClosed(true);
      setExpanded(false);
    } else {
      s.setUi({ preview: false });
    }
  };
  // The shell folds the sidebar away while chat and Canvas share a tight window (App.tsx).
  useEffect(() => {
    setSplitOpen(!canvasClosed);
    return () => setSplitOpen(false);
  }, [canvasClosed]);
  return (
    <div
      className={cx("workspace-split", resizing && "resizing", narrow && "narrow", narrow && !canvasClosed && `show-${view}`, !narrow && expanded && !canvasClosed && "expanded", canvasClosed && "canvas-closed")}
      ref={box}
      style={narrow || expanded || canvasClosed ? undefined : { gridTemplateColumns: `minmax(min(340px, 42%), ${ratio}fr) 1px minmax(min(420px, 58%), ${100 - ratio}fr)` }}
      data-chat={rt?.thread.id ?? ""}
      data-chat-status={rt?.status ?? "idle"}
    >
      {narrow && !canvasClosed && (
        <div className="split-switch">
          <Segmented<"chat" | "browser">
            value={view}
            onChange={setView}
            label="Show"
            options={[
              { value: "chat", label: "Chat" },
              { value: "browser", label: drafts ? `Canvas · ${drafts}` : "Canvas" },
            ]}
          />
        </div>
      )}
      <ChatPane
        rt={rt}
        site={site}
        attachments={attachments}
        onAttachments={setAttachments}
        textareaRef={prompt}
        onPill={onPill}
        ask={ask}
        canvasOpen={!canvasClosed}
        // In a narrow window Chat | Canvas above the chat switches between them; the toggle only brings a closed Canvas back.
        onToggleCanvas={canvasClosed ? () => setCanvasClosed(false) : narrow ? undefined : closeCanvas}
      />
      {!narrow && !canvasClosed && (
        <div
          className="split-handle"
          role="separator"
          tabIndex={0}
          aria-orientation="vertical"
          aria-label="Resize the chat and the preview"
          aria-valuemin={28}
          aria-valuemax={72}
          aria-valuenow={ratio}
          onPointerDown={onDrag}
          onKeyDown={onKey}
          onDoubleClick={() => {
            setRatio(defaultRatio());
            saveSplit(defaultRatio());
          }}
          data-split-handle=""
        />
      )}
      {!canvasClosed && (
        <PreviewBrowser
          rt={rt}
          site={site}
          onPoint={onPoint}
          onAsk={onAsk}
          expanded={!narrow && expanded}
          onExpand={narrow ? undefined : () => setExpanded((x) => !x)}
          onReveal={() => narrow && setView("browser")}
          onClose={closeCanvas}
        />
      )}
    </div>
  );
}
