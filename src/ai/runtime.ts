/**
 * The agent loop and the threads.
 *
 * A prompt runs as a bounded loop: the model replies (streamed), the tools it asks for run (High-
 * Impact ones only after a click on Approve), their results go back, and so on, for at most
 * MAX_TURNS replies. Stop aborts the reply on its way and declines a waiting approval. Every draft
 * write of one prompt is one undo step: "Undo changes" takes them all back, the store's entry
 * changes and the redirects, visibility, site details and media text the tools changed alike.
 *
 * Threads stay in this browser (./threads: localStorage, per site, with a size cap) and never go
 * to Core.
 */
import { reloadCanvases } from "../desktop/browser";
import { desktop, isDesktop } from "../desktop/desktop";
import { isCloudMode } from "../lib/cloud";
import { mediaSrc, siteApi } from "../lib/api";
import { looseEqual } from "../lib/patch";
import { store } from "../lib/store";
import { setSiteEnvVar } from "../lib/siteEnv";
import { isWorkspaceAvailable, workspaceApi, refreshPreview } from "../lib/workspace";
import { isLocalDocPath } from "../lib/workspaceRules";
import { BUILD_BRIEF, digestOf, systemPrompt } from "./context";
import { approvalForAsk } from "./agentAsks";
import { steerAgentTurn } from "./agents";
import { activeConfig, agentLabel, readSettings, redact, utilityConfig } from "./keys";
import { notifyBackground } from "./notify";
import { fetchMediaAsToolImage } from "./providers/images";
import { entryWords } from "./steps";
import { activeScopeId, autoTitleThread, cleanAutoTitle, newThread, onThreadDeleted, saveChatAttachment, saveThread } from "./threads";
import { streamReply } from "./providers";
import { pause, repairHistory, retryDelay, shortenHistory } from "./recover";
import { entrySubject, envFor, runTool, specsOf, subjectOf, toolNamed, toolsFor, type ToolEnv } from "./tools";
import { ProviderError, type AgentTurnMeta, type Approval, type ApprovalScope, type ArtifactTab, type Attachment, type ChatMessage, type EditedEntry, type EnvRequest, type HandoffCard, type NativeReply, type PermissionMode, type PreviewView, type ProviderConfig, type QueuedPrompt, type SentAttachment, type StreamEvent, type Thread, type ToolImage, type ToolResult, type TranscriptItem, type UserMediaAttachment, type UserQuestion, type UserQuestionAnswers, type UserQuestionRequest } from "./types";

export const MAX_TURNS = 48;
/** Pictures that go with one message. */
const MAX_IMAGES = 12;
/** While a reply streams, the chat is saved at most this often. */
const SAVE_EVERY_MS = 3000;

// Threads live in ./threads (the sidebar reads them without this module).
export { listThreads, loadThread, newThread, saveThread, SITE_CAP, THREADS_PREFIX, type ThreadMeta } from "./threads";

// Data delimiters ------------------------------------------------------------------------------------

/** A tool result as the model gets it: data, inside delimiters it cannot close early. */
export function asData(source: string, value: unknown): string {
  const body = typeof value === "string" ? value : JSON.stringify(value);
  return `<data source="${source}">\n${body.replace(/<\/?data/gi, (m) => m.replace("<", "<\\"))}\n</data>`;
}

/** Studio's own compiled playbook returned by load_skill: trusted method guidance within RULES. */
export function asStudioSkill(value: unknown): string {
  const body = typeof value === "string" ? value : JSON.stringify(value);
  return `<skill source="studio">\n${body.replace(/<\/?skill/gi, (m) => m.replace("<", "<\\"))}\n</skill>`;
}

// The loop -------------------------------------------------------------------------------------------

/** What the loop needs from the world, replaceable in tests. */
export interface LoopDeps {
  stream: typeof streamReply;
  config: () => ProviderConfig | null;
  env: (compensate: ToolEnv["compensate"]) => ToolEnv;
  system: (prompt?: string) => string | Promise<string>;
  schemaTier: () => "confirm" | "auto";
  user: () => Parameters<typeof toolsFor>[0];
  /** Opens a site before a prompt runs on it. */
  ready: (site: string) => Promise<boolean>;
  /** Opens and closes the turn's own undo step, on the store its `env` holds. */
  beginGroup: (label: string, id: string, env: ToolEnv) => void;
  endGroup: (env: ToolEnv) => string | undefined;
  hasStep: (id: string) => boolean;
  canUndoStep?: (id: string) => boolean;
  undoStep: (id: string) => boolean;
  save: (t: Thread) => void;
  /** Waits before a request that failed for a passing reason (busy, rate limit, dropped connection) goes again. */
  retryDelays?: number[];
  /** Optional background AI title generator called after the first turn completes. */
  generateTitle?: (cfg: ProviderConfig, prompt: string, reply: string) => Promise<string | null>;
  /** Persists an automatically generated thread title without marking it as manually renamed; over a name given by hand only with `replace`. */
  applyAutoTitle?: (id: string, title: string, replace?: boolean) => boolean;
}

const uid = () => Math.random().toString(36).slice(2, 10);
const short = (s: string, n = 60) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Turns a raw CLI tool name (e.g. `mcp__overtcms__cms_create_entry`, `Edit`) into a plain human step label. */
function humanCliToolLabel(name: string): string {
  const clean = name.replace(/^mcp__(?:overtcms|studio)__/, "");
  const known: Record<string, string> = {
    cms_get_context: "Reading site schema",
    cms_manage_schema: "Updating content model",
    cms_create_entry: "Creating draft content",
    cms_update_entry: "Updating draft content",
    cms_upload_media: "Uploading media",
    cms_manage_site: "Updating site settings",
    cms_manage_visibility: "Updating SEO & AI visibility",
    cms_manage_redirects: "Updating redirects",
    cms_manage_forms: "Configuring form",
    studio_build_preview: "Building site preview",
    studio_dev_server_logs: "Checking dev server logs",
    studio_review_page: "Reviewing live page",
    studio_web_fetch: "Fetching webpage",
    studio_inspect_reference: "Inspecting reference site",
    studio_suggest_handoff: "Preparing handoff",
    studio_browser_screenshot: "Looking at the Canvas",
    studio_browser_console: "Reading page console",
    studio_load_skill: "Reading Studio playbook",
    studio_list_skills: "Listing Studio playbooks",
    studio_read_local_file: "Reading local file",
    studio_list_local_dir: "Listing local folder",
    studio_ask_user: "Asking a question",
    Read: "Reading file",
    Edit: "Editing site code",
    Write: "Writing site file",
    Bash: "Running command",
    Glob: "Listing files",
    Grep: "Searching codebase",
    file_change: "Editing site code",
    command_execution: "Running command",
    web_search: "Searching web",
  };
  if (known[clean]) return known[clean]!;
  return clean.replace(/[_-]+/g, " ").replace(/^\w/, (c) => c.toUpperCase());
}

interface Turn {
  stepId?: string;
  compensations: { label: string; undo: () => Promise<void> }[];
  changes: number;
  /** True when a draft or workspace edit landed after the last build_preview so we refresh the live canvas cleanly. */
  needsPreviewRebuild?: boolean;
  /** True when publishable site code changed since the last verified Astro build. */
  siteCodeChanged?: boolean;
  /** Content or schema in Core changed (not only the site's code): the Canvas loads its page again. */
  contentChanged?: boolean;
  /** True when code under src/ changed since the last visual review (review_page / browser_screenshot). */
  needsVisualReview?: boolean;
  /** The turn's "Edited …" card, hidden once the turn is undone. */
  edits?: string;
  /** The turn's file-diff summary card, hidden once the turn is undone. */
  diffItem?: string;
  /** Workspace commit range recorded during API-key file edits. */
  firstWorkspacePrevCommit?: string;
  lastWorkspaceCommit?: string;
}

type GroupChange = ReturnType<ToolEnv["store"]["groupChanges"]>[number];

/** The entries a turn changed, each with the words it gained and lost (the "Edited …" card). */
function editedEntries(env: ToolEnv, changes: GroupChange[]): EditedEntry[] {
  return changes.flatMap((c) => {
    // As the editor's history decides it: the same text (give or take spaces) is no change.
    const same = c.before.slug === c.after.slug && c.before.removed === c.after.removed && (c.before.data === c.after.data || looseEqual(c.before.data, c.after.data));
    const e = env.store.get(c.id);
    if (same || !e) return [];
    const w = entryWords(c.before, c.after);
    const sub = entrySubject(env, e);
    return [{ id: c.id, label: sub.name, page: sub.noun === "page", noun: sub.noun, nouns: sub.nouns, added: w.added, removed: w.removed }];
  });
}

/** Characters of an attached text kept with the chat, to attach it again when the message is edited. */
const MAX_KEPT_TEXT = 100_000;

/**
 * Where in the AI's messages a transcript line stands. A prompt is found by its id. Chats saved
 * before messages carried one are counted, from the last fresh start on: what came before it is gone.
 */
export function messageIndexOf(thread: Pick<Thread, "items" | "messages">, itemIdx: number): number {
  const { items, messages } = thread;
  if (items.slice(itemIdx).some((it) => it.kind === "divider")) return 0;
  const at = messages.findIndex((m) => m.role === "user" && m.itemId === items[itemIdx]?.id);
  if (at >= 0) return at;
  const start = items.findLastIndex((it, i) => i < itemIdx && it.kind === "divider") + 1;
  let prior = items.slice(start, itemIdx).filter((it) => it.kind === "user").length;
  const found = messages.findIndex((m) => m.role === "user" && !m.itemId && prior-- === 0);
  if (found >= 0) return found;
  const later = new Set(items.slice(itemIdx + 1).map((it) => it.id));
  const next = messages.findIndex((m) => m.role === "user" && m.itemId && later.has(m.itemId));
  return next >= 0 ? next : messages.length;
}

