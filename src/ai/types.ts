/**
 * The AI chat's shapes, shared by the providers, the runtime, the tools and the chat's interface.
 * Everything here stays in the browser: keys in keys.ts, threads in localStorage (runtime.ts).
 */
import type { ImportSummary, VisibilityArtifact } from "../lib/types";

/** "demo" is the scripted assistant (providers/demo.ts): no key, no provider. "agent" is a signed-in local CLI account on desktop. */
export type ProviderId = "anthropic" | "openai" | "gemini" | "deepseek" | "openrouter" | "custom" | "agent" | "demo";

/** Selectable reasoning / thinking effort levels supported by modern models and local CLI accounts. */
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** Token & context window fill reported by a provider or local AI account. */
export interface ContextUsage {
  usedTokens: number;
  maxTokens?: number;
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
}

/** Subscription or provider quota window status. */
export interface RateLimitInfo {
  windowLabel: string;
  usedPercent: number;
  /** Epoch milliseconds when the window resets, if known. */
  resetsAt?: number;
}

/** A persisted image attached to a user turn (served from disk on desktop or media API). */
export interface UserMediaAttachment {
  url: string;
  label: string;
  mediaType?: string;
}

/**
 * Execution permission mode for Studio turns: Ask prompts before sensitive/outside actions; Full access runs
 * without routine prompts, and connected CLIs without their own checks (only Studio's file tools still refuse
 * credential paths). In both, the site's code runs on this computer, with the person's access, when it is shown or built.
 */
export type PermissionMode = "ask" | "full";

/** Scope of a user's approval decision. */
export type ApprovalScope = "once" | "session";

/** Per-file diff count returned for a completed turn snapshot. */
export interface TurnDiffFile {
  path: string;
  added: number;
  removed: number;
  binary?: boolean;
}

/** Compact summary of code changes made in a single turn. */
export interface TurnDiffSummary {
  fromCommit: string;
  toCommit: string;
  fileCount: number;
  totalAdded: number;
  totalRemoved: number;
  files: TurnDiffFile[];
}

export interface UserQuestionOption {
  label: string;
  description?: string;
}

export interface UserQuestion {
  id: string;
  question: string;
  multiSelect?: boolean;
  options?: UserQuestionOption[];
}

export interface UserQuestionRequest {
  title?: string;
  questions: UserQuestion[];
}

export type UserQuestionAnswers = Record<string, string | string[]>;

export interface QueuedPrompt {
  id: string;
  text: string;
  attachments: Attachment[];
  createdAt: number;
}

/** One selectable model returned by a connected provider or local AI account. */
export interface ModelOption {
  id: string;
  name: string;
  /** Optional grouping label (e.g. "Anthropic", "OpenAI", or OpenCode's sub-provider). */
  group?: string;
  /** Selectable thinking levels; omitted/empty when the model does not expose thinking-level controls. */
  thinkingLevels?: ThinkingLevel[];
  defaultThinkingLevel?: ThinkingLevel;
  contextWindow?: number;
}

/** What the chat needs to call a provider: the provider, its key (never stored here) and model. */
export interface ProviderConfig {
  provider: ProviderId;
  /** The API key; optional for a custom OpenAI-compatible server. */
  key?: string;
  /** Model id for API providers, or selected model id (e.g. "opencode/claude-sonnet-5-5") for local agents. */
  model: string;
  /** When `provider === "agent"`, the connected local CLI account id ("claude", "codex", "opencode", etc.). */
  agentId?: string;
  /** Selected thinking / reasoning level when supported by the active model. */
  thinkingLevel?: ThinkingLevel;
  /** Custom OpenAI-compatible servers: their base URL, e.g. http://localhost:11434/v1. */
  baseUrl?: string;
  /** Enable native provider web search where the provider supports it (Anthropic, OpenRouter). */
  webSearch?: boolean;
}

