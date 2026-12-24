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
import { desktop, isDesktop } from "../desktop/desktop";
import { isCloudMode } from "../lib/cloud";
import { mediaSrc, siteApi } from "../lib/api";
import { looseEqual } from "../lib/patch";
import { store } from "../lib/store";
import { setSiteEnvVar } from "../lib/siteEnv";
import { isWorkspaceAvailable, workspaceApi, refreshPreview } from "../lib/workspace";
import { BUILD_BRIEF, digestOf, systemPrompt } from "./context";
import { approvalForAsk } from "./agentAsks";
import { activeConfig, agentLabel, readSettings, redact } from "./keys";
import { fetchMediaAsToolImage } from "./providers/images";
import { entryWords } from "./steps";
import { autoTitleThread, cleanAutoTitle, onThreadDeleted, saveThread } from "./threads";
import { streamReply } from "./providers";
import { pause, repairHistory, retryDelay, shortenHistory } from "./recover";
import { entrySubject, envFor, runTool, specsOf, subjectOf, toolNamed, toolsFor, type ToolEnv } from "./tools";
import { ProviderError, type AgentTurnMeta, type Approval, type ArtifactTab, type Attachment, type ChatMessage, type EditedEntry, type EnvRequest, type NativeReply, type PreviewView, type ProviderConfig, type StreamEvent, type Thread, type ToolImage, type ToolResult, type TranscriptItem } from "./types";

export const MAX_TURNS = 48;
/** Pictures that go with one message. */
const MAX_IMAGES = 12;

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
  beginGroup: (label: string, id: string) => void;
  endGroup: () => string | undefined;
  hasStep: (id: string) => boolean;
  undoStep: (id: string) => boolean;
  save: (t: Thread) => void;
  /** Waits before a request that failed for a passing reason (busy, rate limit, dropped connection) goes again. */
  retryDelays?: number[];
  /** Optional background AI title generator called after the first turn completes. */
  generateTitle?: (cfg: ProviderConfig, prompt: string, reply: string) => Promise<string | null>;
  /** Persists an automatically generated thread title without marking it as manually renamed. */
  applyAutoTitle?: (id: string, title: string) => boolean;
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
    studio_browser_screenshot: "Looking at the Canvas",
    studio_browser_console: "Reading page console",
    studio_load_skill: "Reading Studio playbook",
    studio_list_skills: "Listing Studio playbooks",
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
  /** Content or schema in Core changed (not only the site's code): the Canvas loads its page again. */
  contentChanged?: boolean;
  /** True when code under src/ changed since the last visual review (review_page / browser_screenshot). */
  needsVisualReview?: boolean;
  /** The turn's "Edited …" card, hidden once the turn is undone. */
  edits?: string;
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

export class ChatRuntime {
  thread: Thread;
  status: "idle" | "running" = "idle";
  /** Secrets Core showed once (a webhook's signing secret), by transcript item: never stored. */
  secrets = new Map<string, { label: string; value: string }>();
  private abort: AbortController | null = null;
  private approvals = new Map<string, (yes: boolean) => void>();
  private envRequests = new Map<string, (res: { saved: boolean; skipped?: boolean; key: string }) => void>();
  private lastTurn: Turn | null = null;
  private note: string | null = null;
  private listeners = new Set<() => void>();
  private version = 0;
  private rafId: number | null = null;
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
    if (save) this.deps.save(this.thread);
    this.emit();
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
    this.deps.save(this.thread);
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

  // Approvals -------------------------------------------------------------------------------------------

  /** Called by the Approval Card's buttons only. */
  approve(itemId: string) {
    this.approvals.get(itemId)?.(true);
  }
  decline(itemId: string) {
    this.approvals.get(itemId)?.(false);
  }

  /** Saves a requested build-time env var directly to encrypted storage without passing its value to the AI. */
  async submitEnvVar(itemId: string, key: string, value: string): Promise<void> {
    await setSiteEnvVar(key, value, this.thread.site);
    this.envRequests.get(itemId)?.({ saved: true, key });
  }
  skipEnvVar(itemId: string, key: string) {
    this.envRequests.get(itemId)?.({ saved: false, skipped: true, key });
  }

  // Undo ------------------------------------------------------------------------------------------------

  get canUndo(): boolean {
    const t = this.lastTurn;
    return this.status === "idle" && Boolean(t && ((t.stepId && this.deps.hasStep(t.stepId)) || t.compensations.length));
  }