/** What a sent message had attached, ready to send again. */
async function reattach(item: Extract<TranscriptItem, { kind: "user" }>): Promise<Attachment[]> {
  const out: Attachment[] = [];
  for (const { imageUrl, ...a } of item.sent ?? []) {
    const image = imageUrl ? await fetchMediaAsToolImage(a.id, imageUrl) : null;
    // A reference picture is nothing without its pixels.
    if (a.reference && !image) continue;
    out.push(image ? { ...a, image } : a);
  }
  return out;
}

export class ChatRuntime {
  thread: Thread;
  status: "idle" | "running" = "idle";
  /** Secrets Core showed once (a webhook's signing secret), by transcript item: never stored. */
  secrets = new Map<string, { label: string; value: string }>();
  /** Follow-up prompts queued while the current turn is running, drained FIFO when idle. */
  queuedPrompts: QueuedPrompt[] = [];
  private abort: AbortController | null = null;
  private approvals = new Map<string, (decision: { approved: boolean; scope: ApprovalScope }) => void>();
  private envRequests = new Map<string, (res: { saved: boolean; skipped?: boolean; key: string }) => void>();
  private questions = new Map<string, (answers: UserQuestionAnswers | null) => void>();
  /** Files and folders outside the site the person let this chat read. */
  private approvedPaths = new Set<string>();
  private approvedSessionKeys = new Set<string>();
  /** The queued prompts that run even though the turn before them was stopped ("Steer now"). */
  private steered = new Set<string>();
  private steering: Promise<void> = Promise.resolve();
  private activeAgentRun: { agentId: string; runId: string } | null = null;
  private userStopped = false;
  private lastTurn: Turn | null = null;
  private note: string | null = null;
  private listeners = new Set<() => void>();
  private version = 0;
  private rafId: number | null = null;
  private deltaTimer: ReturnType<typeof setTimeout> | null = null;
  private flushDeltaFn: (() => void) | null = null;
  /** Ends the reply's current paragraph block, so its next words start a new one below. */
  private endSegmentFn: (() => void) | null = null;
  /** What the turn at work said or did since the chat's last whole message, for the saves made meanwhile. */
  private unfinished: (() => ChatMessage[]) | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private stopNotice: string | null = null;
  /**
   * The tab a tool (or a tool row's pill) last opened or focused, counted, so the canvas
   * follows each one: a page navigates, changes show the diff, a file shows Files. Not stored.
   */
  focus: { id: string; seq: number } | null = null;