/** A JSON Schema, as the tools describe their input to the model. */
export interface JsonSchema {
  type?: string | string[];
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: (string | number | boolean)[];
  additionalProperties?: boolean | JsonSchema;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
}

/** A tool offered to the model. */
export interface ToolSpec {
  name: string;
  description: string;
  input_schema: JsonSchema;
}

/** A tool the model asked to run. `invalid` is set when its arguments were not valid JSON. */
export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
  invalid?: string;
}

/** A picture a tool returns (the Canvas's screenshot), base64. */
export interface ToolImage {
  mediaType: string;
  data: string;
}

export interface ToolResult {
  id: string;
  name: string;
  /** Sent to the model as data, inside delimiters (runtime.ts). */
  content: string;
  isError?: boolean;
  /** Pictures for models that see them (only the latest few are sent; never saved with the chat). */
  images?: ToolImage[];
}

/** Why a model stopped. */
export type StopReason =
  | "end_turn"
  | "tool_use"
  | "max_tokens"
  | "refusal"
  /** The provider paused a long turn of its own (Anthropic's web search): send the reply back as it is to go on. */
  | "pause"
  | "other";

/** A provider's own form of a reply, sent back unchanged so the model keeps its reasoning. */
export interface NativeReply {
  provider: ProviderId;
  content: unknown;
  /** The model that wrote it: encrypted reasoning only goes back to that one. */
  model?: string;
  /** What came before it, as a fingerprint: Claude refuses reasoning whose conversation changed since. */
  prefix?: string;
}

/** The conversation as the providers see it, in a form each adapter translates. */
export type ChatMessage =
  | { role: "user"; text: string; /** The transcript line this prompt was typed in; none when Studio wrote it itself. */ itemId?: string; /** Reference or attached images (sent to vision models; never stored in localStorage). */ images?: ToolImage[] }
  | {
      role: "assistant";
      text: string;
      toolCalls: ToolCall[];
      /** The provider's own content blocks, replayed unchanged (thinking signatures, Gemini's thought signatures). */
      native?: NativeReply;
      /** The local agent's own session this reply was given in. */
      session?: string;
    }
  | { role: "tool"; results: ToolResult[] };

/** Metadata returned by a local CLI coding agent turn (workspace snapshot SHAs + Core change signal). */
export interface AgentTurnMeta {
  workspaceChanged?: boolean;
  siteCodeChanged?: boolean;
  changedDocs?: string[];
  coreChanged?: boolean;
  prevCommit?: string | null;
  commit?: string | null;
  /** Files someone else changed while the turn ran: its Undo leaves them. */
  keptFiles?: string[];
  /** Provider-native session/thread identifier for resuming multi-turn chats without re-flattening history. */
  sessionId?: string | null;
  /** True when the provider rejected a stale resume session ID so Studio retries cleanly with full history. */
  sessionInvalid?: boolean;
  /** Per-file line stats for changes made during this turn. */
  diffSummary?: TurnDiffSummary | null;
}

/** One model reply, as a provider adapter assembled it from the stream. */
export interface AssistantTurn {
  text: string;
  toolCalls: ToolCall[];
  stop: StopReason;
  native?: NativeReply;
  agentMeta?: AgentTurnMeta;
}

export interface HandoffCard {
  headline: string;
  summary: string;
  handoffPrompt: string;
  marketingPrompt: string;
  recommendedPlatform?: string;
}

/** Streamed pieces of a reply, for the chat to show as they come. */
export type StreamEvent =
  | { type: "text"; text: string }
  | { type: "thinking" }
  /** Something the person should know about this request (their images could not be shown to the model). */
  | { type: "notice"; text: string }
  | { type: "tool"; id: string; name: string; input?: Record<string, unknown> }
  | { type: "toolDone"; id: string; isError?: boolean }
  /** A local agent waits for the person: an action to approve, a question to answer, or a value to enter. */
  | { type: "ask"; tool: string; input: Record<string, unknown>; answer: (approved: boolean, result?: string, scope?: ApprovalScope) => void }
  | { type: "handoff"; handoff: HandoffCard }
  | { type: "toolInput"; id: string; partial: string }
  | { type: "usage"; usage: ContextUsage }
  | { type: "rateLimit"; limit: RateLimitInfo };

