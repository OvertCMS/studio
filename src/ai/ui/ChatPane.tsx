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
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { onDesktopEvent, onOpenCanvas } from "../../desktop/browser";
import { isDesktop } from "../../desktop/desktop";
import { isCommandMod } from "../../lib/shortcuts";
import { pageOf, viewKey } from "../../lib/routes";
import { store, useStore, type Store } from "../../lib/store";
import { Confirm, OneTimeSecret } from "../../pages/settings/kit";
import { follow, navigate } from "../../router";
import { openPublish } from "../../shell/openPublish";
import { setSplitOpen } from "../../shell/split";
import { switchSite } from "../../shell/site";
import { CodeViewer } from "../../ui/CodeViewer";
import { Button, Empty, Popover, Segmented, cx, useCopied } from "../../ui/controls";
import { Icon } from "../../ui/Icon";
import { clearDraft, createDraftSaver, loadDraft, type DraftSaver } from "../drafts";
import { useAgents } from "../agents";
import { activeConfig } from "../keys";
import { fetchMediaAsToolImage } from "../providers/images";
import { rememberChat, takeAttachments, takePending } from "../pending";
import { loadThread, runtimeFor, type ChatRuntime } from "../runtime";
import { chatsReady, deleteThread, pinThread, renameThread, subscribeThreads, threadsVersion, useThreads } from "../threads";
import { activeLabel, editedTitle, formatWorkedDuration, stepLabel, wordsOf, workedLabel, type Words } from "../steps";
import type { ArtifactTab, Attachment, HandoffCard, QueuedPrompt, TranscriptItem, UserMediaAttachment } from "../types";
import { Composer, withAttachment } from "./Composer";
import { ComposerBanners } from "./ComposerBanners";
import { heldSendState, joinDraft, type HeldSend } from "./composerText";
import { ImageAnnotatorModal } from "./ImageAnnotatorModal";
import { ImageLightbox } from "./ImageLightbox";
import { Markdown } from "./Markdown";
import { PreviewBrowser } from "./PreviewBrowser";
import { SelectionQuoteBar } from "./SelectionQuoteBar";
import { useRuntime } from "./useRuntime";
import { CanvasToggle, startChat } from "./WorkspaceView";
import "../../styles/browser.css";

const KeySetupModal = lazy(() => import("./KeySetupModal").then((m) => ({ default: m.KeySetupModal })));