  constructor(
    thread: Thread,
    private deps: LoopDeps,
  ) {
    this.thread = thread;
    // A thread saved while an approval waited: that approval is gone with the page.
    for (const it of this.thread.items) if (it.kind === "tool" && (it.status === "awaiting" || it.status === "running")) it.status = "cancelled";
    this.thread.messages = repairHistory(this.thread.messages);
    if (thread.running) {
      const { running: _was, ...rest } = this.thread;
      this.thread = { ...rest, items: [...rest.items, { kind: "notice", id: uid(), text: "Studio closed before this reply was finished. Say “continue” to go on.", tone: "info" }] };
    }
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  getVersion = () => this.version;
  private emit() {
    if (this.rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.version++;
    for (const l of this.listeners) l();
  }
  /** Coalesces rapid streaming token updates to display frames (60fps) to prevent layout thrashing/flicker. */
  private emitSoon() {
    if (typeof requestAnimationFrame !== "function") {
      this.emit();
      return;
    }
    if (this.rafId !== null) return;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = null;
      this.version++;
      for (const l of this.listeners) l();
    });
  }
  private touch(save = true) {
    if (this.disposed) return;
    this.thread = { ...this.thread, updatedAt: Date.now() };
    if (save) this.save();
    this.emit();
  }
  /** Saves the chat; in the middle of a turn, with what is unfinished, so a crash loses seconds at most. */
  private save() {
    if (this.disposed) return;
    this.clearSaveTimer();
    this.deps.save(this.status === "running" ? { ...this.thread, running: true, messages: [...this.thread.messages, ...(this.unfinished?.() ?? [])] } : this.thread);
  }
  /** Saves streamed text now and then; a stopped turn is saved once, when it ends. */
  private saveSoon() {
    if (this.saveTimer !== null || this.disposed) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      if (this.status === "running" && !this.abort?.signal.aborted) this.touch();
    }, SAVE_EVERY_MS);
  }
  private clearSaveTimer() {
    if (this.saveTimer !== null) clearTimeout(this.saveTimer);
    this.saveTimer = null;
  }

  private push(item: TranscriptItem) {
    if (this.disposed) return;
    this.thread.items = [...this.thread.items, item];
    this.touch(false);
  }
  private patch(id: string, fn: (i: TranscriptItem) => TranscriptItem, smooth = false) {
    if (this.disposed) return;
    this.thread.items = this.thread.items.map((i) => (i.id === id ? fn(i) : i));
    if (smooth) this.emitSoon();
    else this.emit();
  }
  private notice(text: string, tone: "error" | "info" = "info"): string {
    const id = uid();
    this.push({ kind: "notice", id, text, tone });
    return id;
  }
  private noticeStopped() {
    this.notice(this.stopNotice ?? "Stopped.");
    this.stopNotice = null;
  }
  private drop(id: string) {
    this.thread.items = this.thread.items.filter((i) => i.id !== id);
    this.emit();
  }

  // Tabs ---------------------------------------------------------------------------------------------

  openTab(tab: ArtifactTab) {
    const tabs = this.thread.tabs;
    const at = tabs.findIndex((t) => t.id === tab.id);
    let next: ArtifactTab[];
    if (at >= 0) {
      const cur = tabs[at]!;
      const merged = cur.kind === "diff" && tab.kind === "diff" ? { ...tab, entryIds: [...new Set([...cur.entryIds, ...tab.entryIds])] } : tab;
      next = tabs.map((t, i) => (i === at ? { ...merged, pinned: cur.pinned } : t));
    } else {
      next = [...tabs, tab];
      // At most eight tabs: the oldest unpinned one goes.
      while (next.length > 8) {
        const drop = next.findIndex((t) => !t.pinned && t.id !== tab.id);
        if (drop < 0) break;
        next.splice(drop, 1);
      }
    }
    this.thread = { ...this.thread, tabs: next, activeTab: tab.id };
    this.focus = { id: tab.id, seq: (this.focus?.seq ?? 0) + 1 };
    this.touch();
  }
  focusTab(id: string) {
    if (!this.thread.tabs.some((t) => t.id === id)) return;
    this.thread = { ...this.thread, activeTab: id };
    this.focus = { id, seq: (this.focus?.seq ?? 0) + 1 };
    this.touch();
  }
  /** Remembers the page the person navigated to in the canvas so leaving and returning to this chat stays there instead of jumping back to an older tool tab. */
  rememberView(view: PreviewView, title = "Canvas") {
    const id = "preview:canvas";
    const tab: ArtifactTab = { id, kind: "preview", title, view };
    const tabs = this.thread.tabs;
    const at = tabs.findIndex((t) => t.id === id);
    const next = at >= 0 ? tabs.map((t, i) => (i === at ? { ...tab, pinned: t.pinned } : t)) : [...tabs, tab];
    while (next.length > 8) {
      const drop = next.findIndex((t) => !t.pinned && t.id !== id);
      if (drop < 0) break;
      next.splice(drop, 1);
    }
    this.thread = { ...this.thread, tabs: next, activeTab: id };
    this.save();
  }
  closeTab(id: string) {
    const tabs = this.thread.tabs;
    const i = tabs.findIndex((t) => t.id === id);
    if (i < 0) return;
    const next = tabs.filter((t) => t.id !== id);
    const active = this.thread.activeTab === id ? (next[i] ?? next[i - 1] ?? null)?.id ?? null : this.thread.activeTab;
    this.thread = { ...this.thread, tabs: next, activeTab: active };
    this.touch();
  }
  pinTab(id: string) {
    this.thread = { ...this.thread, tabs: this.thread.tabs.map((t) => (t.id === id ? { ...t, pinned: !t.pinned } : t)) };
    this.touch();
  }

  // Approvals, Env Requests & Structured Questions ------------------------------------------------------

  get pendingApprovals() {
    return this.thread.items.filter(
      (i): i is Extract<TranscriptItem, { kind: "tool" }> => i.kind === "tool" && i.status === "awaiting" && Boolean(i.approval),
    );
  }

  get pendingEnvRequests() {
    return this.thread.items.filter(
      (i): i is Extract<TranscriptItem, { kind: "tool" }> => i.kind === "tool" && i.status === "awaiting" && Boolean(i.envRequest),
    );
  }

  get pendingQuestions() {
    return this.thread.items.filter(
      (i): i is Extract<TranscriptItem, { kind: "tool" }> => i.kind === "tool" && i.status === "awaiting" && Boolean(i.questionRequest),
    );
  }

  /** Called by the Approval Banner/Card buttons. */
  approve(itemId: string, scope: ApprovalScope = "once") {
    this.approvals.get(itemId)?.({ approved: true, scope });
  }
  decline(itemId: string) {
    this.approvals.get(itemId)?.({ approved: false, scope: "once" });
  }

  /** Answers a pending structured question card (`null` skips). */
  answerQuestion(itemId: string, answers: UserQuestionAnswers | null) {
    this.questions.get(itemId)?.(answers);
  }

  /** Saves a requested build-time env var directly to encrypted storage without passing its value to the AI. */
  async submitEnvVar(itemId: string, key: string, value: string): Promise<void> {
    await setSiteEnvVar(key, value, this.thread.site);
    this.envRequests.get(itemId)?.({ saved: true, key });
  }
  skipEnvVar(itemId: string, key: string) {
    this.envRequests.get(itemId)?.({ saved: false, skipped: true, key });
  }

  // Prompt Queue & Race-Safe Interrupt / Steer ----------------------------------------------------------

  /** Queues a follow-up prompt while busy (or sends immediately if idle). */
  queuePrompt(text: string, attachments: Attachment[] = []): string {
    const clean = text.trim();
    if (!clean) return "";
    if (this.status === "idle") {
      void this.send(clean, attachments);
      return "";
    }
    const id = uid();
    this.queuedPrompts = [...this.queuedPrompts, { id, text: clean, attachments: [...attachments], createdAt: Date.now() }];
    this.emit();
    return id;
  }

  removeQueuedPrompt(id: string) {
    const next = this.queuedPrompts.filter((q) => q.id !== id);
    if (next.length !== this.queuedPrompts.length) {
      this.queuedPrompts = next;
      this.emit();
    }
  }

  popQueuedPrompt(id: string): QueuedPrompt | null {
    const found = this.queuedPrompts.find((q) => q.id === id) ?? null;
    if (found) {
      this.queuedPrompts = this.queuedPrompts.filter((q) => q.id !== id);
      this.emit();
    }
    return found;
  }

  /**
   * Race-safe interrupt & steer: tries native mid-turn steering first when an ACP/Codex session
   * is active (avoiding process restart); otherwise aborts cleanly and runs this prompt immediately.
   */
  steerNow(text: string, attachments: Attachment[] = [], queuedId?: string) {
    const clean = text.trim();
    if (!clean) return;
    if (queuedId) {
      this.queuedPrompts = this.queuedPrompts.filter((q) => q.id !== queuedId);
    }
    if (this.status === "idle") {
      this.emit();
      void this.send(clean, attachments);
      return;
    }
    if (!this.activeAgentRun) {
      this.interruptWith(clean, attachments);
      return;
    }
    // One after the other, so several sent in a row reach the agent in the order they were written.
    this.steering = this.steering.then(() => this.steerAgent(clean, attachments));
  }

  /** Hands the running agent a new instruction, or stops it and runs the instruction next. */
  private async steerAgent(text: string, attachments: Attachment[]) {
    const run = this.activeAgentRun;
    const hadStopped = this.userStopped;
    const delivered = run && !attachments.length && !this.abort?.signal.aborted ? await steerAgentTurn(run.agentId, run.runId, text).catch(() => false) : false;
    if (this.disposed) return;
    if (delivered) {
      // What the agent says from here on answers this message, so it goes below it.
      this.endSegmentFn?.();
      const id = uid();
      this.push({ kind: "user", id, text });
      this.thread.messages = [...this.thread.messages, { role: "user", text, itemId: id }];
      this.touch();
    } else if (!hadStopped && this.userStopped && !this.steered.size) {
      // The person pressed Stop meanwhile: it waits in the queue for them.
      this.queuedPrompts = [{ id: uid(), text, attachments: [...attachments], createdAt: Date.now() }, ...this.queuedPrompts];
      this.emit();
    } else if (this.status === "idle") {
      // The turn ended while the agent was asked.
      void this.send(text, attachments);
    } else this.interruptWith(text, attachments);
  }

  /** Stops the turn; this instruction runs next, after any sent the same way just before it. */
  private interruptWith(text: string, attachments: Attachment[]) {
    const steered = this.queuedPrompts.filter((q) => this.steered.has(q.id));
    const next: QueuedPrompt = { id: uid(), text, attachments: [...attachments], createdAt: Date.now() };
    this.queuedPrompts = [...steered, next, ...this.queuedPrompts.filter((q) => !this.steered.has(q.id))];
    this.stop("Interrupted to follow your new instruction.");
    this.steered = new Set([...steered, next].map((q) => q.id));
    this.emit();
  }

  /** Starts a fresh AI context inside the same chat & Canvas tabs (`/clear`). */
  startFreshContext() {
    if (this.status !== "idle") return;
    this.thread = {
      ...this.thread,
      messages: [],
      providerSessions: {},
      usage: undefined,
      items: [...this.thread.items, { kind: "divider", id: uid(), label: "Fresh context" }],
    };
    this.lastTurn = null;
    this.touch();
  }

  /**
   * Rewinds the chat back to just before a given user turn so the user can edit & resend it.
   * Optionally restores the workspace snapshot recorded at that turn.
   */
  async rewindToTurn(userItemId: string, restoreFiles = false): Promise<{ text: string; attachments: Attachment[] } | null> {
    if (this.status !== "idle") return null;
    const itemIdx = this.thread.items.findIndex((it) => it.id === userItemId && it.kind === "user");
    if (itemIdx < 0) return null;
    const target = this.thread.items[itemIdx] as Extract<TranscriptItem, { kind: "user" }>;
    const sha = this.checkpointAt(userItemId);
    if (restoreFiles && sha && isWorkspaceAvailable()) {
      try {
        await workspaceApi.revert(sha, null, false, [], this.thread.id);
      } catch (err) {
        // The chat stays as it is: going back in it alone would leave files it no longer explains.
        const why = redact(err instanceof Error ? err.message : String(err));
        const edited = (err as { code?: string } | null)?.code === "revert_conflict";
        this.notice(`${edited ? "Files were changed outside this chat after that message, so nothing was put back and the chat was not rewound." : "Your files could not be put back, so the chat was not rewound."} ${why}`, "error");
        return null;
      }
      await refreshPreview().catch(() => undefined);
    }
    const attachments = await reattach(target);
    this.thread = {
      ...this.thread,
      items: this.thread.items.slice(0, itemIdx),
      messages: this.thread.messages.slice(0, messageIndexOf(this.thread, itemIdx)),
      providerSessions: {},
    };
    this.lastTurn = null;
    this.touch();
    return { text: target.text, attachments };
  }

  /** The snapshot of the site's files from before this message: its own turn's, or the next one that changed any. */
  checkpointAt(userItemId: string): string | null {
    const from = this.thread.items.findIndex((it) => it.id === userItemId);
    if (from < 0) return null;
    for (const it of this.thread.items.slice(from)) if (it.kind === "user" && it.checkpointSha) return it.checkpointSha;
    return null;
  }

  /** Clones the chat up through a chosen turn index into a new chat to explore another direction. */
  branchFromTurn(turnEndItemId: string): string {
    const idx = this.thread.items.findIndex((it) => it.id === turnEndItemId);
    const end = idx >= 0 ? idx + 1 : this.thread.items.length;
    // The next prompt, or the next fresh start, is where this branch's memory ends.
    const next = this.thread.items.findIndex((it, i) => i >= end && (it.kind === "user" || it.kind === "divider"));
    const copy = newThread(this.thread.site);
    copy.title = `${this.thread.title.replace(/\s*\(copy\)$/i, "")} (copy)`;
    copy.items = this.thread.items.slice(0, end);
    copy.messages = this.thread.messages.slice(0, next < 0 ? undefined : messageIndexOf(this.thread, next));
    copy.tabs = [...this.thread.tabs];
    copy.activeTab = this.thread.activeTab;
    this.deps.save(copy);
    return copy.id;
  }

  /** Regenerates the chat title using the fastest configured utility model. */
  async regenerateTitle(): Promise<boolean> {
    if (this.disposed || !this.deps.generateTitle) return false;
    const cfg = utilityConfig() ?? this.deps.config();
    if (!cfg) return false;
    const firstUser = this.thread.items.find((i): i is Extract<TranscriptItem, { kind: "user" }> => i.kind === "user")?.text ?? "";
    const lastReply = [...this.thread.items].reverse().find((i): i is Extract<TranscriptItem, { kind: "assistant" }> => i.kind === "assistant" && Boolean(i.text.trim()))?.text ?? "";
    if (!firstUser) return false;
    const raw = await this.deps.generateTitle(cfg, firstUser, lastReply).catch(() => null);
    const next = raw ? cleanAutoTitle(raw) : "";
    if (!next || this.disposed) return false;
    // Asked for by the person, so it replaces a name given by hand; one they give later stays again.
    if (this.deps.applyAutoTitle && !this.deps.applyAutoTitle(this.thread.id, next, true)) return false;
    const { renamed: _was, ...rest } = this.thread;
    this.thread = { ...rest, title: next };
    if (!this.deps.applyAutoTitle) this.save();
    this.emit();
    return true;
  }

  // Undo ------------------------------------------------------------------------------------------------

  get canUndo(): boolean {
    const t = this.lastTurn;
    return this.status === "idle" && Boolean(t && ((t.stepId && this.deps.hasStep(t.stepId)) || t.compensations.length));
  }

  async undoLastTurn() {
    const t = this.lastTurn;
    if (!t || this.status !== "idle") return;
    if (t.stepId && !(this.deps.canUndoStep ? this.deps.canUndoStep(t.stepId) : this.deps.hasStep(t.stepId))) {
      this.notice("Some of those entries were edited again since, so the AI turn was not undone. Changes lists each one, to revert on its own.", "error");
      return;
    }
    const failed: string[] = [];
    const remaining: typeof t.compensations = [];
    for (const c of [...t.compensations].reverse()) {
      try {
        await c.undo();
      } catch (err) {
        const detail = err instanceof Error && err.message ? `${c.label} (${err.message})` : c.label;
        failed.push(detail);
        remaining.unshift(c);
      }
    }
    // Keep remaining failed compensations and CMS stepId intact for retry if workspace revert failed (e.g. 409 Conflict).
    let stepFailed = false;
    if (remaining.length) {
      this.lastTurn = { ...t, stepId: t.stepId, compensations: remaining };
    } else if (t.stepId && !this.deps.undoStep(t.stepId)) {
      stepFailed = true;
      this.lastTurn = null;
      if (t.diffItem) this.patch(t.diffItem, (i) => ({ ...i, undone: true }) as TranscriptItem);
    } else {
      this.lastTurn = null;
      if (t.edits) this.patch(t.edits, (i) => ({ ...i, undone: true }) as TranscriptItem);
      if (t.diffItem) this.patch(t.diffItem, (i) => ({ ...i, undone: true }) as TranscriptItem);
    }
    // Clear native CLI resume state after any undo took effect so the agent never assumes reverted edits still exist.
    const anyUndone = remaining.length < t.compensations.length || (!remaining.length && !stepFailed);
    if (anyUndone && this.thread.providerSessions) {
      this.thread = { ...this.thread, providerSessions: {} };
    }
    const keptCmsDrafts = Boolean(!t.stepId && t.contentChanged);
    this.note = stepFailed
      ? "The person tried to undo your previous turn, but CMS entries were edited again since and were kept."
      : failed.length
        ? `The person tried to undo your previous turn, but these changes were kept: ${failed.join(", ")}.`
        : keptCmsDrafts
          ? "The person undid the site code edits of your previous turn (CMS content drafts were kept)."
          : "The person undid every change of your previous turn; they are no longer there.";
    const doneMsg = stepFailed
      ? "Some of those entries were edited again since, so CMS edits were kept. Changes lists each one, to revert on its own."
      : failed.length
        ? remaining.length === t.compensations.length
          ? `Could not undo the last AI turn: ${failed.join(", ")}.`
          : `Undid the last AI turn, except: ${failed.join(", ")}.`
        : keptCmsDrafts
          ? "Reverted site code edits from the last AI turn. CMS drafts made by the CLI were kept."
          : "Undid the last AI turn.";
    this.notice(doneMsg, failed.length || stepFailed ? "error" : "info");
    this.touch();
    if (anyUndone && isWorkspaceAvailable()) {
      void store
        .flush()
        .catch(() => false)
        .finally(() => {
          void refreshPreview();
        });
    }
  }

  // Running ---------------------------------------------------------------------------------------------

  stop(reason?: string) {
    this.userStopped = true;
    this.steered.clear();
    if (reason) this.stopNotice = reason;
    this.abort?.abort();
    for (const resolve of this.approvals.values()) resolve({ approved: false, scope: "once" });
    for (const resolve of this.envRequests.values()) resolve({ saved: false, skipped: true, key: "" });
    for (const resolve of this.questions.values()) resolve(null);
  }

  /** Releases timers, pending approvals, listeners and in-memory secrets when a runtime is evicted or deleted. */
  dispose() {
    this.disposed = true;
    this.clearSaveTimer();
    this.queuedPrompts = [];
    this.stop();
    if (this.deltaTimer !== null) {
      clearTimeout(this.deltaTimer);
      this.deltaTimer = null;
    }
    this.flushDeltaFn = null;
    if (this.rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.approvals.clear();
    this.envRequests.clear();
    this.questions.clear();
    this.secrets.clear();
    this.listeners.clear();
    this.lastTurn = null;
  }

  private rememberSessionApproval(approval: Approval, scope: ApprovalScope) {
    if (scope !== "session") return;
    if (approval.sessionKey) {
      this.approvedSessionKeys.add(approval.sessionKey);
      if (approval.sessionKey.startsWith("folder:")) {
        const folder = approval.sessionKey.slice("folder:".length).trim();
        if (folder) this.approvedPaths.add(folder);
      }
    }
  }

  /** Runs a prompt to the end (or to Stop). */
  async send(text: string, attachments: Attachment[] = []): Promise<void> {
    if (this.status === "running" || !text.trim()) return;
    const cfg = this.deps.config();
    if (!cfg) {
      this.notice("Connect an AI key first.", "error");
      return;
    }
    this.userStopped = false;
    // Busy from here on: the pictures below take a moment, and a second prompt must not start meanwhile.
    this.status = "running";
    this.abort = new AbortController();
    this.emit();
    countRunning(1);
    let ran = false;
    try {
      ran = await this.turn(cfg, this.abort.signal, text.trim(), attachments);
    } finally {
      this.settle(ran);
    }
  }

  /** The turn is over, however it ended: the chat is free again, and what waits in the queue follows. */
  private settle(ran: boolean) {
    const stopped = Boolean(this.abort?.signal.aborted);
    this.activeAgentRun = null;
    this.unfinished = null;
    this.abort = null;
    this.approvals.clear();
    this.questions.clear();
    this.status = "idle";
    countRunning(-1);
    this.touch();
    if (this.disposed) return;
    const [next, ...rest] = this.queuedPrompts;
    const follows = next && (this.steered.has(next.id) || (ran && !this.userStopped));
    this.userStopped = false;
    if (follows) {
      this.queuedPrompts = rest;
      this.steered.delete(next.id);
      this.emit();
      queueMicrotask(() => {
        if (this.disposed) return;
        // Sent by hand in the same moment: this one keeps its place.
        if (this.status === "running") this.queuedPrompts = [next, ...this.queuedPrompts];
        else void this.send(next.text, next.attachments);
      });
    } else if (ran && !stopped) notifyBackground("OvertCMS Studio", "Your reply is ready.", "done");
  }

  /** One prompt, from its line in the chat to the model's last word. False when the model was never asked. */
  private async turn(cfg: ProviderConfig, signal: AbortSignal, prompt: string, attachments: Attachment[]): Promise<boolean> {
    const isFirstTurn = !this.thread.items.some((i) => i.kind === "user") && !this.thread.renamed;
    const userItemId = uid();
    const persistedImages: UserMediaAttachment[] = [];
    const sent: SentAttachment[] = [];
    for (const { image, ...a } of attachments) sent.push(a.textContent && a.textContent.length > MAX_KEPT_TEXT ? { ...a, textContent: a.textContent.slice(0, MAX_KEPT_TEXT) } : a);
    for (const [at, a] of attachments.entries()) {
      if (a.image) {
        const savedUrl = signal.aborted ? null : await saveChatAttachment(this.thread.id, a.image).catch(() => null);
        if (savedUrl) {
          persistedImages.push({ url: savedUrl, label: a.label, mediaType: a.image.mediaType });
          sent[at]!.imageUrl = savedUrl;
        } else {
          persistedImages.push({ url: `data:${a.image.mediaType};base64,${a.image.data}`, label: a.label, mediaType: a.image.mediaType });
        }
      } else if (a.kind === "media" && !a.reference && store.assets.some((x) => x.id === a.id && x.kind === "image")) {
        persistedImages.push({ url: mediaSrc(a.id), label: a.label });
      }
    }
    if (this.disposed) return false;
    this.push({
      kind: "user",
      id: userItemId,
      text: prompt,
      context: attachments.length ? attachments.map((a) => a.label) : undefined,
      ...(persistedImages.length ? { images: persistedImages } : {}),
      ...(sent.length ? { sent } : {}),
    });
    // Immediate fallback title while the first turn runs (replaced by an AI title once it finishes).
    if (isFirstTurn) this.thread.title = short(prompt, 48);

    const fileAttachments: NonNullable<NonNullable<Parameters<LoopDeps["stream"]>[1]["agentOptions"]>["fileAttachments"]> = [];
    const inlineFileSnippets: string[] = [];
    for (const a of attachments) {
      if (a.kind !== "file") continue;
      if (a.localPath) {
        // What was attached and nothing beside it: a file is not its folder.
        this.approvedPaths.add(a.localPath);
        fileAttachments.push({ filename: a.label, localPath: a.localPath, mimeType: a.mimeType });
      } else if (a.textContent) {
        fileAttachments.push({ filename: a.label, textContent: a.textContent, mimeType: a.mimeType });
        // For API-key providers, inline bounded text content so the model sees dragged/pasted files immediately.
        if (cfg.provider !== "agent") {
          const snippet = a.textContent.length > 24_000 ? `${a.textContent.slice(0, 24_000)}\n… (truncated)` : a.textContent;
          inlineFileSnippets.push(`<attached_file name="${a.label}">\n${snippet}\n</attached_file>`);
        }
      }
    }

    const described = (a: Attachment) =>
      a.kind === "element"
        ? `an element picked in the Canvas, "${a.label}" on ${a.path ?? "the page"}:\n${a.detail ?? ""}`
        : a.kind === "file"
          ? a.localPath
            ? a.mimeType === "inode/directory"
              ? `local folder "${a.label}" at ${a.localPath} (explore with ${cfg.provider === "agent" ? "studio_list_local_dir and studio_read_local_file" : "list_local_dir and read_local_file"})`
              : `local file "${a.label}" at ${a.localPath} (read with ${cfg.provider === "agent" ? "studio_read_local_file" : "read_local_file"})`
            : `attached file "${a.label}"`
          : a.reference
            ? `reference image "${a.label}" (attached for visual inspiration only — study its layout, palette, typography, and mood; it is not in Core Media)`
            : `${a.kind} "${a.label}" (${a.path ? `entry id ${a.id}, at ${a.path}` : `id ${a.id}`})`;
    const context = attachments.length ? `\n\nAttached context: ${attachments.map(described).join("; ")}.` : "";
    const inlineFilesBlock = inlineFileSnippets.length ? `\n\n${inlineFileSnippets.join("\n\n")}` : "";
    const note = this.note ? `(${this.note})\n\n` : "";
    this.note = null;
    // Resolve vision pixels for attached reference images and Media library images so models see them directly.
    const userImages: ToolImage[] = [];
    let unread = 0;
    for (const a of attachments) {
      const isImage = Boolean(a.image) || (a.kind === "media" && !a.reference && store.assets.some((x) => x.id === a.id && x.kind === "image"));
      if (isImage && userImages.length >= MAX_IMAGES) {
        unread++;
        continue;
      }
      if (a.image) {
        userImages.push(a.image);
      } else if (a.kind === "media" && !a.reference) {
        const asset = signal.aborted ? undefined : store.assets.find((x) => x.id === a.id && x.kind === "image");
        if (asset) {
          const img = await fetchMediaAsToolImage(asset.id, asset.url || mediaSrc(asset.id)).catch(() => null);
          if (img) userImages.push(img);
          else unread++;
        }
      }
    }
    if (this.disposed) return false;
    if (unread) this.notice(`${unread === 1 ? "1 image" : `${unread} images`} could not be shown to the model${userImages.length >= MAX_IMAGES ? ` (at most ${MAX_IMAGES} go with one message)` : ""}.`);
    this.thread.messages = [
      ...this.thread.messages,
      { role: "user", itemId: userItemId, text: `${note}${prompt}${context}${inlineFilesBlock}`, ...(userImages.length ? { images: userImages } : {}) },
    ];
    this.touch();
    // Stopped while the attachments were saved: the prompt is in the chat, and nothing runs for it.
    if (signal.aborted) {
      this.noticeStopped();
      return false;
    }

    if (!(await this.deps.ready(this.thread.site).catch(() => false))) {
      this.notice("This site could not be opened.", "error");
      return false;
    }
    const turnId = `ai-${uid()}`;
    const turn: Turn = { compensations: [], changes: 0 };
    const env = this.deps.env((label, undo) => turn.compensations.push({ label, undo }));
    this.deps.beginGroup(`AI: ${short(prompt, 40)}`, turnId, env);
    try {
      await this.loop(cfg, signal, turn, env, prompt, fileAttachments);
    } finally {
      if (this.deltaTimer !== null) {
        clearTimeout(this.deltaTimer);
        this.deltaTimer = null;
      }
      this.flushDeltaFn?.();
      this.flushDeltaFn = null;
      this.endSegmentFn = null;
      const changed = safely(() => env.store.groupChanges(), []);
      turn.stepId = this.deps.endGroup(env);
      const entries = turn.stepId ? safely(() => editedEntries(env, changed), []) : [];
      if (entries.length) {
        turn.edits = uid();
        this.push({ kind: "edits", id: turn.edits, entries });
      }
      // For API-key turns that edited workspace files, compute a compact turn diff summary.
      if (!turn.diffItem && turn.firstWorkspacePrevCommit && turn.lastWorkspaceCommit && isWorkspaceAvailable()) {
        const summary = await workspaceApi.diffSummary(turn.firstWorkspacePrevCommit, turn.lastWorkspaceCommit).catch(() => null);
        if (summary && summary.fileCount > 0) {
          turn.diffItem = uid();
          this.push({ kind: "diff", id: turn.diffItem, summary });
        }
      }
      if (turn.firstWorkspacePrevCommit) {
        this.patch(userItemId, (i) => (i.kind === "user" && !i.checkpointSha ? { ...i, checkpointSha: turn.firstWorkspacePrevCommit } : i), false);
      }
      if (turn.stepId || turn.compensations.length) this.lastTurn = turn;
      // Keep the static live canvas immediately synced whenever CMS content or code changed without a rebuild.
      if (turn.needsPreviewRebuild && isWorkspaceAvailable()) {
        void refreshPreview({ content: Boolean(turn.contentChanged) });
      }
    }
    if (isFirstTurn && !signal.aborted && !this.thread.renamed && this.deps.generateTitle) {
      const lastReply = [...this.thread.items].reverse().find((i): i is Extract<TranscriptItem, { kind: "assistant" }> => i.kind === "assistant" && Boolean(i.text.trim()))?.text ?? "";
      if (lastReply) void this.retitlize(cfg, prompt, lastReply);
    }
    return true;
  }

  private async retitlize(cfg: ProviderConfig, prompt: string, replyText: string) {
    if (this.disposed || !this.deps.generateTitle || this.thread.renamed) return;
    try {
      const raw = await this.deps.generateTitle(cfg, prompt, replyText);
      const next = raw ? cleanAutoTitle(raw) : "";
      if (this.disposed || !next || this.thread.renamed) return;
      const applied = this.deps.applyAutoTitle ? this.deps.applyAutoTitle(this.thread.id, next) : true;
      if (!applied) return;
      this.thread = { ...this.thread, title: next };
      if (!this.deps.applyAutoTitle) this.save();
      this.emit();
    } catch {
      // Keep the first-message fallback title on any transient provider error.
    }
  }

  private async loop(
    cfg: ProviderConfig,
    signal: AbortSignal,
    turn: Turn,
    env: ToolEnv,
    latestPrompt = "",
    fileAttachments: NonNullable<NonNullable<Parameters<LoopDeps["stream"]>[1]["agentOptions"]>["fileAttachments"]> = [],
  ) {
    // Freeze the system prompt for the duration of one user turn so provider prompt caches
    // (especially Anthropic's ephemeral cache) hit cleanly across every tool step.
    const frozenSystem = await this.deps.system(latestPrompt);
    // The tools too: providers cache them with the prompt, and Claude ties its reasoning to them.
    const availableTools = specsOf(toolsFor(this.deps.user()));
    const canAutoReview = cfg.provider !== "agent" && availableTools.some((t) => t.name === "review_page");
    let autoContinued = 0;
    let retries = 0;
    let retryNote: string | null = null;
    let askedAgain = false;
    let reviewRounds = 0;
    let buildFixRounds = 0;
    let retriedStaleSession = false;
    for (let step = 0; step < MAX_TURNS; step++) {
      if (signal.aborted) {
        this.noticeStopped();
        return;
      }
      if (step === 24) {
        this.notice("Still working through a multi-step build…");
      }
      let item: string | null = null;
      let segmentText = "";
      let pendingDelta = "";
      let streamed = "";
      let activeCliToolItem: string | null = null;
      const cliTools = new Map<string, string>();
      const asks = new Set<string>();
      this.unfinished = () => (streamed ? [{ role: "assistant", text: streamed, toolCalls: [] }] : []);
      const flushDelta = () => {
        if (this.deltaTimer !== null) {
          clearTimeout(this.deltaTimer);
          this.deltaTimer = null;
        }
        if (!pendingDelta) return;
        segmentText += pendingDelta;
        pendingDelta = "";
        this.saveSoon();
        if (!item) {
          item = uid();
          this.push({ kind: "assistant", id: item, text: segmentText });
        } else {
          this.patch(item, (i) => ({ ...i, text: segmentText }) as TranscriptItem, false);
        }
      };
      this.flushDeltaFn = flushDelta;
      this.endSegmentFn = () => {
        flushDelta();
        item = null;
        segmentText = "";
      };
      const finishCliTool = (targetId?: string, isError = false) => {
        const tid = targetId ? (cliTools.get(targetId) ?? null) : activeCliToolItem;
        if (!tid) return;
        if (tid === activeCliToolItem) activeCliToolItem = null;
        this.patch(
          tid,
          // Several run at once: one that failed says so even if the next row had closed it already.
          (i) => (i.kind === "tool" && (i.status === "running" || (isError && i.status === "done")) ? ({ ...i, status: isError ? "error" : "done", endedAt: Date.now() } as TranscriptItem) : i),
        );
      };
      const finishAllCliTools = () => {
        activeCliToolItem = null;
        for (const tid of cliTools.values()) {
          this.patch(
            tid,
            (i) => (i.kind === "tool" && i.status === "running" ? ({ ...i, status: "done", endedAt: Date.now() } as TranscriptItem) : i),
          );
        }
      };
      const onEvent = (e: StreamEvent) => {
        if (e.type === "tool" && cfg.provider === "agent") {
          flushDelta();
          const existing = cliTools.get(e.id);
          if (existing) {
            if (e.input && Object.keys(e.input).length > 0) {
              this.patch(existing, (i) => (i.kind === "tool" ? ({ ...i, input: { ...i.input, ...e.input } } as TranscriptItem) : i));
            }
            return;
          }
          // Start a fresh assistant segment after this tool call so post-tool text renders BELOW the tool row.
          item = null;
          segmentText = "";
          finishCliTool();
          const tid = uid();
          cliTools.set(e.id, tid);
          activeCliToolItem = tid;
          this.push({
            kind: "tool",
            id: tid,
            name: e.name,
            tier: "read",
            status: "running",
            label: humanCliToolLabel(e.name),
            input: e.input ?? {},
            startedAt: Date.now(),
          });
          this.touch();
          return;
        }
        if (e.type === "toolDone" && cfg.provider === "agent") {
          flushDelta();
          finishCliTool(e.id, Boolean(e.isError));
          this.touch();
          return;
        }
        if (e.type === "ask") {
          flushDelta();
          item = null;
          segmentText = "";
          void this.askFor(cfg, e, env, asks);
          return;
        }
        if (e.type === "handoff" && e.handoff) {
          flushDelta();
          item = null;
          segmentText = "";
          const targetTid =
            activeCliToolItem ??
            [...cliTools.values()]
              .reverse()
              .find((tid) => this.thread.items.some((it) => it.id === tid && it.kind === "tool" && it.name.includes("suggest_handoff")));
          if (targetTid) {
            this.patch(targetTid, (i) => (i.kind === "tool" ? ({ ...i, handoff: e.handoff } as TranscriptItem) : i));
          } else {
            this.push({
              kind: "tool",
              id: uid(),
              name: "studio_suggest_handoff",
              tier: "read",
              status: "done",
              label: "Preparing handoff",
              input: e.handoff as unknown as Record<string, unknown>,
              handoff: e.handoff,
              startedAt: Date.now(),
              endedAt: Date.now(),
            });
          }
          this.touch();
          return;
        }
        if (e.type === "usage") {
          this.thread = { ...this.thread, usage: e.usage };
          this.emitSoon();
          return;
        }
        if (e.type === "rateLimit") {
          this.thread = { ...this.thread, rateLimit: e.limit };
          this.emitSoon();
          return;
        }
        if (e.type === "notice") {
          flushDelta();
          this.notice(e.text);
          return;
        }
        if (e.type !== "text") return;
        finishAllCliTools();
        streamed += e.text;
        pendingDelta += e.text;
        if (!item) {
          // Render the very first token immediately for crisp perceived latency.
          flushDelta();
        } else if (this.deltaTimer === null) {
          this.deltaTimer = setTimeout(flushDelta, 40);
        }
      };
      const settings = readSettings();
      const permissionMode: PermissionMode = settings.permissionMode ?? "ask";
      const agentId = cfg.provider === "agent" ? (cfg.agentId?.trim() || cfg.model) : "";
      const savedSess = agentId ? this.thread.providerSessions?.[agentId] : undefined;
      // The last words of that session: what follows them, another agent's turns included, it has not seen.
      const heard = savedSess?.sessionId ? this.thread.messages.findLastIndex((m) => m.role === "assistant" && m.session === savedSess.sessionId) : -1;
      const canResume = heard >= 0 && savedSess!.permissionMode === permissionMode && savedSess!.site === this.thread.site && !retriedStaleSession;
      const runId = cfg.provider === "agent" ? `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}` : "";
      if (cfg.provider === "agent" && agentId) {
        this.activeAgentRun = { agentId, runId };
      }
      let reply;
      try {
        reply = await this.deps.stream(
          cfg,
          {
            system: frozenSystem,
            messages: this.thread.messages,
            tools: availableTools,
            ...(cfg.provider === "agent"
              ? {
                  agentOptions: {
                    runId,
                    chatId: this.thread.id,
                    permissionMode,
                    resumeSessionId: canResume ? savedSess!.sessionId : null,
                    ...(canResume ? { resumeFrom: heard + 1 } : {}),
                    extraDirs: [...this.approvedPaths],
                    ...(step === 0 && fileAttachments.length ? { fileAttachments } : {}),
                  },
                }
              : {}),
          },
          onEvent,
          signal,
        );
        this.activeAgentRun = null;
        flushDelta();
        if (retryNote) this.drop(retryNote);
        retryNote = null;
        retries = 0;
      } catch (err) {
        flushDelta();
        finishAllCliTools();
        this.dropAsks(asks);
        let e = err instanceof ProviderError ? err : new ProviderError(redact(err instanceof Error ? err.message : String(err)));
        const abortedMeta = (err as { agentMeta?: AgentTurnMeta } | null)?.agentMeta;
        // Self-healing native session resume: if the provider rejected a stale session ID, clear it and retry once with full history.
        if (cfg.provider === "agent" && canResume && abortedMeta?.sessionInvalid && !retriedStaleSession && !streamed && !signal.aborted) {
          retriedStaleSession = true;
          if (this.thread.providerSessions && agentId) {
            const next = { ...this.thread.providerSessions };
            delete next[agentId];
            this.thread = { ...this.thread, providerSessions: next };
          }
          step--;
          continue;
        }
        if (abortedMeta?.workspaceChanged && abortedMeta.prevCommit) {
          const sha = abortedMeta.prevCommit;
          turn.firstWorkspacePrevCommit ??= sha;
          const afterSha = abortedMeta.commit ?? null;
          const kept = abortedMeta.keptFiles;
          turn.compensations.push({
            label: abortedMeta.siteCodeChanged === false ? "Revert local document edits" : "Revert site code edits",
            undo: async () => {
              await workspaceApi.revert(sha, afterSha, false, kept, this.thread.id);
              await refreshPreview();
            },
          });
          if (abortedMeta.diffSummary && abortedMeta.diffSummary.fileCount > 0) {
            turn.diffItem = uid();
            this.push({ kind: "diff", id: turn.diffItem, summary: abortedMeta.diffSummary });
          }
        }
        if (abortedMeta?.coreChanged) {
          turn.contentChanged = true;
          turn.needsPreviewRebuild = true;
          this.readCoreAgain();
        }
        if (retryNote) this.drop(retryNote);
        retryNote = null;
        // Nothing of the reply was shown yet: a passing failure is waited out, a chat too long is shortened.
        if (!streamed && !signal.aborted && cfg.provider !== "agent") {
          const wait = retryDelay(e, retries, this.deps.retryDelays ?? []);
          if (wait !== null) {
            retries++;
            retryNote = this.notice(`${e.message.split(/(?<=\.)\s/)[0]} Trying again…`);
            await pause(wait, signal);
            if (!signal.aborted) {
              step--;
              continue;
            }
            this.drop(retryNote);
            e = new ProviderError("Stopped.", 0, "aborted");
          }
          const shorter = e.kind === "context" ? shortenHistory(this.thread.messages) : null;
          if (shorter) {
            this.thread.messages = shorter;
            this.notice("This chat got long, so earlier tool results were shortened.");
            step--;
            continue;
          }
        }
        if (streamed) this.thread.messages = [...this.thread.messages, { role: "assistant", text: streamed, toolCalls: [] }];
        this.unfinished = null;
        if (e.kind === "aborted") {
          this.noticeStopped();
        } else this.notice(redact(e.message, [cfg.key]), "error");
        return;
      }
      finishAllCliTools();
      this.dropAsks(asks);
      if (cfg.provider === "agent" && agentId && reply.agentMeta?.sessionId) {
        this.thread = {
          ...this.thread,
          providerSessions: {
            ...(this.thread.providerSessions ?? {}),
            [agentId]: { sessionId: reply.agentMeta.sessionId, permissionMode, site: this.thread.site },
          },
        };
      }
      if (reply.agentMeta?.workspaceChanged && reply.agentMeta.prevCommit) {
        const sha = reply.agentMeta.prevCommit;
        turn.firstWorkspacePrevCommit ??= sha;
        const afterSha = reply.agentMeta.commit ?? null;
        const kept = reply.agentMeta.keptFiles;
        if (reply.agentMeta.siteCodeChanged !== false) {
          turn.siteCodeChanged = true;
          turn.needsPreviewRebuild = true;
        }
        turn.compensations.push({
          label: reply.agentMeta.siteCodeChanged === false ? "Revert local document edits" : "Revert site code edits",
          undo: async () => {
            await workspaceApi.revert(sha, afterSha, false, kept, this.thread.id);
            await refreshPreview();
          },
        });
        if (reply.agentMeta.diffSummary && reply.agentMeta.diffSummary.fileCount > 0) {
          turn.diffItem = uid();
          this.push({ kind: "diff", id: turn.diffItem, summary: reply.agentMeta.diffSummary });
        }
      }
      if (reply.agentMeta?.changedDocs?.length) {
        const docPath = reply.agentMeta.changedDocs[0]!;
        this.openTab({ id: `doc:${docPath}`, kind: "document", title: docPath.split("/").pop() || docPath, path: docPath });
      }
      if (reply.agentMeta?.coreChanged) {
        turn.contentChanged = true;
        turn.needsPreviewRebuild = true;
        this.readCoreAgain();
      }
      if (!streamed && reply.text) this.push({ kind: "assistant", id: uid(), text: reply.text });
      // A reply cut short or refused runs no tool: its calls are dropped from the history too.
      const runnable = reply.stop !== "max_tokens" && reply.stop !== "refusal";
      const calls = runnable ? reply.toolCalls : [];
      const native = runnable ? reply.native : withoutCalls(reply.native);
      const message: ChatMessage = { role: "assistant", text: reply.text, toolCalls: calls, ...(native ? { native } : {}), ...(reply.agentMeta?.sessionId ? { session: reply.agentMeta.sessionId } : {}) };
      if (reply.text || calls.length || native) this.thread.messages = [...this.thread.messages, message];
      this.unfinished = null;
      this.touch();
      if (reply.stop === "refusal") {
        this.notice("The model declined to continue.", "error");
        return;
      }
      if (reply.stop === "max_tokens") {
        if (autoContinued < 1 && !signal.aborted && step + 1 < MAX_TURNS) {
          autoContinued++;
          this.thread.messages = [
            ...this.thread.messages,
            {
              role: "user",
              text: "Your previous reply hit the output length limit before finishing. Continue from where you stopped and write smaller focused files or batched edits.",
            },
          ];
          this.notice("Output limit reached — continuing automatically…");
          continue;
        }
        this.notice("The reply was cut short. Ask to continue.", "error");
        return;
      }
      // The provider paused a long turn of its own (a web search): the same conversation goes back to finish it.
      if (reply.stop === "pause" && !signal.aborted && !calls.length) continue;
      if (!calls.length && !reply.text.trim() && !streamed && cfg.provider !== "agent") {
        // An empty reply would end the turn with nothing said: ask once more, then say so.
        if (!askedAgain && !signal.aborted) {
          askedAgain = true;
          this.thread.messages = [...this.thread.messages.filter((m) => m !== message), { role: "user", text: "Your last reply was empty. Go on with the task, or say in a sentence what you did." }];
          continue;
        }
        this.notice("The model sent an empty reply. Try again, or choose another model.", "error");
        return;
      }
      if (!calls.length) {
        if (turn.siteCodeChanged && isWorkspaceAvailable() && !signal.aborted) {
          const build = await workspaceApi
            .build("preview")
            .catch((err) => ({ ok: false, mode: "preview", durationMs: 0, error: err instanceof Error ? err.message : String(err), output: undefined }));
          if (!build.ok) {
            if (buildFixRounds < 2 && step + 1 < MAX_TURNS) {
              buildFixRounds++;
              const errText = (build.output || build.error || "Astro build failed.").trim().slice(-3000);
              this.thread.messages = [
                ...this.thread.messages,
                {
                  role: "user",
                  text: `The site build failed after your changes. Fix the build error in the site code and make sure it builds cleanly before finishing:\n\n${errText}`,
                },
              ];
              continue;
            }
            this.notice("The site build still has an error. Ask me to fix it.", "error");
            return;
          }
          turn.siteCodeChanged = false;
          turn.needsPreviewRebuild = false;
          reloadCanvases();
        }
        if (canAutoReview && turn.needsVisualReview && reviewRounds < 2 && !signal.aborted && step + 1 < MAX_TURNS) {
          reviewRounds++;
          turn.needsVisualReview = false;
          this.thread.messages = [
            ...this.thread.messages,
            {
              role: "user",
              text: "Before finishing, call review_page on the page you edited to inspect Desktop and Mobile (390px) screenshots, console/network errors, horizontal overflow, SEO head tags, image dimensions/alt, and contrast. Fix any issues found, then summarize your result.",
            },
          ];
          continue;
        }
        return;
      }

      const results: ToolResult[] = [];
      this.unfinished = () => (results.length ? [{ role: "tool", results: [...results] }] : []);
      for (const c of calls) {
        if (signal.aborted) {
          results.push({ id: c.id, name: c.name, content: "Stopped by the person before it ran.", isError: true });
          continue;
        }
        results.push(await this.runCall(c, env, turn));
        this.touch();
      }
      this.unfinished = null;
      this.thread.messages = [...this.thread.messages, { role: "tool", results }];
      this.touch();
      if (signal.aborted) {
        this.noticeStopped();
        return;
      }
    }
    this.notice(`Stopped after ${MAX_TURNS} steps. Say "continue" to go on.`);
  }

  /** An agent wrote to Core itself: the editor takes that over, keeping what the person has not saved yet. */
  private readCoreAgain() {
    if (store.slug === this.thread.site) void store.refreshInPlace().catch(() => undefined);
  }

  /** Shows a local agent's question as the card an API-key model's call gets, and sends the answer back. */
  private async askFor(cfg: ProviderConfig, e: Extract<StreamEvent, { type: "ask" }>, env: ToolEnv, asks: Set<string>) {
    // Stopped: a question still on its way gets no card.
    if (this.abort?.signal.aborted !== false) {
      e.answer(false);
      return;
    }
    const id = uid();
    const who = agentLabel(cfg.agentId ?? cfg.model);
    if (e.tool === "request_env_var") {
      const out = await this.runCall({ id, name: e.tool, input: e.input }, env, { compensations: [], changes: 0 }, (itemId) => asks.add(itemId));
      e.answer(!out.isError, out.content);
      return;
    }
    if (e.tool === "ask_user") {
      const rawQs = Array.isArray(e.input.questions) ? e.input.questions : [];
      const usedIds = new Set<string>();
      const questions: UserQuestion[] = rawQs
        .map((q, idx) => {
          const rec = (q && typeof q === "object" ? q : {}) as Record<string, unknown>;
          const opts = Array.isArray(rec.options)
            ? rec.options
                .map((o) => {
                  const orec = (o && typeof o === "object" ? o : {}) as Record<string, unknown>;
                  const label = typeof orec.label === "string" ? orec.label.trim() : "";
                  const description = typeof orec.description === "string" ? orec.description.trim() : "";
                  return label ? { label, ...(description ? { description } : {}) } : null;
                })
                .filter((x): x is { label: string; description?: string } => Boolean(x))
            : undefined;
          // Answers are kept by id, so two questions never share one.
          const named = typeof rec.id === "string" ? rec.id.trim() : "";
          const id = named && !usedIds.has(named) ? named : `q${idx + 1}`;
          usedIds.add(id);
          return {
            id,
            question: typeof rec.question === "string" ? rec.question.trim() : "",
            ...(rec.multiSelect === true ? { multiSelect: true } : {}),
            ...(opts?.length ? { options: opts } : {}),
          };
        })
        .filter((q) => Boolean(q.question));
      const title = typeof e.input.title === "string" && e.input.title.trim() ? e.input.title.trim() : "Question";
      const questionRequest: UserQuestionRequest = { title, questions };
      asks.add(id);
      this.push({ kind: "tool", id, name: "ask_user", tier: "read", status: "awaiting", label: title, input: e.input, questionRequest, startedAt: Date.now() });
      this.touch();
      notifyBackground("OvertCMS Studio", title, "input");
      const answers = await new Promise<UserQuestionAnswers | null>((resolve) => this.questions.set(id, resolve));
      this.questions.delete(id);
      asks.delete(id);
      this.patch(
        id,
        (i) =>
          ({
            ...i,
            status: answers ? "done" : "cancelled",
            label: answers ? `Answered: ${title}` : `Skipped: ${title}`,
            endedAt: Date.now(),
          }) as TranscriptItem,
      );
      e.answer(Boolean(answers), answers ? JSON.stringify({ answers }) : undefined);
      return;
    }
    const approval = approvalForAsk(env.store, who, e.tool, e.input);
    if (approval.sessionKey && this.approvedSessionKeys.has(approval.sessionKey)) {
      e.answer(true, undefined, "session");
      return;
    }
    asks.add(id);
    this.push({ kind: "tool", id, name: e.tool, tier: "high", status: "awaiting", label: approval.title, input: e.input, approval, startedAt: Date.now() });
    this.touch();
    notifyBackground("OvertCMS Studio", approval.title, "input");
    const decision = await new Promise<{ approved: boolean; scope: ApprovalScope }>((resolve) => this.approvals.set(id, resolve));
    this.approvals.delete(id);
    asks.delete(id);
    if (decision.approved) this.rememberSessionApproval(approval, decision.scope);
    this.patch(
      id,
      (i) => ({ ...i, status: decision.approved ? "done" : "cancelled", label: decision.approved ? `Approved: ${approval.title}` : approval.title, endedAt: Date.now() }) as TranscriptItem,
    );
    if (decision.approved && decision.scope === "session") e.answer(true, undefined, "session");
    else e.answer(decision.approved);
  }

  /** The agent is gone: cards it still waited on are over. */
  private dropAsks(asks: Set<string>) {
    for (const id of asks) {
      this.approvals.get(id)?.({ approved: false, scope: "once" });
      this.envRequests.get(id)?.({ saved: false, skipped: true, key: "" });
      this.questions.get(id)?.(null);
    }
    asks.clear();
  }

  private async runCall(c: { id: string; name: string; input: Record<string, unknown>; invalid?: string }, env: ToolEnv, turn: Turn, started?: (itemId: string) => void): Promise<ToolResult> {
    const def = toolNamed(c.name);
    const signal = this.abort?.signal;
    const id = uid();
    const label = def ? safeDescribe(() => def.describe(env, c.input), c.name) : c.name;
    const startedAt = Date.now();
    this.push({ kind: "tool", id, name: c.name, tier: def?.tier ?? "read", status: "running", label, input: c.input, startedAt });
    started?.(id);
    if (c.invalid) {
      this.patch(id, (i) => ({ ...i, status: "error", output: c.invalid, endedAt: Date.now() }) as TranscriptItem);
      return { id: c.id, name: c.name, content: `INVALID_JSON: ${c.invalid} Send the call again with valid JSON arguments.`, isError: true };
    }
    // The entries as they were before this call, to count the words it adds and removes.
    const prior = new Map(safely(() => env.store.groupChanges(), []).map((g) => [g.id, g.after]));
    const permissionMode = readSettings().permissionMode ?? "ask";
    const toolEnv: ToolEnv = {
      ...env,
      chatId: this.thread.id,
      permissionMode,
      approvedPaths: () => [...this.approvedPaths],
      noteWorkspaceCommit: (prevCommit?: string, commit?: string) => {
        if (prevCommit && !turn.firstWorkspacePrevCommit) turn.firstWorkspacePrevCommit = prevCommit;
        if (commit) turn.lastWorkspaceCommit = commit;
      },
      approveAction: (approval: Approval) => {
        if (signal?.aborted) return Promise.resolve(false);
        if (approval.sessionKey && this.approvedSessionKeys.has(approval.sessionKey)) {
          return Promise.resolve(true);
        }
        return new Promise<boolean>((resolve) => {
          this.patch(id, (i) => ({ ...i, status: "awaiting", approval }) as TranscriptItem);
          this.approvals.set(id, (decision) => {
            this.approvals.delete(id);
            if (decision.approved) this.rememberSessionApproval(approval, decision.scope);
            this.patch(id, (i) => ({ ...i, status: decision.approved ? "running" : "cancelled", ...(decision.approved ? {} : { label: approval.title }) }) as TranscriptItem);
            resolve(decision.approved);
          });
          this.touch();
          notifyBackground("OvertCMS Studio", approval.title, "input");
        });
      },
      askUser: (req: UserQuestionRequest) =>
        new Promise<UserQuestionAnswers | null>((resolve) => {
          if (signal?.aborted) return resolve(null);
          this.patch(id, (i) => ({ ...i, status: "awaiting", questionRequest: req }) as TranscriptItem);
          this.questions.set(id, (answers) => {
            this.questions.delete(id);
            this.patch(
              id,
              (i) => ({ ...i, status: answers ? "running" : "cancelled", label: answers ? "Answered" : "Skipped questions" }) as TranscriptItem,
            );
            resolve(answers);
          });
          this.touch();
          notifyBackground("OvertCMS Studio", req.title || "Input needed to continue.", "input");
        }),
      requestEnv: (req: EnvRequest) =>
        new Promise<{ saved: boolean; skipped?: boolean; key: string }>((resolve) => {
          if (signal?.aborted) return resolve({ saved: false, skipped: true, key: req.key });
          this.patch(id, (i) => ({ ...i, status: "awaiting", envRequest: req }) as TranscriptItem);
          this.envRequests.set(id, (res) => {
            this.envRequests.delete(id);
            this.patch(id, (i) => ({ ...i, status: res.saved ? "running" : "cancelled", label: res.saved ? `Saved ${req.key}` : `Skipped ${req.key}` }) as TranscriptItem);
            resolve({ ...res, key: req.key });
          });
          this.touch();
          notifyBackground("OvertCMS Studio", req.label || `Enter ${req.key}`, "input");
        }),
    };
    const effectiveSchemaTier = permissionMode === "full" ? "auto" : this.deps.schemaTier();
    const outcome = await runTool(c.name, c.input, toolEnv, {
      schemaTier: effectiveSchemaTier,
      user: this.deps.user(),
      approve: (approval: Approval, tab?: ArtifactTab) => {
        // Stopped while the card was being prepared.
        if (signal?.aborted) return Promise.resolve(false);
        if (approval.sessionKey && this.approvedSessionKeys.has(approval.sessionKey)) {
          return Promise.resolve(true);
        }
        return new Promise<boolean>((resolve) => {
          if (tab) this.openTab(tab);
          this.patch(id, (i) => ({ ...i, status: "awaiting", approval, ...(tab ? { tab: tab.id } : {}) }) as TranscriptItem);
          this.approvals.set(id, (decision) => {
            this.approvals.delete(id);
            if (decision.approved) this.rememberSessionApproval(approval, decision.scope);
            // Declined, the row names what was not done ("Publish 1 change"), not a result.
            this.patch(id, (i) => ({ ...i, status: decision.approved ? "running" : "cancelled", ...(decision.approved ? {} : { label: approval.title }) }) as TranscriptItem);
            resolve(decision.approved);
          });
          this.touch();
          notifyBackground("OvertCMS Studio", approval.title, "input");
        });
      },
    });
    if (outcome.ok) {
      const o = outcome.outcome;
      if (def?.tier === "draft" || def?.tier === "schema") {
        turn.changes++;
        if (c.name === "build_preview") {
          const builtOk = (o.output as { ok?: boolean } | null)?.ok !== false;
          if (builtOk) {
            turn.needsPreviewRebuild = false;
            turn.siteCodeChanged = false;
            reloadCanvases();
          }
        } else {
          turn.needsPreviewRebuild = true;
        }
        if (!["write_file", "edit_file", "delete_file", "build_preview", "request_env_var"].includes(c.name)) turn.contentChanged = true;
        if (["write_file", "edit_file", "delete_file"].includes(c.name)) {
          const p = typeof c.input.path === "string" ? c.input.path.trim() : "";
          if (p && !isLocalDocPath(p)) turn.siteCodeChanged = true;
          // Standalone Markdown documents preview in a doc tab and do not need a browser screenshot review.
          if (p.startsWith("src/") && !/\.(md|markdown)$/i.test(p)) turn.needsVisualReview = true;
        }
      }
      if (c.name === "review_page" || c.name === "browser_screenshot") {
        turn.needsVisualReview = false;
      }
      if (o.secret) this.secrets.set(id, o.secret);
      if (o.tab) this.openTab(o.tab);
      const output = JSON.stringify(o.output, null, 2);
      const subject = safely(() => subjectOf(env, c.name, c.input, o), undefined);
      const words = safely(() => {
        let added = 0;
        let removed = 0;
        for (const g of env.store.groupChanges()) {
          const was = prior.get(g.id) ?? g.before;
          if (was.data === g.after.data && was.removed === g.after.removed) continue;
          const w = entryWords(was, g.after);
          added += w.added;
          removed += w.removed;
        }
        return added || removed ? { added, removed } : undefined;
      }, undefined);
      const handoff =
        (o as { handoff?: HandoffCard }).handoff ??
        (c.name === "suggest_handoff" && o.output && typeof o.output === "object"
          ? (o.output as { handoff?: HandoffCard }).handoff
          : undefined);
      this.patch(id, (i) => ({ ...i, status: "done", label: o.summary, output, tab: o.tab?.id, endedAt: Date.now(), ...(subject ? { subject } : {}), ...(words ? { words } : {}), ...(handoff ? { handoff } : {}) }) as TranscriptItem);
      const formatted =
        c.name === "load_skill" && o.skillSource === "studio"
          ? asStudioSkill(o.output ?? "")
          : c.name === "inspect_reference"
            ? asData("inspect_reference", o.output ?? null)
            : c.name === "web_fetch"
              ? asData("web_fetch", o.output ?? null)
              : asData(`tool:${c.name}`, o.output ?? null);
      return { id: c.id, name: c.name, content: formatted, ...(o.images?.length ? { images: o.images } : {}) };
    }
    const error = redact(outcome.error);
    this.patch(id, (i) => ({ ...i, status: outcome.cancelled ? "cancelled" : "error", output: error, endedAt: Date.now() }) as TranscriptItem);
    return { id: c.id, name: c.name, content: error, isError: true };
  }
}

