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
import { siteApi } from "../lib/api";
import { looseEqual } from "../lib/patch";
import { store } from "../lib/store";
import { isWorkspaceAvailable, workspaceApi, refreshPreview } from "../lib/workspace";
import { digestOf, systemPrompt } from "./context";
import { activeConfig, readSettings, redact } from "./keys";
import { entryWords } from "./steps";
import { autoTitleThread, cleanAutoTitle, saveThread } from "./threads";
import { streamReply } from "./providers";
import { entrySubject, envFor, runTool, specsOf, subjectOf, toolNamed, toolsFor, type ToolEnv } from "./tools";
import { ProviderError, type Approval, type ArtifactTab, type Attachment, type ChatMessage, type EditedEntry, type PreviewView, type ProviderConfig, type StreamEvent, type Thread, type ToolResult, type TranscriptItem } from "./types";

export const MAX_TURNS = 24;

// Threads live in ./threads (the sidebar reads them without this module).
export { listThreads, loadThread, newThread, saveThread, SITE_CAP, THREADS_PREFIX, type ThreadMeta } from "./threads";

// Data delimiters ------------------------------------------------------------------------------------

/** A tool result as the model gets it: data, inside delimiters it cannot close early. */
export function asData(source: string, value: unknown): string {
  const body = typeof value === "string" ? value : JSON.stringify(value);
  return `<data source="${source}">\n${body.replace(/<\/?data/gi, (m) => m.replace("<", "<\\"))}\n</data>`;
}

// The loop -------------------------------------------------------------------------------------------

/** What the loop needs from the world, replaceable in tests. */
export interface LoopDeps {
  stream: typeof streamReply;
  config: () => ProviderConfig | null;
  env: (compensate: ToolEnv["compensate"]) => ToolEnv;
  system: () => string;
  schemaTier: () => "confirm" | "auto";
  user: () => Parameters<typeof toolsFor>[0];
  /** Opens a site before a prompt runs on it. */
  ready: (site: string) => Promise<boolean>;
  beginGroup: (label: string, id: string) => void;
  endGroup: () => string | undefined;
  hasStep: (id: string) => boolean;
  undoStep: (id: string) => boolean;
  save: (t: Thread) => void;
  /** Optional background AI title generator called after the first turn completes. */
  generateTitle?: (cfg: ProviderConfig, prompt: string, reply: string) => Promise<string | null>;
  /** Persists an automatically generated thread title without marking it as manually renamed. */
  applyAutoTitle?: (id: string, title: string) => boolean;
}

const uid = () => Math.random().toString(36).slice(2, 10);
const short = (s: string, n = 60) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