  async undoLastTurn() {
    const t = this.lastTurn;
    if (!t || this.status !== "idle") return;
    if (t.stepId && !this.deps.undoStep(t.stepId)) {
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
    // Keep remaining failed compensations available for retry instead of silently dropping Undo (P2-9).
    if (remaining.length) {
      this.lastTurn = { ...t, stepId: undefined, compensations: remaining };
    } else {
      this.lastTurn = null;
      if (t.edits) this.patch(t.edits, (i) => ({ ...i, undone: true }) as TranscriptItem);
    }
    const keptCmsDrafts = Boolean(!t.stepId && t.contentChanged);
    this.note = failed.length
      ? `The person tried to undo your previous turn, but these changes were kept: ${failed.join(", ")}.`
      : keptCmsDrafts
        ? "The person undid the site code edits of your previous turn (CMS content drafts were kept)."
        : "The person undid every change of your previous turn; they are no longer there.";
    const doneMsg = failed.length
      ? remaining.length === t.compensations.length && !t.stepId
        ? `Could not undo the last AI turn: ${failed.join(", ")}.`
        : `Undid the last AI turn, except: ${failed.join(", ")}.`
      : keptCmsDrafts
        ? "Reverted site code edits from the last AI turn. CMS drafts made by the CLI were kept."
        : "Undid the last AI turn.";
    this.notice(doneMsg, failed.length ? "error" : "info");
    this.touch();
    if (isWorkspaceAvailable()) {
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
    if (reason) this.stopNotice = reason;
    this.abort?.abort();
    for (const resolve of this.approvals.values()) resolve(false);
    for (const resolve of this.envRequests.values()) resolve({ saved: false, skipped: true, key: "" });
  }

  /** Releases timers, pending approvals, listeners and in-memory secrets when a runtime is evicted or deleted. */
  dispose() {
    this.disposed = true;
    this.stop();
    if (this.rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.approvals.clear();
    this.envRequests.clear();
    this.secrets.clear();
    this.listeners.clear();
    this.lastTurn = null;
  }

  /** Runs a prompt to the end (or to Stop). */
  async send(text: string, attachments: Attachment[] = []): Promise<void> {
    if (this.status === "running" || !text.trim()) return;
    const cfg = this.deps.config();
    if (!cfg) {
      this.notice("Connect an AI key first.", "error");
      return;
    }
    const prompt = text.trim();
    const isFirstTurn = this.thread.messages.length === 0;
    this.push({ kind: "user", id: uid(), text: prompt, context: attachments.length ? attachments.map((a) => a.label) : undefined });
    // Immediate fallback title while the first turn runs (replaced by an AI title once it finishes).
    if (isFirstTurn) this.thread.title = short(prompt, 48);
    const described = (a: Attachment) =>
      a.kind === "element"
        ? `an element picked in the Canvas, "${a.label}" on ${a.path ?? "the page"}:\n${a.detail ?? ""}`
        : a.reference
          ? `reference image "${a.label}" (attached for visual inspiration only — study its layout, palette, typography, and mood; it is not in Core Media)`
          : `${a.kind} "${a.label}" (${a.path ? `entry id ${a.id}, at ${a.path}` : `id ${a.id}`})`;
    const context = attachments.length ? `\n\nAttached context: ${attachments.map(described).join("; ")}.` : "";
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
        const asset = store.assets.find((x) => x.id === a.id && x.kind === "image");
        if (asset) {
          const img = await fetchMediaAsToolImage(asset.id, asset.url || mediaSrc(asset.id)).catch(() => null);
          if (img) userImages.push(img);
          else unread++;
        }
      }
    }
    if (unread) this.notice(`${unread === 1 ? "1 image" : `${unread} images`} could not be shown to the model${userImages.length >= MAX_IMAGES ? ` (at most ${MAX_IMAGES} go with one message)` : ""}.`);
    this.thread.messages = [
      ...this.thread.messages,
      { role: "user", text: `${note}${prompt}${context}`, ...(userImages.length ? { images: userImages } : {}) },
    ];
    this.status = "running";
    this.abort = new AbortController();
    const signal = this.abort.signal;
    this.touch();

    if (!(await this.deps.ready(this.thread.site))) {
      this.notice("This site could not be opened.", "error");
      this.status = "idle";
      this.touch();
      return;
    }
    const turnId = `ai-${uid()}`;
    const turn: Turn = { compensations: [], changes: 0 };
    const env = this.deps.env((label, undo) => turn.compensations.push({ label, undo }));
    this.deps.beginGroup(`AI: ${short(prompt, 40)}`, turnId);
    try {
      await this.loop(cfg, signal, turn, env, prompt);
    } finally {
      const changed = safely(() => env.store.groupChanges(), []);
      turn.stepId = this.deps.endGroup();
      const entries = turn.stepId ? safely(() => editedEntries(env, changed), []) : [];
      if (entries.length) {
        turn.edits = uid();
        this.push({ kind: "edits", id: turn.edits, entries });
      }
      if (turn.stepId || turn.compensations.length) this.lastTurn = turn;
      // Keep the static live canvas immediately synced whenever CMS content or code changed without a rebuild.
      if (turn.needsPreviewRebuild && isWorkspaceAvailable()) {
        void refreshPreview({ content: Boolean(turn.contentChanged) });
      }
      this.abort = null;
      this.approvals.clear();
      this.status = "idle";
      this.touch();
      if (isFirstTurn && !signal.aborted && !this.thread.renamed && this.deps.generateTitle) {
        const lastReply = [...this.thread.items].reverse().find((i): i is Extract<TranscriptItem, { kind: "assistant" }> => i.kind === "assistant" && Boolean(i.text.trim()))?.text ?? "";
        if (lastReply) void this.retitlize(cfg, prompt, lastReply);
      }
    }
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
      if (!this.deps.applyAutoTitle) this.deps.save(this.thread);
      this.emit();
    } catch {
      // Keep the first-message fallback title on any transient provider error.
    }
  }