/** A reply that was cut short or refused, without its unfinished calls (they never ran). */
function withoutCalls(native: NativeReply | undefined): NativeReply | undefined {
  // The items of an OpenAI reply refer to each other: all or none go back.
  if (!native || native.provider === "openai" || !Array.isArray(native.content)) return native?.provider === "openai" ? undefined : native;
  const content = (native.content as { type?: string; functionCall?: unknown }[]).filter((b) => b.type !== "tool_use" && !b.functionCall);
  return content.length ? { ...native, content } : undefined;
}

function safely<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

function safeDescribe(fn: () => string, fallback: string): string {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

// The runtime of the app -------------------------------------------------------------------------------

const MAX_LIVE_RUNTIMES = 12;
const live = new Map<string, ChatRuntime>();
/** The project each live chat belongs to: two projects may have a site of the same name. */
const scopes = new Map<string, string>();

let running = 0;
let told: Promise<unknown> = Promise.resolve();
/** Counts the chats at work, so quitting warns until the last of them is done. */
function countRunning(by: 1 | -1) {
  running += by;
  if (!isDesktop()) return;
  // In order: an answer overtaken by a later one would leave the wrong state behind.
  told = told.then(() => desktop.setBusy(running > 0)).catch(() => undefined);
}

/** Disposes and removes a thread's runtime from memory (e.g. when the thread is deleted). */
export function evictRuntime(id: string) {
  const rt = live.get(id);
  if (!rt) return;
  rt.dispose();
  live.delete(id);
  scopes.delete(id);
}

/** Stops the chats running anywhere but on `site` of the project open now, so none of them writes to what is opened next. */
export function stopRuntimesElsewhere(site: string | null) {
  const scope = activeScopeId();
  for (const [id, rt] of live) if (rt.status === "running" && (rt.thread.site !== site || scopes.get(id) !== scope)) rt.stop(site === null ? "Stopped: switched to another project." : "Stopped: switched to another site.");
}

onThreadDeleted(evictRuntime);

const TITLE_SYSTEM =
  "Write a concise 3 to 6 word title summarizing this website editing chat. Return only the plain title — no quotes, no markdown, no prefixes, and no trailing period.";

async function generateAiThreadTitle(cfg: ProviderConfig, prompt: string, reply: string): Promise<string | null> {
  // Prefer the fastest cheap utility API model (works even for CLI-agent chats when any API key is saved).
  const target = utilityConfig() ?? (cfg.provider === "agent" ? null : { ...cfg, thinkingLevel: "off" as const, webSearch: false });
  if (!target) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12_000);
  try {
    const res = await streamReply(
      target,
      {
        system: TITLE_SYSTEM,
        messages: [{ role: "user", text: `User request: ${short(prompt, 320)}\nAssistant summary: ${short(reply, 320)}` }],
        tools: [],
      },
      () => {},
      ctrl.signal,
    );
    return res.text || null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const DESIGN_BUILD_INTENT = /\b(build|create|design|redesign|make|landing|homepage|home page|page|section|hero|pricing|portfolio|blog|site|website|form|layout|style|theme|navigation|header|footer)\b/i;
export const FULL_STACK_INTENT = /\b(e-?commerce|online store|shopping cart|checkout|sign[\s-]?up|log[\s-]?in|user accounts?|authentication|dashboard|saas app|database|backend|marketplace|web app|portal)\b/i;

export function shouldInjectBuildBrief(prompt: string): boolean {
  return DESIGN_BUILD_INTENT.test(prompt) && !FULL_STACK_INTENT.test(prompt);
}

/** Loads Core forms list once per turn with a strict 1-second timeout so digest never stalls on slow Core. */
async function loadFormsSnapshotForDigest(): Promise<{ forms?: import("../lib/types").Form[]; unknown?: boolean }> {
  if (!store.slug || !store.ready) return {};
  try {
    const api = siteApi(store.slug);
    const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), 1000));
    const list = await Promise.race([api.forms.list().catch(() => null), timeout]);
    if (Array.isArray(list)) return { forms: list };
    return { unknown: true };
  } catch {
    return { unknown: true };
  }
}

