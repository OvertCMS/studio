/**
 * The AI chat's shapes, shared by the providers, the runtime, the tools and the chat's interface.
 * Everything here stays in the browser: keys in keys.ts, threads in localStorage (runtime.ts).
 */
import type { ImportSummary, VisibilityArtifact } from "../lib/types";

/** "demo" is the scripted assistant (providers/demo.ts): no key, no provider. "agent" is a signed-in local CLI account on desktop. */
export type ProviderId = "anthropic" | "openai" | "gemini" | "deepseek" | "openrouter" | "custom" | "agent" | "demo";

/** What the chat needs to call a provider: the provider, its key (never stored here) and model. */
export interface ProviderConfig {
  provider: ProviderId;
  /** The API key; optional for a custom OpenAI-compatible server. */
  key?: string;
  model: string;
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
export type StopReason = "end_turn" | "tool_use" | "max_tokens" | "refusal" | "other";

/** The conversation as the providers see it, in a form each adapter translates. */
export type ChatMessage =
  | { role: "user"; text: string }
  | {
      role: "assistant";
      text: string;
      toolCalls: ToolCall[];
      /** The provider's own content blocks, replayed unchanged (thinking signatures, Gemini's thought signatures). */
      native?: { provider: ProviderId; content: unknown };
    }
  | { role: "tool"; results: ToolResult[] };

/** One model reply, as a provider adapter assembled it from the stream. */
export interface AssistantTurn {
  text: string;
  toolCalls: ToolCall[];
  stop: StopReason;
  native?: { provider: ProviderId; content: unknown };
}

/** Streamed pieces of a reply, for the chat to show as they come. */
export type StreamEvent = { type: "text"; text: string } | { type: "tool"; id: string; name: string } | { type: "toolInput"; id: string; partial: string };

export interface ProviderRequest {
  system: string;
  messages: ChatMessage[];
  tools: ToolSpec[];
  maxTokens?: number;
}

/** A provider's answer that is not a reply: short, plain, and redacted (keys.ts). */
export class ProviderError extends Error {
  constructor(
    message: string,
    readonly status = 0,
    readonly kind: "auth" | "forbidden" | "rate" | "network" | "notFound" | "busy" | "bad" | "aborted" = "bad",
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
}

/** A line of the transcript, as the chat shows it. */
export type TranscriptItem =
  | { kind: "user"; id: string; text: string; context?: string[] }
  | { kind: "assistant"; id: string; text: string }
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
  | { kind: "edits"; id: string; entries: EditedEntry[]; undone?: boolean };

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
}

/**
 * The context attached to a prompt: a page, an entry, a component or a file (Attach context), or
 * a block or item of a page picked on the preview (Point to ask: `id` is its entry, `path` where
 * it is in that entry, "blocks.2").
 */
export interface Attachment {
  kind: "entry" | "component" | "media" | "block" | "element";
  id: string;
  label: string;
  path?: string;
  /** An element picked in the Canvas's browser: what the model is told about it (its code, its HTML). */
  detail?: string;
}