export interface ProviderRequest {
  system: string;
  messages: ChatMessage[];
  tools: ToolSpec[];
  maxTokens?: number;
  /** Optional local-agent execution metadata (native session resume, permission mode, extra folders, attached files). */
  agentOptions?: {
    runId?: string;
    /** The chat the turn is part of: the site's undo history notes whose work it is. */
    chatId?: string;
    permissionMode?: PermissionMode;
    resumeSessionId?: string | null;
    /** The first of `messages` the resumed session has not seen. */
    resumeFrom?: number;
    /** Files and folders outside the site the person let this chat read. */
    extraDirs?: string[];
    fileAttachments?: Array<{
      filename: string;
      localPath?: string;
      textContent?: string;
      mimeType?: string;
    }>;
  };
}

/** A provider's answer that is not a reply: short, plain, and redacted (keys.ts). */
export class ProviderError extends Error {
  constructor(
    message: string,
    readonly status = 0,
    /** "quota": the plan or balance is used up (waiting does not help); "context": the conversation is too long. */
    readonly kind: "auth" | "forbidden" | "rate" | "quota" | "network" | "notFound" | "busy" | "bad" | "context" | "aborted" = "bad",
    /** The provider's own words (redacted), and how long it asked to wait. */
    readonly info: { detail?: string; retryAfterMs?: number } = {},
  ) {
    super(message);
  }
}

// The artifact browser ----------------------------------------------------------------------------

export type PreviewView = { kind: "page"; id: string } | { kind: "entry"; postType: string; id: string } | { kind: "route"; path: string };

export type ArtifactTab = { id: string; title: string; pinned?: boolean } & (
  | { kind: "preview"; view: PreviewView; focus?: { index?: number } }
  | { kind: "diff"; entryIds: string[] }
  | { kind: "schema"; target: "model" | "component"; slug: string }
  | { kind: "visibility"; artifact: VisibilityArtifact }
  | { kind: "document"; path: string }
  | { kind: "publish" }
  | { kind: "import"; summary: ImportSummary; valid: boolean; lines: number }
);

// Threads -----------------------------------------------------------------------------------------

export type ToolTier = "read" | "draft" | "schema" | "high";

/** What an Approval Card shows: built by code from the tool's real arguments, never by the model. */
export interface Approval {
  title: string;
  /** One line each: an entry, a field, a file. */
  rows: { label: string; detail?: string; mono?: string; tone?: "new" | "changed" | "deleted" | "danger"; changes?: { label: string; before: string; after: string }[] }[];
  /** Facts: "When", "Site", "Events". */
  facts?: [string, string][];
  action: string;
  danger?: boolean;
  /** When true, the banner offers an "Allow for this chat" action alongside single approval. */
  allowSession?: boolean;
  /** Optional custom label for the session-scoped approval button. */
  sessionLabel?: string;
  /** Optional key used to remember session-scoped approvals (e.g. folder path or tool category). */
  sessionKey?: string;
}

/** Inline environment-variable request card: Studio stores the entered value encrypted and returns only its name. */
export interface EnvRequest {
  key: string;
  label: string;
  reason: string;
  isPublic: boolean;
  secret: boolean;
  placeholder?: string;
  docsUrl?: string;
}