/** The site's API for as long as that site is the one open: a turn that outlives it reaches nothing. */
function onlyWhile<T extends object>(api: T, open: () => boolean): T {
  return new Proxy(api, {
    get(target, key, self) {
      if (!open()) throw new Error("The site this chat works on is no longer open.");
      return Reflect.get(target, key, self);
    },
  });
}

/** The real world: Studio's store and API, the saved provider settings, localStorage. */
export function appDeps(scope = activeScopeId()): LoopDeps {
  return {
    stream: streamReply,
    config: activeConfig,
    env: (compensate) => {
      const site = store.slug ?? "default";
      return envFor(store.writer(), onlyWhile(siteApi(site), () => activeScopeId() === scope && store.slug === site), compensate);
    },
    system: async (latestPrompt = "") => {
      const formsResult = await loadFormsSnapshotForDigest();
      const base = systemPrompt(digestOf(store, formsResult));
      if (isWorkspaceAvailable() && shouldInjectBuildBrief(latestPrompt)) {
        return `${base}\n\n${BUILD_BRIEF}`;
      }
      return base;
    },
    schemaTier: () => readSettings().schemaTier,
    user: () => store.user,
    ready: async (site) => {
      if (activeScopeId() !== scope) return false;
      if (store.slug !== site || !store.ready) {
        stopRuntimesElsewhere(site);
        if (isDesktop() && !isCloudMode()) {
          try {
            await desktop.setActiveSite(site);
          } catch {
            return false;
          }
        }
        await store.openSite(site);
      }
      return store.slug === site && store.ready;
    },
    beginGroup: (label, id, env) => env.store.beginGroup(label, id),
    endGroup: (env) => env.store.endGroup(),
    hasStep: (id) => store.hasStep(id),
    canUndoStep: (id) => store.canUndoStep(id),
    undoStep: (id) => store.undoStep(id),
    save: (t) => saveThread(t, scope),
    retryDelays: [2000, 6000, 15_000],
    generateTitle: generateAiThreadTitle,
    applyAutoTitle: (id, title, replace) => autoTitleThread(id, title, scope, replace),
  };
}

/** The runtime of a thread (one per thread while the page is open, bounded LRU for idle threads). */
export function runtimeFor(thread: Thread): ChatRuntime {
  let rt = live.get(thread.id);
  if (rt) {
    // Refresh LRU order.
    live.delete(thread.id);
    live.set(thread.id, rt);
    return rt;
  }
  const scope = activeScopeId();
  rt = new ChatRuntime(thread, appDeps(scope));
  live.set(thread.id, rt);
  scopes.set(thread.id, scope);
  if (live.size > MAX_LIVE_RUNTIMES) {
    for (const [id, candidate] of live) {
      if (live.size <= MAX_LIVE_RUNTIMES) break;
      if (id === thread.id || candidate.status === "running") continue;
      candidate.dispose();
      live.delete(id);
      scopes.delete(id);
    }
  }
  return rt;
}