type ToolItem = Extract<TranscriptItem, { kind: "tool" }>;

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
        <Button size="sm" kind="outline" className="step-show" onClick={() => onPill(tab.id)} title={show.title} data-tool-pill={tab.id} data-pill-path={show.page ? routePath(s, tab) : undefined}>
          {show.text}
        </Button>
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
function StepRow({ item, rt, onPill, found = false }: { item: ToolItem; rt: ChatRuntime; onPill: (id: string) => void; /** Find in chat stands on this step. */ found?: boolean }) {
  const [toggled, setOpen] = useState(false);
  const open = toggled || found;
  const where = stepWhere(item);
  return (
    <div className={cx("step", item.status, open && "open", found && "find-hit-active")} data-find-item={item.id} data-tool={item.name} data-tool-status={item.status}>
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

function formatAgentList(names: string[]): string {
  if (names.length === 0) return "";
  if (names.length === 1) return names[0]!;
  if (names.length === 2) return `${names[0]} or ${names[1]}`;
  return `${names.slice(0, -1).join(", ")}, or ${names.at(-1)}`;
}

/** Calm, predictable Handoff Card for full-stack requests that Studio intentionally does not fake. */
export function HandoffCardView({
  handoff,
  onBuildMarketing,
}: {
  handoff: HandoffCard;
  onBuildMarketing: (prompt: string) => void;
}) {
  const [copied, copy] = useCopied();
  const { agents } = useAgents();
  const detectedNames = useMemo(
    () => agents.filter((a) => a.installed || a.appInstalled).map((a) => a.name),
    [agents],
  );
  const agentGuidance =
    detectedNames.length > 0
      ? `Paste this prompt into ${formatAgentList(detectedNames)} on this computer to build the full-stack app.`
      : handoff.recommendedPlatform
        ? `Copy this prompt into a full-stack coding tool or ${handoff.recommendedPlatform} to build the app backend.`
        : "Copy this prompt into a full-stack coding tool to build the app backend.";

  return (
    <section className="handoff-card" aria-label={handoff.headline} data-handoff-card="">
      <div className="handoff-head">
        <h3 className="handoff-title">{handoff.headline}</h3>
      </div>
      <p className="handoff-summary">{handoff.summary}</p>
      <p className="handoff-agent-note" data-handoff-agents="">
        {agentGuidance}
      </p>
      {detectedNames.length > 0 && handoff.recommendedPlatform && (
        <p className="handoff-platform">Suggested stack: {handoff.recommendedPlatform}</p>
      )}
      <textarea
        className="handoff-prompt"
        readOnly
        value={handoff.handoffPrompt}
        rows={5}
        aria-label="Prompt for full-stack app"
        onFocus={(e) => e.currentTarget.select()}
        data-handoff-prompt=""
      />
      <div className="handoff-actions">
        <Button kind="primary" size="md" icon={copied ? "check" : "copy"} onClick={() => copy(handoff.handoffPrompt)} data-handoff-copy="">
          {copied ? "Copied" : "Copy prompt"}
        </Button>
        <Button kind="outline" size="md" onClick={() => onBuildMarketing(handoff.marketingPrompt)} data-handoff-marketing="">
          Build the marketing site here
        </Button>
      </div>
    </section>
  );
}

/**
 * A run of consecutive tool calls as one muted line: the step at work while it runs (closed, with
 * a shimmer), then the summary of its receipts and the words it changed ("Read Home, updated Home
 * +4 −1 ›"). Open, the steps are rows of a quiet card; one step alone opens straight to its detail.
 * Approval cards and one-time secrets stay under the line, always in view; a failed run opens.
 */
function Steps({ items, rt, onPill, onBuildMarketing, working = false, forceOpen = false, activeMatchId = null }: { items: ToolItem[]; rt: ChatRuntime; onPill: (id: string) => void; onBuildMarketing: (prompt: string) => void; working?: boolean; forceOpen?: boolean; activeMatchId?: string | null }) {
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
  const open = forceOpen || (manual ?? (!running && failed));
  const one = items.length === 1 ? items[0]! : null;
  const elapsed = busy && runStart !== null ? formatWorkedDuration(Math.max(1000, now - runStart)) : null;
  const activeText = (running && activeLabel(items)) || "Working…";
  const label = busy ? activeText : workedLabel(items);
  const words = wordsOf(items.filter((i) => i.status === "done"));
  const receipts = !busy ? items.filter((i) => i.status === "done" && RECEIPT_TOOLS.has(i.name)) : [];
  const secrets = items.flatMap((i) => {
    const secret = rt.secrets.get(i.id);
    return secret ? [{ id: i.id, ...secret }] : [];
  });
  const handoffs = items.flatMap((i) => (i.handoff ? [{ id: i.id, handoff: i.handoff }] : []));
  const oneAttrs = one ? { "data-tool": one.name, "data-tool-status": one.status } : {};
  return (
    <div className={cx("steps", open && "open", busy && "running", one && "one", one?.status === "error" && "error", one && one.id === activeMatchId && "find-hit-active")} data-find-item={one?.id} data-tool-group={items.length} data-tool-group-state={running ? "running" : working ? "working" : "done"} {...oneAttrs}>
      <button type="button" className="steps-line" aria-expanded={open} onClick={() => setManual(!open)} data-tool-group-toggle="" {...(one ? { "data-tool-toggle": "" } : {})}>
        <span className={cx("steps-text", busy && "shimmer")}>{label}</span>
        {elapsed && <span className="steps-time num">{elapsed}</span>}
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
      {secrets.map((x) => (
        <OneTimeSecret key={x.id} label={x.label} value={x.value} />
      ))}
      {handoffs.map((h) => (
        <HandoffCardView key={h.id} handoff={h.handoff} onBuildMarketing={onBuildMarketing} />
      ))}
      {one ? (
        open && <StepDetail item={one} rt={rt} onPill={onPill} />
      ) : (
        <div className="steps-card" hidden={!open} data-steps-card="">
          {items.map((i) => (
            <StepRow key={i.id} item={i} rt={rt} onPill={onPill} found={i.id === activeMatchId} />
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
      <div className="edited-foot">
        {item.entries.length > 1 && <Counts words={wordsOf(item.entries.map((e) => ({ words: e })))} />}
        <Button kind="outline" onClick={() => onChanges(item.entries.map((e) => e.id))} data-view-changes="">
          View changes
        </Button>
      </div>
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

/** At a turn's end, shown on hover or focus: Copy, Branch chat; for the latest turn, also Undo changes and when it ended. */
function ReplyActions({
  text,
  at,
  onUndo,
  onBranch,
}: {
  text?: string;
  at?: number;
  onUndo?: () => void;
  onBranch?: () => void;
}) {
  const [copied, copy] = useCopied();
  return (
    <div className={cx("msg-actions", at !== undefined && "latest")} data-reply-actions="">
      {text !== undefined && (
        <button type="button" className="msg-action" onClick={() => copy(text)} aria-label={copied ? "Copied" : "Copy reply"} data-tip={copied ? "Copied" : "Copy"} data-copy-reply="">
          <Icon name={copied ? "check" : "copy"} size={14} />
        </button>
      )}
      {onBranch && (
        <button type="button" className="msg-action" onClick={onBranch} aria-label="Branch chat from here" data-tip="Branch chat" data-branch-chat="">
          <Icon name="branch" size={14} />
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

const FOLD_USER_CHARS = 520;

function UserMessageBubble({
  item,
  canEdit,
  forceExpanded,
  onEdit,
  onOpenImage,
}: {
  item: Extract<TranscriptItem, { kind: "user" }>;
  canEdit: boolean;
  forceExpanded: boolean;
  onEdit?: () => void;
  onOpenImage?: (images: UserMediaAttachment[], idx: number) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const long = item.text.length > FOLD_USER_CHARS || item.text.split("\n").length > 8;
  const open = expanded || forceExpanded || !long;
  const images = item.images ?? [];
  const nonImgContext = (item.context ?? []).filter((c) => !images.some((im) => im.label === c));
  return (
    <div className="msg msg-user" data-msg="user" data-find-item={item.id}>
      {images.length > 0 && (
        <div className={cx("user-media-grid", images.length === 1 && "single")} data-user-media="">
          {images.map((im, idx) => (
            <button
              key={`${im.url}:${idx}`}
              type="button"
              className="user-media-tile"
              onClick={() => onOpenImage?.(images, idx)}
              aria-label={`View ${im.label}`}
            >
              <img src={im.url} alt={im.label} loading="lazy" />
            </button>
          ))}
        </div>
      )}
      {nonImgContext.length > 0 && (
        <div className="msg-context">
          {nonImgContext.map((c) => (
            <span key={c} className="ctx-chip">
              <Icon name="file" size={11} />
              <span>{c}</span>
            </span>
          ))}
        </div>
      )}
      <div className={cx("user-msg-body", !open && "folded")}>
        <p>{item.text}</p>
      </div>
      <div className="user-msg-foot">
        {long && !forceExpanded && (
          <button type="button" className="user-fold-btn" onClick={() => setExpanded((v) => !v)}>
            {expanded ? "Show less" : "Show full message"}
          </button>
        )}
        {canEdit && onEdit && (
          <button type="button" className="user-edit-btn" onClick={onEdit} aria-label="Edit from here" data-tip="Edit from here" data-edit-turn={item.id}>
            <Icon name="pen" size={12} />
            <span>Edit</span>
          </button>
        )}
      </div>
    </div>
  );
}

function Line({
  item,
  rt,
  onPill,
  onChanges,
  onBuildMarketing,
  findQuery,
  canEdit,
  onEditTurn,
  onOpenImage,
}: {
  item: TranscriptItem;
  rt: ChatRuntime;
  onPill: (id: string) => void;
  onChanges: (ids: string[]) => void;
  onBuildMarketing: (prompt: string) => void;
  findQuery: string;
  canEdit: boolean;
  onEditTurn?: (item: Extract<TranscriptItem, { kind: "user" }>) => void;
  onOpenImage?: (images: UserMediaAttachment[], idx: number) => void;
}) {
  const q = findQuery.trim().toLowerCase();
  switch (item.kind) {
    case "user":
      return (
        <UserMessageBubble
          item={item}
          canEdit={canEdit}
          forceExpanded={Boolean(q && item.text.toLowerCase().includes(q))}
          onEdit={onEditTurn ? () => onEditTurn(item) : undefined}
          onOpenImage={onOpenImage}
        />
      );
    case "assistant":
      return (
        <div className="msg msg-assistant" data-msg="assistant" data-find-item={item.id}>
          <Markdown text={item.text} />
          {item.handoff && <HandoffCardView handoff={item.handoff} onBuildMarketing={onBuildMarketing} />}
        </div>
      );
    case "divider":
      return (
        <div className="chat-divider" role="separator" data-fresh-divider="">
          <span>{item.label}</span>
        </div>
      );
    case "tool":
      return (
        <Steps
          items={[item]}
          rt={rt}
          onPill={onPill}
          onBuildMarketing={onBuildMarketing}
          forceOpen={Boolean(q && `${item.label} ${item.output ?? ""}`.toLowerCase().includes(q))}
        />
      );
    case "edits":
      return <EditedCard item={item} onChanges={onChanges} />;
    case "diff":
      return null;
    case "notice":
      return (
        <p className={cx("msg-notice", item.tone === "error" && "error")} data-notice={item.tone ?? "info"}>
          {item.text}
        </p>
      );
  }
}

// The conversation ------------------------------------------------------------------------------------

function Transcript({
  rt,
  onPill,
  onBuildMarketing,
  findQuery,
  activeMatchId,
  onEditTurn,
  onBranchTurn,
  onOpenImage,
}: {
  rt: ChatRuntime;
  onPill: (id: string) => void;
  onBuildMarketing: (prompt: string) => void;
  findQuery: string;
  activeMatchId: string | null;
  onEditTurn: (item: Extract<TranscriptItem, { kind: "user" }>) => void;
  onBranchTurn: (endItemId: string) => void;
  onOpenImage: (images: UserMediaAttachment[], idx: number) => void;
}) {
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
  const q = findQuery.trim().toLowerCase();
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
        const turnLastItemId = (() => {
          const last = turn.at(-1);
          if (!last) return turnKey;
          return last.kind === "line" ? last.item.id : last.items.at(-1)?.id ?? turnKey;
        })();
        return (
          <div key={turnKey} className="turn" data-turn-anchor={turnKey}>
            {turn.map((row) =>
              row.kind === "group" ? (
                <Steps
                  key={row.items[0]!.id}
                  items={row.items}
                  rt={rt}
                  onPill={onPill}
                  onBuildMarketing={onBuildMarketing}
                  working={latest && betweenSteps && row === lastRow}
                  activeMatchId={activeMatchId}
                  forceOpen={Boolean(q && row.items.some((it) => `${it.label} ${it.output ?? ""}`.toLowerCase().includes(q)))}
                />
              ) : (
                <div key={row.item.id} className={cx(activeMatchId === row.item.id && "find-hit-active")}>
                  <Line
                    item={row.item}
                    rt={rt}
                    onPill={onPill}
                    onChanges={onChanges}
                    onBuildMarketing={onBuildMarketing}
                    findQuery={findQuery}
                    canEdit={!running}
                    onEditTurn={onEditTurn}
                    onOpenImage={onOpenImage}
                  />
                </div>
              ),
            )}
            {latest && thinking && (
              <p className="chat-thinking" role="status" data-thinking="">
                <span className="shimmer">Thinking…</span>
              </p>
            )}
            {(reply || (latest && rt.canUndo)) && (
              <ReplyActions
                text={reply?.item.text}
                at={latest ? rt.thread.updatedAt : undefined}
                onBranch={!running && reply ? () => onBranchTurn(turnLastItemId) : undefined}
                onUndo={latest && rt.canUndo ? () => void rt.undoLastTurn() : undefined}
              />
            )}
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
        <button ref={more} type="button" className="icon-btn chat-more" aria-label="More for this chat" aria-haspopup="menu" aria-expanded={Boolean(menu)} data-tip="More" onClick={(e) => setMenu(menu ? null : e.currentTarget.getBoundingClientRect())} data-chat-menu="">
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
          within={more}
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
            <button
              type="button"
              role="menuitem"
              className="menu-item"
              onClick={() => {
                setMenu(null);
                void rt.regenerateTitle().then((ok) => {
                  if (!ok) store.toast(activeConfig() ? "The title could not be regenerated." : "Connect an AI provider to regenerate chat titles.", "info");
                });
              }}
              data-chat-retitle=""
            >
              <Icon name="sparkle" size={16} />
              <span>Regenerate title</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="menu-item"
              disabled={rt.status === "running"}
              onClick={() => {
                setMenu(null);
                rt.startFreshContext();
              }}
              data-chat-fresh=""
            >
              <Icon name="refresh" size={16} />
              <span>Start fresh context</span>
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
          action="Delete chat"
          onClose={() => setDoomed(false)}
          onConfirm={() => {
            deleteThread(rt.thread.id);
            setDoomed(false);
            navigate("/");
          }}
        >
          The chat is removed from this {isDesktop() ? "computer" : "browser"}. Changes it made to the site stay.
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
  useStore(); // drawn again when the store changes
  const threadKey = rt?.thread.id ?? "new";
  const [text, setText] = useState(() => loadDraft(site, threadKey).text);
  const nextDraftKey = `${site}:${threadKey}`;
  const [loadedDraftKey, setLoadedDraftKey] = useState(nextDraftKey);
  const saver = useRef<DraftSaver | null>(null);
  if (!saver.current) saver.current = createDraftSaver();
  const switchingDraftKey = loadedDraftKey !== nextDraftKey;
  useEffect(() => () => saver.current?.flush(), [site, threadKey]);
  useEffect(() => {
    if (!switchingDraftKey) return;
    setLoadedDraftKey(nextDraftKey);
    const saved = loadDraft(site, threadKey);
    setText(saved.text);
    onAttachments(() => saved.attachments);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [site, threadKey, switchingDraftKey]);
  useEffect(() => {
    if (switchingDraftKey) return;
    saver.current!.schedule(site, threadKey, text, attachments);
  }, [site, threadKey, text, attachments, switchingDraftKey]);
  useEffect(() => {
    if (!ask) return;
    setText((draft) => joinDraft(draft, ask.text));
    textareaRef.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ask?.n]);
  const [keyModal, setKeyModal] = useState<string | null>(null);
  const [lastTypedAt, setLastTypedAt] = useState(0);
  const [heldSend, setHeldSend] = useState<HeldSend>({ count: 0, cancel: () => undefined });
  const onHeldSendChange = useCallback((count: number, cancel: () => void) => setHeldSend((prev) => heldSendState(prev, count, cancel)), []);
  const [showScrollEnd, setShowScrollEnd] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findIdx, setFindIdx] = useState(0);
  const [lightbox, setLightbox] = useState<{ images: UserMediaAttachment[]; index: number } | null>(null);
  const [annotateFromLightbox, setAnnotateFromLightbox] = useState<UserMediaAttachment | null>(null);
  const [rewindAsk, setRewindAsk] = useState<Extract<TranscriptItem, { kind: "user" }> | null>(null);
  const [hoverTurn, setHoverTurn] = useState<{ id: string; text: string; top: number } | null>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const scrollPillTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const running = rt?.status === "running";

  const promptHistory = useMemo(() => {
    const out: string[] = [];
    for (const it of rt?.thread.items ?? []) {
      if (it.kind === "user" && it.text.trim() && out.at(-1) !== it.text.trim()) {
        out.push(it.text.trim());
      }
    }
    return out;
  }, [rt?.thread.items]);

  const userTurns = useMemo(
    () => (rt?.thread.items ?? []).filter((it): it is Extract<TranscriptItem, { kind: "user" }> => it.kind === "user"),
    [rt?.thread.items],
  );

  // In-chat search matches across user messages, assistant replies, and tool outputs.
  const findMatches = useMemo(() => {
    const q = findQuery.trim().toLowerCase();
    if (!findOpen || !q || !rt) return [];
    const hits: string[] = [];
    for (const it of rt.thread.items) {
      if ((it.kind === "user" || it.kind === "assistant") && it.text.toLowerCase().includes(q)) {
        hits.push(it.id);
      } else if (it.kind === "tool" && `${it.label} ${it.output ?? ""}`.toLowerCase().includes(q)) {
        hits.push(it.id);
      }
    }
    return hits;
  }, [findOpen, findQuery, rt, rt?.thread.items]);

  const activeMatchId = findMatches.length > 0 ? (findMatches[Math.min(findIdx, findMatches.length - 1)] ?? null) : null;
  useEffect(() => setFindIdx(0), [findQuery]);
  useEffect(() => {
    if (!activeMatchId || !list.current) return;
    const safeId = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(activeMatchId) : activeMatchId.replace(/["\\]/g, "\\$&");
    const node = list.current.querySelector(`[data-find-item="${safeId}"]`);
    node?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [activeMatchId, findIdx]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isCommandMod(e) && !e.altKey && !e.shiftKey && e.key === "." && rt?.status === "running") {
        e.preventDefault();
        rt.stop();
      } else if (isCommandMod(e) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "f" && rt && rt.thread.items.length > 0) {
        e.preventDefault();
        setFindOpen(true);
        setTimeout(() => findInputRef.current?.select(), 20);
      }
    };
    window.addEventListener("keydown", onKey);
    const offMenu = onDesktopEvent((ev) => {
      if (ev.type === "menu-action" && ev.action === "stop-agent" && rt?.status === "running") {
        rt.stop();
      } else if (ev.type === "resource-warning") {
        store.toast(ev.message, "info");
      }
    });
    return () => {
      window.removeEventListener("keydown", onKey);
      offMenu();
      if (scrollPillTimer.current) clearTimeout(scrollPillTimer.current);
    };
  }, [rt]);
  const version = rt?.getVersion() ?? 0;
  const syncScrollPill = useCallback((el: HTMLDivElement | null) => {
    if (!el) return;
    const overflow = el.scrollHeight - el.clientHeight;
    const dist = overflow - el.scrollTop;
    const canScroll = overflow > 80;
    const away = canScroll && dist > 80;
    if (!away) {
      if (scrollPillTimer.current) {
        clearTimeout(scrollPillTimer.current);
        scrollPillTimer.current = null;
      }
      if (!canScroll) stick.current = true;
      setShowScrollEnd(false);
    }
  }, []);
  useEffect(() => {
    stick.current = true;
    if (scrollPillTimer.current) {
      clearTimeout(scrollPillTimer.current);
      scrollPillTimer.current = null;
    }
    setShowScrollEnd(false);
  }, [threadKey]);
  useEffect(() => {
    const el = list.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => syncScrollPill(el));
    ro.observe(el);
    return () => ro.disconnect();
  }, [syncScrollPill]);
  useLayoutEffect(() => {
    const el = list.current;
    if (!el) return;
    if (stick.current) el.scrollTop = el.scrollHeight;
    syncScrollPill(el);
  }, [version, threadKey, syncScrollPill]);
  const consumeComposer = (prompt = text) => {
    setText("");
    saver.current?.cancel();
    clearDraft(site, threadKey);
    const a = attachments;
    onAttachments(() => []);
    return { prompt: prompt.trim(), a };
  };
  const send = (prompt = text) => {
    if (!prompt.trim() || running) return;
    if (!activeConfig()) {
      setKeyModal(prompt);
      return;
    }
    const { prompt: clean, a } = consumeComposer(prompt);
    stick.current = true;
    setShowScrollEnd(false);
    if (rt) void rt.send(clean, a);
    else startChat(site, clean, a);
  };
  const sendMarketingPrompt = (prompt: string) => {
    const clean = prompt.trim();
    if (!clean) return;
    if (!activeConfig()) {
      setKeyModal(clean);
      return;
    }
    stick.current = true;
    setShowScrollEnd(false);
    if (rt) {
      if (rt.status === "running") rt.queuePrompt(clean, []);
      else void rt.send(clean, []);
    } else {
      startChat(site, clean, []);
    }
  };
  const queue = () => {
    if (!text.trim() || !rt) return;
    const { prompt: clean, a } = consumeComposer();
    rt.queuePrompt(clean, a);
  };
  const steer = () => {
    if (!text.trim() || !rt) return;
    const { prompt: clean, a } = consumeComposer();
    stick.current = true;
    rt.steerNow(clean, a);
  };
  /** Puts a message back in the composer, with what it had attached, beside anything already there. */
  const putBack = (words: string, attached: Attachment[]) => {
    setText((draft) => joinDraft(words, draft));
    onAttachments((cur) => cur.reduce(withAttachment, attached));
    textareaRef.current?.focus();
  };
  const onEditQueued = (q: QueuedPrompt) => putBack(q.text, q.attachments);
  const rewind = (item: Extract<TranscriptItem, { kind: "user" }>, files: boolean) => {
    void rt?.rewindToTurn(item.id, files).then((res) => {
      if (res) putBack(res.text, res.attachments);
    });
  };
  const onQuote = (snippet: string) => {
    setText((prev) => (prev.trim() ? `${prev.trimEnd()}\n\n${snippet}` : snippet));
    textareaRef.current?.focus();
  };
  const handleEditTurn = (item: Extract<TranscriptItem, { kind: "user" }>) => {
    if (!rt || running) return;
    if (rt.checkpointAt(item.id)) setRewindAsk(item);
    else rewind(item, false);
  };
  const handleBranchTurn = (endItemId: string) => {
    if (!rt || running) return;
    const copyId = rt.branchFromTurn(endItemId);
    navigate(`/chat/${encodeURIComponent(copyId)}`);
  };
  const scrollToEnd = () => {
    const el = list.current;
    if (!el) return;
    stick.current = true;
    setShowScrollEnd(false);
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  };

  return (
    <section className="chat-pane" aria-label="Chat" data-chat-pane="">
      <header className="chat-head" data-tauri-drag-region="deep">
        <ChatTitle rt={rt} site={site} />
        {onToggleCanvas && <CanvasToggle open={Boolean(canvasOpen)} onClick={onToggleCanvas} />}
      </header>
      {findOpen && (
        <div className="chat-find-bar" role="search" aria-label="Find in chat" data-chat-find="">
          <Icon name="search" size={13} />
          <input
            ref={findInputRef}
            type="text"
            className="chat-find-input"
            placeholder="Find in chat…"
            value={findQuery}
            onChange={(e) => setFindQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                setFindOpen(false);
                setFindQuery("");
              } else if (e.key === "Enter" && findMatches.length > 0) {
                e.preventDefault();
                setFindIdx((i) => (e.shiftKey ? (i - 1 + findMatches.length) % findMatches.length : (i + 1) % findMatches.length));
              }
            }}
          />
          {findQuery.trim() && (
            <span className="chat-find-count num">
              {findMatches.length ? `${Math.min(findIdx + 1, findMatches.length)}/${findMatches.length}` : "0/0"}
            </span>
          )}
          <button
            type="button"
            className="chat-find-btn"
            disabled={!findMatches.length}
            aria-label="Previous match"
            onClick={() => setFindIdx((i) => (i - 1 + findMatches.length) % findMatches.length)}
          >
            <Icon name="chevron-up" size={13} />
          </button>
          <button
            type="button"
            className="chat-find-btn"
            disabled={!findMatches.length}
            aria-label="Next match"
            onClick={() => setFindIdx((i) => (i + 1) % findMatches.length)}
          >
            <Icon name="chevron-down" size={13} />
          </button>
          <button
            type="button"
            className="chat-find-btn"
            aria-label="Close find"
            onClick={() => {
              setFindOpen(false);
              setFindQuery("");
            }}
          >
            <Icon name="x" size={13} />
          </button>
        </div>
      )}
      <div className="chat-stage-wrap">
        <div
          className="chat-scroll"
          ref={list}
          onScroll={(e) => {
            const el = e.currentTarget;
            const overflow = el.scrollHeight - el.clientHeight;
            const dist = overflow - el.scrollTop;
            const canScroll = overflow > 80;
            stick.current = !canScroll || dist < 48;
            if (!canScroll || dist < 80) {
              if (scrollPillTimer.current) {
                clearTimeout(scrollPillTimer.current);
                scrollPillTimer.current = null;
              }
              setShowScrollEnd(false);
            } else if (!showScrollEnd && !scrollPillTimer.current) {
              scrollPillTimer.current = setTimeout(() => {
                scrollPillTimer.current = null;
                const cur = list.current;
                if (!cur) return;
                const curOverflow = cur.scrollHeight - cur.clientHeight;
                if (curOverflow > 80 && curOverflow - cur.scrollTop >= 80) setShowScrollEnd(true);
              }, 150);
            }
          }}
        >
          {rt && rt.thread.items.length > 0 ? (
            <Transcript
              rt={rt}
              onPill={onPill}
              onBuildMarketing={sendMarketingPrompt}
              findQuery={findOpen ? findQuery : ""}
              activeMatchId={activeMatchId}
              onEditTurn={handleEditTurn}
              onBranchTurn={handleBranchTurn}
              onOpenImage={(images, index) => setLightbox({ images, index })}
            />
          ) : (
            <Welcome />
          )}
        </div>
        {userTurns.length >= 6 && (
          <nav className="chat-minimap" aria-label="Chat turns" onMouseLeave={() => setHoverTurn(null)}>
            {userTurns.map((u, idx) => (
              <button
                key={u.id}
                type="button"
                className="chat-minimap-tick"
                aria-label={`Jump to turn ${idx + 1}`}
                onMouseEnter={(e) => {
                  setHoverTurn({ id: u.id, text: u.text.slice(0, 120), top: e.currentTarget.offsetTop });
                }}
                onClick={() => {
                  const node = list.current?.querySelector(`[data-turn-anchor="${CSS.escape(u.id)}"]`);
                  node?.scrollIntoView({ behavior: "smooth", block: "start" });
                }}
              />
            ))}
            {hoverTurn && (
              <div className="chat-minimap-pop" style={{ top: `${hoverTurn.top}px` }}>
                {hoverTurn.text}
              </div>
            )}
          </nav>
        )}
        {showScrollEnd && (
          <button type="button" className="scroll-end-pill" onClick={scrollToEnd} data-scroll-end="">
            <Icon name="arrow-down" size={13} />
            <span>Scroll to end</span>
          </button>
        )}
      </div>
      <SelectionQuoteBar
        containerRef={list}
        onQuote={onQuote}
        onSendComment={(snippet) => {
          if (running && rt) rt.queuePrompt(snippet);
          else send(snippet);
        }}
      />
      <div className="chat-compose">
        <ComposerBanners
          rt={rt}
          onEditQueued={onEditQueued}
          lastTypedAt={lastTypedAt}
          heldSendCount={heldSend.count}
          onCancelHeldSend={heldSend.cancel}
        />
        <Composer
          key={`${site}:${threadKey}`}
          site={site}
          chatKey={threadKey}
          value={text}
          onChange={setText}
          onSend={() => send()}
          onQueue={rt ? queue : undefined}
          onSteer={rt ? steer : undefined}
          onStop={() => rt?.stop()}
          running={running}
          autoFocus
          textareaRef={textareaRef}
          attachments={attachments}
          onAttachments={onAttachments}
          onConnect={() => setKeyModal("")}
          onTyped={() => setLastTypedAt(Date.now())}
          onHeldSendChange={onHeldSendChange}
          onFreshContext={rt ? () => rt.startFreshContext() : undefined}
          onOpenPublish={openPublish}
          promptHistory={promptHistory}
          usage={rt?.thread.usage}
          onInspectImage={(url, label) => setLightbox({ images: [{ url, label }], index: 0 })}
          placeholder={rt?.thread.items.length ? "Reply (@ for pages, / for actions)" : "Describe the static site, landing page, or edit you want…"}
        />
      </div>
      {lightbox && (
        <ImageLightbox
          images={lightbox.images}
          index={lightbox.index}
          onClose={() => setLightbox(null)}
          onNavigate={(index) => setLightbox((prev) => (prev ? { ...prev, index } : null))}
          onAddToChat={(img) => {
            setLightbox(null);
            void fetchMediaAsToolImage(img.label, img.url).then((image) => {
              if (!image) {
                store.toast(`${img.label} could not be added to the message.`, "error");
                return;
              }
              onAttachments((cur) => withAttachment(cur, { kind: "media", id: `ref:${Date.now().toString(36)}`, label: img.label, reference: true, image }));
              textareaRef.current?.focus();
            });
          }}
          onAnnotate={(img) => {
            setLightbox(null);
            setAnnotateFromLightbox(img);
          }}
        />
      )}
      {annotateFromLightbox && (
        <ImageAnnotatorModal
          src={annotateFromLightbox.url}
          filename={annotateFromLightbox.label}
          onClose={() => setAnnotateFromLightbox(null)}
          onSave={(img, name) => {
            onAttachments((cur) => withAttachment(cur, { kind: "media", id: `ref:${Date.now().toString(36)}`, label: name, reference: true, image: img }));
            setAnnotateFromLightbox(null);
          }}
        />
      )}
      {rewindAsk && rt && (
        <Confirm
          title="Edit from this message?"
          action="Rewind chat and files"
          onClose={() => setRewindAsk(null)}
          onConfirm={() => {
            const target = rewindAsk;
            setRewindAsk(null);
            rewind(target, true);
          }}
        >
          This takes the chat back to this message and puts your site files back to how they were before it. If you or another chat changed files since then, nothing is changed and the chat says which files. Drafts and other content stay as they are now.
        </Confirm>
      )}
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
  // Its chats are still being read from the disk: neither found nor missing yet.
  if (threadId && !thread && !chatsReady()) return <div className="page-center" aria-busy="true" data-chat-opening="" />;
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

export function syncSplitSite(
  s: Pick<Store, "sitesLoaded" | "sites" | "slug" | "ready" | "loadError" | "toast">,
  site: string,
  actions: { navigate: typeof navigate; switchSite: typeof switchSite } = { navigate, switchSite },
): "trashed" | "switch" | "ok" {
  // Back to a chat whose site was trashed meanwhile: there is no site to open for it.
  if (s.sitesLoaded && !s.sites.some((x) => x.slug === site)) {
    s.toast("This chat’s site is not here any more. If it is in Trash, restore it to open the chat.", "info");
    actions.navigate("/", { replace: true });
    return "trashed";
  }
  if (s.slug !== site || (!s.ready && !s.loadError)) {
    void actions.switchSite(site, { keepRoute: true });
    return "switch";
  }
  return "ok";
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
  // An AI browser tool needs the Canvas: it opens again, in front.
  useEffect(
    () =>
      onOpenCanvas(() => {
        setCanvasClosed(false);
        setView("browser");
      }),
    [],
  );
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
      if (e.key === "Escape" && !e.defaultPrevented && !document.querySelector(".popover, .modal")) setExpanded(false);
    };
    window.addEventListener("keydown", off);
    return () => window.removeEventListener("keydown", off);
  }, [expanded]);
  // Media's "Use in chat" may have handed this composer a file.
  const [attachments, setAttachments] = useState<Attachment[]>(() => {
    const picked = takeAttachments(site);
    return picked.length ? picked : loadDraft(site, rt?.thread.id ?? "new").attachments;
  });
  const prompt = useRef<HTMLTextAreaElement>(null);
  const narrow = useNarrow();
  const box = useRef<HTMLDivElement>(null);
  // The thread's site is the active one, in the window and in the app's server.
  useEffect(() => {
    syncSplitSite(s, site);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [site, s.sitesLoaded]);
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
  const drafts = s.ready && s.slug === site ? s.changes.length : 0;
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
              { value: "browser", label: drafts ? `Canvas (${drafts})` : "Canvas" },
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