  private async loop(cfg: ProviderConfig, signal: AbortSignal, turn: Turn, env: ToolEnv, latestPrompt = "") {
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
    for (let step = 0; step < MAX_TURNS; step++) {
      if (step === 24) {
        this.notice("Still working through a multi-step build…");
      }
      let item: string | null = null;
      let segmentText = "";
      let streamed = "";
      let activeCliToolItem: string | null = null;
      const cliTools = new Map<string, string>();
      const asks = new Set<string>();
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
          return;
        }
        if (e.type === "toolDone" && cfg.provider === "agent") {
          finishCliTool(e.id, Boolean(e.isError));
          return;
        }
        if (e.type === "ask") {
          item = null;
          segmentText = "";
          void this.askFor(cfg, e, env, asks);
          return;
        }
        if (e.type === "notice") {
          this.notice(e.text);
          return;
        }
        if (e.type !== "text") return;
        finishAllCliTools();
        streamed += e.text;
        segmentText += e.text;
        if (!item) {
          item = uid();
          this.push({ kind: "assistant", id: item, text: segmentText });
        } else this.patch(item, (i) => ({ ...i, text: segmentText }) as TranscriptItem, true);
      };
      let reply;
      try {
        reply = await this.deps.stream(cfg, { system: frozenSystem, messages: this.thread.messages, tools: availableTools }, onEvent, signal);
        if (retryNote) this.drop(retryNote);
        retryNote = null;
        retries = 0;
      } catch (err) {
        finishAllCliTools();
        this.dropAsks(asks);
        let e = err instanceof ProviderError ? err : new ProviderError(redact(err instanceof Error ? err.message : String(err)));
        const abortedMeta = (err as { agentMeta?: AgentTurnMeta } | null)?.agentMeta;
        if (abortedMeta?.workspaceChanged && abortedMeta.prevCommit) {
          const sha = abortedMeta.prevCommit;
          const afterSha = abortedMeta.commit ?? null;
          const kept = abortedMeta.keptFiles;
          turn.compensations.push({
            label: abortedMeta.siteCodeChanged === false ? "Revert local document edits" : "Revert site code edits",
            undo: async () => {
              await workspaceApi.revert(sha, afterSha, false, kept);
              await refreshPreview();
            },
          });
        }
        if (abortedMeta?.coreChanged) {
          turn.contentChanged = true;
          turn.needsPreviewRebuild = true;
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
        if (e.kind === "aborted") {
          const msg = this.stopNotice ?? "Stopped.";
          this.stopNotice = null;
          this.notice(msg);
        } else this.notice(redact(e.message, [cfg.key]), "error");
        return;
      }
      finishAllCliTools();
      this.dropAsks(asks);
      if (reply.agentMeta?.workspaceChanged && reply.agentMeta.prevCommit) {
        const sha = reply.agentMeta.prevCommit;
        const afterSha = reply.agentMeta.commit ?? null;
        const kept = reply.agentMeta.keptFiles;
        turn.compensations.push({
          label: reply.agentMeta.siteCodeChanged === false ? "Revert local document edits" : "Revert site code edits",
          undo: async () => {
            await workspaceApi.revert(sha, afterSha, false, kept);
            await refreshPreview();
          },
        });
      }
      if (reply.agentMeta?.changedDocs?.length) {
        const docPath = reply.agentMeta.changedDocs[0]!;
        this.openTab({ id: `doc:${docPath}`, kind: "document", title: docPath.split("/").pop() || docPath, path: docPath });
      }
      if (reply.agentMeta?.coreChanged) {
        turn.contentChanged = true;
        turn.needsPreviewRebuild = true;
        void store.load().catch(() => undefined);
      }
      if (!streamed && reply.text) this.push({ kind: "assistant", id: uid(), text: reply.text });
      // A reply cut short or refused runs no tool: its calls are dropped from the history too.
      const runnable = reply.stop !== "max_tokens" && reply.stop !== "refusal";
      const calls = runnable ? reply.toolCalls : [];
      const native = runnable ? reply.native : withoutCalls(reply.native);
      const message: ChatMessage = { role: "assistant", text: reply.text, toolCalls: calls, ...(native ? { native } : {}) };
      if (reply.text || calls.length || native) this.thread.messages = [...this.thread.messages, message];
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
      for (const c of calls) {
        if (signal.aborted) {
          results.push({ id: c.id, name: c.name, content: "Stopped by the person before it ran.", isError: true });
          continue;
        }
        results.push(await this.runCall(c, env, turn));
      }
      this.thread.messages = [...this.thread.messages, { role: "tool", results }];
      this.touch();
      if (signal.aborted) {
        const msg = this.stopNotice ?? "Stopped.";
        this.stopNotice = null;
        this.notice(msg);
        return;
      }
    }
    this.notice(`Stopped after ${MAX_TURNS} steps. Say "continue" to go on.`);
  }

  /** Shows a local agent's question as the card an API-key model's call gets, and sends the answer back. */
  private async askFor(cfg: ProviderConfig, e: Extract<StreamEvent, { type: "ask" }>, env: ToolEnv, asks: Set<string>) {
    const id = uid();
    const who = agentLabel(cfg.agentId ?? cfg.model);
    if (e.tool === "request_env_var") {
      const out = await this.runCall({ id, name: e.tool, input: e.input }, env, { compensations: [], changes: 0 }, (itemId) => asks.add(itemId));
      e.answer(!out.isError, out.content);
      return;
    }
    const approval = approvalForAsk(env.store, who, e.tool, e.input);
    asks.add(id);
    this.push({ kind: "tool", id, name: e.tool, tier: "high", status: "awaiting", label: approval.title, input: e.input, approval, startedAt: Date.now() });
    this.touch();
    const yes = await new Promise<boolean>((resolve) => this.approvals.set(id, resolve));
    this.approvals.delete(id);
    asks.delete(id);
    this.patch(id, (i) => ({ ...i, status: yes ? "done" : "cancelled", label: yes ? `Approved: ${approval.title}` : approval.title, endedAt: Date.now() }) as TranscriptItem);
    e.answer(yes);
  }

  /** The agent is gone: cards it still waited on are over. */
  private dropAsks(asks: Set<string>) {
    for (const id of asks) {
      this.approvals.get(id)?.(false);
      this.envRequests.get(id)?.({ saved: false, skipped: true, key: "" });
    }
    asks.clear();
  }

  private async runCall(c: { id: string; name: string; input: Record<string, unknown>; invalid?: string }, env: ToolEnv, turn: Turn, started?: (itemId: string) => void): Promise<ToolResult> {
    const def = toolNamed(c.name);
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
    const toolEnv: ToolEnv = {
      ...env,
      requestEnv: (req: EnvRequest) =>
        new Promise<{ saved: boolean; skipped?: boolean; key: string }>((resolve) => {
          this.patch(id, (i) => ({ ...i, status: "awaiting", envRequest: req }) as TranscriptItem);
          this.envRequests.set(id, (res) => {
            this.envRequests.delete(id);
            this.patch(id, (i) => ({ ...i, status: res.saved ? "running" : "cancelled", label: res.saved ? `Saved ${req.key}` : `Skipped ${req.key}` }) as TranscriptItem);
            resolve({ ...res, key: req.key });
          });
          this.touch();
        }),
    };
    const outcome = await runTool(c.name, c.input, toolEnv, {
      schemaTier: this.deps.schemaTier(),
      user: this.deps.user(),
      approve: (approval: Approval, tab?: ArtifactTab) =>
        new Promise<boolean>((resolve) => {
          if (tab) this.openTab(tab);
          this.patch(id, (i) => ({ ...i, status: "awaiting", approval, ...(tab ? { tab: tab.id } : {}) }) as TranscriptItem);
          this.approvals.set(id, (yes) => {
            this.approvals.delete(id);
            // Declined, the row names what was not done ("Publish 1 change"), not a result.
            this.patch(id, (i) => ({ ...i, status: yes ? "running" : "cancelled", ...(yes ? {} : { label: approval.title }) }) as TranscriptItem);
            resolve(yes);
          });
          this.touch();
        }),
    });
    if (outcome.ok) {
      const o = outcome.outcome;
      if (def?.tier === "draft" || def?.tier === "schema") {
        turn.changes++;
        if (c.name === "build_preview") turn.needsPreviewRebuild = false;
        else turn.needsPreviewRebuild = true;
        if (!["write_file", "edit_file", "delete_file", "build_preview", "request_env_var"].includes(c.name)) turn.contentChanged = true;
        if (["write_file", "edit_file", "delete_file"].includes(c.name)) {
          const p = typeof c.input.path === "string" ? c.input.path.trim() : "";
          // Standalone Markdown documents preview in a doc tab and do not need a browser screenshot review (B7).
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
      this.patch(id, (i) => ({ ...i, status: "done", label: o.summary, output, tab: o.tab?.id, endedAt: Date.now(), ...(subject ? { subject } : {}), ...(words ? { words } : {}) }) as TranscriptItem);
      const formatted = c.name === "load_skill" && o.skillSource === "studio" ? asStudioSkill(o.output ?? "") : asData(`tool:${c.name}`, o.output ?? null);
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

/** Disposes and removes a thread's runtime from memory (e.g. when the thread is deleted). */
export function evictRuntime(id: string) {
  const rt = live.get(id);
  if (!rt) return;
  rt.dispose();
  live.delete(id);
}

/** Stops any running chats belonging to other sites when switching sites so tool calls cannot land in the wrong site. */
export function stopRuntimesExceptSite(activeSite: string) {
  for (const rt of live.values()) {
    if (rt.status === "running" && rt.thread.site !== activeSite) {
      rt.stop("Stopped: switched to another site.");
    }
  }
}

onThreadDeleted(evictRuntime);

const TITLE_SYSTEM =
  "Write a concise 3 to 6 word title summarizing this website editing chat. Return only the plain title — no quotes, no markdown, no prefixes, and no trailing period.";

async function generateAiThreadTitle(cfg: ProviderConfig, prompt: string, reply: string): Promise<string | null> {
  // Never spawn a second CLI coding agent in the site folder just to generate a chat title.
  if (cfg.provider === "agent") return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12_000);
  try {
    const res = await streamReply(
      cfg,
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

/** The real world: Studio's store and API, the saved provider settings, localStorage. */
export function appDeps(): LoopDeps {
  return {
    stream: streamReply,
    config: activeConfig,
    env: (compensate) => envFor(store, siteApi(store.slug ?? "default"), compensate),
    system: async (latestPrompt = "") => {
      const formsResult = await loadFormsSnapshotForDigest();
      const base = systemPrompt(digestOf(store, formsResult));
      if (isWorkspaceAvailable() && DESIGN_BUILD_INTENT.test(latestPrompt)) {
        return `${base}\n\n${BUILD_BRIEF}`;
      }
      return base;
    },
    schemaTier: () => readSettings().schemaTier,
    user: () => store.user,
    ready: async (site) => {
      if (store.slug !== site || !store.ready) {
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
    beginGroup: (label, id) => store.beginGroup(label, id),
    endGroup: () => store.endGroup(),
    hasStep: (id) => store.hasStep(id),
    undoStep: (id) => store.undoStep(id),
    save: saveThread,
    retryDelays: [2000, 6000, 15_000],
    generateTitle: generateAiThreadTitle,
    applyAutoTitle: autoTitleThread,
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
  rt = new ChatRuntime(thread, appDeps());
  live.set(thread.id, rt);
  if (live.size > MAX_LIVE_RUNTIMES) {
    for (const [id, candidate] of live) {
      if (live.size <= MAX_LIVE_RUNTIMES) break;
      if (id === thread.id || candidate.status === "running") continue;
      candidate.dispose();
      live.delete(id);
    }
  }
  return rt;
}