/** A line of the transcript, as the chat shows it. */
export type TranscriptItem =
  | { kind: "user"; id: string; text: string; context?: string[]; images?: UserMediaAttachment[]; /** What was attached, to put back when the message is edited. */ sent?: SentAttachment[]; checkpointSha?: string | null }
  | { kind: "assistant"; id: string; text: string; handoff?: HandoffCard }
  | { kind: "divider"; id: string; label: string }
  | {
      kind: "tool";
      id: string;
      name: string;
      tier: ToolTier;
      status: "running" | "awaiting" | "done" | "error" | "cancelled";
      /** "Updating Home · Hero…" while running; "Updated Home · Hero" when done. */
      label: string;
      input: Record<string, unknown>;
      output?: string;
      approval?: Approval;
      envRequest?: EnvRequest;
      questionRequest?: UserQuestionRequest;
      handoff?: HandoffCard;
      tab?: string;
      /** What the step was about, for the run's line: "Updated Home" (ai/steps.ts). */
      subject?: StepSubject;
      /** Words this step added to and removed from the entries it changed. */
      words?: { added: number; removed: number };
      /** Millisecond timestamps for concise "Worked for Xs" run summaries. */
      startedAt?: number;
      endedAt?: number;
    }
  | { kind: "notice"; id: string; text: string; tone?: "error" | "info" }
  /** The end of a turn that changed entries: each one, with the words added and removed. Hidden once undone. */
  | { kind: "edits"; id: string; entries: EditedEntry[]; undone?: boolean }
  /** Per-turn file diff summary for workspace code edits, with expandable unified diff preview. */
  | { kind: "diff"; id: string; summary: TurnDiffSummary; undone?: boolean };

/** What a step was about: "Home" (a page), "A week of small fixes" (a post), a block on a page. */
export interface StepSubject {
  name: string;
  /** "page", "post", "section", "file"; plural for the run's line ("Read 3 pages"). */
  noun: string;
  nouns: string;
  /** For a block: the page it is on ("Added 2 sections to Home"). */
  page?: string;
}

/** One entry a turn changed. */
export interface EditedEntry {
  id: string;
  label: string;
  page: boolean;
  noun: string;
  nouns: string;
  added: number;
  removed: number;
}

export interface Thread {
  id: string;
  site: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: ChatMessage[];
  items: TranscriptItem[];
  tabs: ArtifactTab[];
  activeTab: string | null;
  /** Kept at the top of the list. */
  pinned?: boolean;
  /** Named by hand: the name stays when the chat saves itself. */
  renamed?: boolean;
  /** Saved in the middle of a turn: found on a chat being opened, Studio closed before the reply was finished. */
  running?: true;
  /** Native CLI session IDs keyed by agent id so follow-up turns resume natively. */
  providerSessions?: Record<string, { sessionId: string; permissionMode: PermissionMode; site: string }>;
  /** Latest reported context window usage for this chat. */
  usage?: ContextUsage;
  /** Latest reported provider rate limit status, if approaching or reached. */
  rateLimit?: RateLimitInfo;
}

/**
 * The context attached to a prompt: a page, an entry, a component, a file, or
 * a block or item of a page picked on the preview (Point to ask: `id` is its entry, `path` where
 * it is in that entry, "blocks.2").
 */
export interface Attachment {
  kind: "entry" | "component" | "media" | "block" | "element" | "file";
  id: string;
  label: string;
  path?: string;
  /** An element picked in the Canvas's browser: what the model is told about it (its code, its HTML). */
  detail?: string;
  /** When true, this image is a reference-only attachment (not uploaded to Core Media). */
  reference?: boolean;
  /** Downscaled base64 pixels for reference or freshly attached images. */
  image?: ToolImage;
  /** Absolute local path on disk when attached via native file picker. */
  localPath?: string;
  /** Inline text content for dragged text/code/markdown files or auto-folded long pastes. */
  textContent?: string;
  mimeType?: string;
  sizeBytes?: number;
  pastedText?: boolean;
}

/** An attachment as the chat keeps it: its picture by address instead of its pixels. */
export type SentAttachment = Omit<Attachment, "image"> & { imageUrl?: string };