interface Turn {
  stepId?: string;
  compensations: { label: string; undo: () => Promise<void> }[];
  changes: number;
  /** True when a draft or workspace edit landed after the last build_preview so we refresh the live canvas cleanly. */
  needsPreviewRebuild?: boolean;
  /** Content or schema in Core changed (not only the site's code): the Canvas loads its page again. */
  contentChanged?: boolean;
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
  private lastTurn: Turn | null = null;
  private note: string | null = null;
  private listeners = new Set<() => void>();
  private version = 0;
  private rafId: number | null = null;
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
    this.thread = { ...this.thread, updatedAt: Date.now() };
    if (save) this.deps.save(this.thread);
    this.emit();
  }

  private push(item: TranscriptItem) {
    this.thread.items = [...this.thread.items, item];
    this.touch(false);
  }
  private patch(id: string, fn: (i: TranscriptItem) => TranscriptItem, smooth = false) {
    this.thread.items = this.thread.items.map((i) => (i.id === id ? fn(i) : i));
    if (smooth) this.emitSoon();
    else this.emit();
  }
  private notice(text: string, tone: "error" | "info" = "info") {
    this.push({ kind: "notice", id: uid(), text, tone });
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

  // Undo ------------------------------------------------------------------------------------------------

  get canUndo(): boolean {
    const t = this.lastTurn;
    return this.status === "idle" && Boolean(t && ((t.stepId && this.deps.hasStep(t.stepId)) || t.compensations.length));
  }

  async undoLastTurn() {
    const t = this.lastTurn;
    if (!t || this.status !== "idle") return;
    this.lastTurn = null;
    if (t.stepId && !this.deps.undoStep(t.stepId)) {
      this.notice("Some of those entries were edited again since, so the AI turn was not undone. Use Undo in the editor instead.", "error");
      return;
    }
    const failed: string[] = [];
    for (const c of [...t.compensations].reverse()) {
      try {
        await c.undo();
      } catch {
        failed.push(c.label);
      }
    }
    if (t.edits) this.patch(t.edits, (i) => ({ ...i, undone: true }) as TranscriptItem);
    this.note = "The person undid every change of your previous turn; they are no longer there.";
    this.notice(failed.length ? `Undid the last AI turn, except: ${failed.join(", ")}.` : "Undid the last AI turn.", failed.length ? "error" : "info");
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

  stop() {
    this.abort?.abort();
    for (const resolve of this.approvals.values()) resolve(false);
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
    const described = (a: Attachment) => (a.kind === "element" ? `an element picked in the Canvas, "${a.label}" on ${a.path ?? "the page"}:\n${a.detail ?? ""}` : `${a.kind} "${a.label}" (${a.path ? `entry id ${a.id}, at ${a.path}` : `id ${a.id}`})`);
    const context = attachments.length ? `\n\nAttached context: ${attachments.map(described).join("; ")}.` : "";
    const note = this.note ? `(${this.note})\n\n` : "";
    this.note = null;
    this.thread.messages = [...this.thread.messages, { role: "user", text: `${note}${prompt}${context}` }];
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
      await this.loop(cfg, signal, turn, env);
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
    if (!this.deps.generateTitle || this.thread.renamed) return;
    try {
      const raw = await this.deps.generateTitle(cfg, prompt, replyText);
      const next = raw ? cleanAutoTitle(raw) : "";
      if (!next || this.thread.renamed) return;
      const applied = this.deps.applyAutoTitle ? this.deps.applyAutoTitle(this.thread.id, next) : true;
      if (!applied) return;
      this.thread = { ...this.thread, title: next };
      if (!this.deps.applyAutoTitle) this.deps.save(this.thread);
      this.emit();
    } catch {
      // Keep the first-message fallback title on any transient provider error.
    }
  }

  private async loop(cfg: ProviderConfig, signal: AbortSignal, turn: Turn, env: ToolEnv) {
    for (let step = 0; step < MAX_TURNS; step++) {
      let item: string | null = null;
      let streamed = "";
      const onEvent = (e: StreamEvent) => {
        if (e.type !== "text") return;
        streamed += e.text;
        if (!item) {
          item = uid();
          this.push({ kind: "assistant", id: item, text: streamed });
        } else this.patch(item, (i) => ({ ...i, text: streamed }) as TranscriptItem, true);
      };
      let reply;
      try {
        reply = await this.deps.stream(cfg, { system: this.deps.system(), messages: this.thread.messages, tools: specsOf(toolsFor(this.deps.user())) }, onEvent, signal);
      } catch (err) {
        const e = err instanceof ProviderError ? err : new ProviderError(redact(err instanceof Error ? err.message : String(err)));
        if (streamed) this.thread.messages = [...this.thread.messages, { role: "assistant", text: streamed, toolCalls: [] }];
        if (e.kind === "aborted") this.notice("Stopped.");
        else this.notice(redact(e.message, [cfg.key]), "error");
        return;
      }
      if (!item && reply.text) this.push({ kind: "assistant", id: uid(), text: reply.text });
      // A reply cut short or refused runs no tool: its calls are dropped from the history too.
      const runnable = reply.stop !== "max_tokens" && reply.stop !== "refusal";
      const calls = runnable ? reply.toolCalls : [];
      const native = reply.native && !runnable && Array.isArray(reply.native.content) ? { ...reply.native, content: (reply.native.content as { type?: string; functionCall?: unknown }[]).filter((b) => b.type !== "tool_use" && !b.functionCall) } : reply.native;
      const message: ChatMessage = { role: "assistant", text: reply.text, toolCalls: calls, ...(native ? { native } : {}) };
      if (reply.text || calls.length || native) this.thread.messages = [...this.thread.messages, message];
      this.touch();
      if (reply.stop === "refusal") {
        this.notice("The model declined to continue.", "error");
        return;
      }
      if (reply.stop === "max_tokens") {
        this.notice("The reply was cut short. Ask to continue.", "error");
        return;
      }
      if (!calls.length) return;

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
        this.notice("Stopped.");
        return;
      }
    }
    this.notice(`Stopped after ${MAX_TURNS} steps. Say "continue" to go on.`);
  }

  private async runCall(c: { id: string; name: string; input: Record<string, unknown>; invalid?: string }, env: ToolEnv, turn: Turn): Promise<ToolResult> {
    const def = toolNamed(c.name);
    const id = uid();
    const label = def ? safeDescribe(() => def.describe(env, c.input), c.name) : c.name;
    const startedAt = Date.now();
    this.push({ kind: "tool", id, name: c.name, tier: def?.tier ?? "read", status: "running", label, input: c.input, startedAt });
    if (c.invalid) {
      this.patch(id, (i) => ({ ...i, status: "error", output: c.invalid, endedAt: Date.now() }) as TranscriptItem);
      return { id: c.id, name: c.name, content: `INVALID_JSON: ${c.invalid} Send the call again with valid JSON arguments.`, isError: true };
    }
    // The entries as they were before this call, to count the words it adds and removes.
    const prior = new Map(safely(() => env.store.groupChanges(), []).map((g) => [g.id, g.after]));
    const outcome = await runTool(c.name, c.input, env, {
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
        if (!["write_file", "edit_file", "delete_file", "build_preview"].includes(c.name)) turn.contentChanged = true;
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
      return { id: c.id, name: c.name, content: asData(`tool:${c.name}`, o.output ?? null), ...(o.images?.length ? { images: o.images } : {}) };
    }
    const error = redact(outcome.error);
    this.patch(id, (i) => ({ ...i, status: outcome.cancelled ? "cancelled" : "error", output: error, endedAt: Date.now() }) as TranscriptItem);
    return { id: c.id, name: c.name, content: error, isError: true };
  }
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

const live = new Map<string, ChatRuntime>();

const TITLE_SYSTEM =
  "Write a concise 3 to 6 word title summarizing this website editing chat. Return only the plain title — no quotes, no markdown, no prefixes, and no trailing period.";

async function generateAiThreadTitle(cfg: ProviderConfig, prompt: string, reply: string): Promise<string | null> {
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

/** The real world: Studio's store and API, the saved provider settings, localStorage. */
export function appDeps(): LoopDeps {
  return {
    stream: streamReply,
    config: activeConfig,
    env: (compensate) => envFor(store, siteApi(store.slug ?? "default"), compensate),
    system: () => systemPrompt(digestOf(store)),
    schemaTier: () => readSettings().schemaTier,
    user: () => store.user,
    ready: async (site) => {
      if (store.slug !== site || !store.ready) await store.openSite(site);
      return store.slug === site && store.ready;
    },
    beginGroup: (label, id) => store.beginGroup(label, id),
    endGroup: () => store.endGroup(),
    hasStep: (id) => store.hasStep(id),
    undoStep: (id) => store.undoStep(id),
    save: saveThread,
    generateTitle: generateAiThreadTitle,
    applyAutoTitle: autoTitleThread,
  };
}

/** The runtime of a thread (one per thread while the page is open). */
export function runtimeFor(thread: Thread): ChatRuntime {
  let rt = live.get(thread.id);
  if (!rt) {
    rt = new ChatRuntime(thread, appDeps());
    live.set(thread.id, rt);
  }
  return rt;
}
