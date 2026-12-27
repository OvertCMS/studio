/**
 * Local AI account adapter (desktop app): streams replies through the coding agent already signed
 * in on this computer (`POST /desktop-api/v1/agents/{id}/chat`), such as Claude Code, Codex,
 * Antigravity, Gemini CLI or OpenCode. Runs inside the active site's folder so file edits
 * hot-reload live in Studio's Canvas and are snapshotted for Undo.
 */
import { agentMcpSupport, answerAgentAsk, fetchAgentLastRun } from "../agents";
import { desktopInfo } from "../../desktop/desktop";
import { store } from "../../lib/store";
import { markWorkspaceCodeDirty, refreshPreview } from "../../lib/workspace";
import { agentLabel, isAgentId, modelLabel, readSettings, redact } from "../keys";
import { skillsFor } from "../skills";
import { ProviderError, type AgentTurnMeta, type AssistantTurn, type ChatMessage, type HandoffCard, type ProviderConfig, type ProviderRequest, type StreamEvent } from "../types";
import { userImagesToSend } from "./images";
import { httpError, messageOf, networkError, readSse } from "./sse";

const MAX_HISTORY_CHARS = 40_000;
const MAX_AGENT_SYSTEM_CHARS = 30_000;

/** CLIs into which Studio injects BOTH Core MCP (`overtcms`) and Studio loopback MCP (`studio`). */
export const MCP_CAPABLE_CLI_AGENTS = new Set(["claude", "codex", "opencode", "antigravity"]);

function formatHistory(messages: ChatMessage[]): string {
  const blocks: string[] = [];
  for (const m of messages) {
    if (m.role === "user") {
      blocks.push(`User:\n${m.text}`);
    } else if (m.role === "assistant") {
      if (m.text.trim()) blocks.push(`Assistant:\n${m.text}`);
    } else if (m.role === "tool" && m.results.length) {
      const summary = m.results.map((r) => `[${r.name}]: ${r.content.slice(0, 600)}`).join("\n");
      blocks.push(`Tool results:\n${summary}`);
    }
  }
  if (!blocks.length) return "";
  const sep = "\n\n---\n\n";
  // Build newest-first so the latest user message is always preserved whole.
  const kept: string[] = [];
  let used = 0;
  let trimmed = false;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const chunk = blocks[i]!;
    const cost = chunk.length + (kept.length ? sep.length : 0);
    if (kept.length > 0 && used + cost > MAX_HISTORY_CHARS) {
      trimmed = true;
      break;
    }
    kept.push(chunk);
    used += cost;
  }
  kept.reverse();
  const body = kept.join(sep);
  return trimmed ? `[Earlier messages in this conversation were trimmed for length.]${sep}${body}` : body;
}

/**
 * Priority-ordered trimming for CLI system prompts: keeps the identity/tool-map preamble, rules,
 * Core status, codebase list, and open-editor context intact, and only trims schema models at
 * whole-model boundaries if the combined prompt exceeds `budget`.
 */
export function fitAgentSystem(preamble: string, baseSystem: string, budget = MAX_AGENT_SYSTEM_CHARS): string {
  const extra = baseSystem.trim();
  const full = extra ? `${preamble}\n\n${extra}` : preamble;
  if (full.length <= budget) return full;

  const siteMarker = "\n\n# The site\n\n";
  const siteIdx = extra.indexOf(siteMarker);
  if (siteIdx < 0) {
    return full.slice(0, budget);
  }
  const beforeSite = extra.slice(0, siteIdx);
  const siteSection = extra.slice(siteIdx + siteMarker.length);
  // Preserve high-priority site blocks (header, Core status, Codebase, Canvas, Open in the editor)
  // and trim Models/Singletons/Components first if needed.
  const sections = siteSection.split(/\n(?=## )/);
  const priorityKeep: string[] = [];
  const trimmable: string[] = [];
  for (const sec of sections) {
    if (
      sec.startsWith("## Models") ||
      sec.startsWith("## Singletons") ||
      sec.startsWith("## Components") ||
      sec.startsWith("## Shared notes")
    ) {
      trimmable.push(sec);
    } else {
      priorityKeep.push(sec);
    }
  }
  const fixed = `${preamble}\n\n${beforeSite}${siteMarker}${priorityKeep.join("\n\n")}`;
  if (fixed.length >= budget) {
    return fixed.slice(0, budget);
  }
  let remaining = budget - fixed.length - 48;
  const keptSchema: string[] = [];
  for (const sec of trimmable) {
    if (sec.length <= remaining) {
      keptSchema.push(sec);
      remaining -= sec.length + 2;
    } else if (remaining > 180) {
      // Trim at a whole line boundary so we never leave half a field notation.
      const lines = sec.split("\n");
      let acc = "";
      for (const line of lines) {
        if (acc.length + line.length + 1 > remaining) break;
        acc += (acc ? "\n" : "") + line;
      }
      if (acc) keptSchema.push(`${acc}\n… (use cms_get_context for full schema)`);
      break;
    }
  }
  return keptSchema.length ? `${fixed}\n\n${keptSchema.join("\n\n")}` : fixed;
}

export function buildAgentSystem(baseSystem: string, agentId: string): string {
  const conn = desktopInfo()?.connection;
  const hasMcp = agentMcpSupport(agentId);
  const hasCoreMcp = hasMcp && Boolean(conn?.coreUrl && conn?.builtin);
  const lines = [
    "You are running inside OvertCMS Studio Desktop as the user's connected local AI account.",
    conn?.workspaceDir
      ? `The active Astro site's source folder is your current working directory (${conn.workspaceDir}). Edit site code strictly under src/ and public/ (never edit .overtcms/ or .agents/ or config files unless asked); save standalone planning notes, briefs, ideas, or content calendars as local Markdown files under docs/ (e.g. docs/site-ideas.md — they preview directly in Studio's Canvas and stay strictly local, never pushed to the CMS or marked as unpublished site changes). Studio's dev server hot-reloads the Canvas automatically and snapshots your edits for Undo.`
      : "No local site folder is connected for this session; answer directly in markdown.",
    conn?.workspaceDir
      ? "Studio skills on disk: every full playbook listed in the Skills index below is materialized in `.overtcms/skills/<id>.md` (with `.overtcms/skills/INDEX.md`). Read the relevant `.overtcms/skills/<id>.md` file(s) directly (or call `studio_load_skill` when available) before designing pages, building forms, tuning motion, optimizing Core Web Vitals, configuring SEO/AEO Visibility, or structuring OvertCMS Core schemas."
      : "",
    hasCoreMcp
      ? [
          `Connected MCP servers for this turn (${conn?.coreUrl}, site slug in $OVERTCMS_SITE):`,
          "- `overtcms` (Core MCP): use `cms_get_context`, `cms_manage_schema`, `cms_create_entry`, `cms_update_entry`, `cms_upload_media`, `cms_manage_site`, `cms_manage_visibility`, `cms_manage_redirects`, and `cms_manage_forms`. Drafts, schema, media uploads, SEO/AEO Visibility, redirects and forms run directly. Publishing (`cms_transition_entry`), taking entries down, and deleting a form, model, component or redirect show the user an approval card and wait for their click: call them only when the user asked for that, and say it is waiting for them if it comes back unanswered.",
          "- `studio` (Studio loopback MCP): use `studio_build_preview` to verify the Astro static build, `studio_dev_server_logs` for dev server errors, `studio_review_page` / `studio_browser_screenshot` / `studio_browser_console` to inspect the live Canvas, `studio_web_fetch` to fetch public URLs with design signals, `studio_inspect_reference` to capture isolated Desktop/Mobile screenshots and computed design tokens of a public reference site (no approval card), `studio_load_skill` to read playbooks, `studio_read_local_file` / `studio_list_local_dir` to read reference files on this computer (PDFs, Markdown, text, code), `studio_ask_user` to ask concise structured questions when an important choice is ambiguous, and `studio_suggest_handoff` to show a Handoff Card when the user clearly asks for a full-stack app or backend. When the site needs a key or token, `studio_list_env_vars` shows the names already set and `studio_request_env_var` asks the user for it in a secure card (never ask for a secret in the chat).",
          "Tool name mapping from Studio skills to your MCP tools: `load_skill` -> `studio_load_skill` (or read `.overtcms/skills/<id>.md`); `build_preview` -> `studio_build_preview`; `dev_server_logs` -> `studio_dev_server_logs`; `review_page` -> `studio_review_page`; `browser_screenshot` -> `studio_browser_screenshot`; `web_fetch` -> `studio_web_fetch`; `inspect_reference` -> `studio_inspect_reference`; `ask_user` -> `studio_ask_user`; `suggest_handoff` -> `studio_suggest_handoff`; `create_form`/`update_form`/`list_forms` -> `cms_manage_forms`; `create_entry`/`create_page` -> `cms_create_entry`; `update_entry_draft`/`update_singleton_draft` -> `cms_update_entry`; `create_post_type`/`create_component` -> `cms_manage_schema`; `update_visibility` -> `cms_manage_visibility`; `create_redirect` -> `cms_manage_redirects`; `update_site_details` -> `cms_manage_site`; `publish_entries` -> `cms_transition_entry`; `list_env_vars` -> `studio_list_env_vars`; `request_env_var` -> `studio_request_env_var`.",
        ].join("\n")
      : hasMcp
        ? [
            "Studio loopback MCP (`studio`) is connected (`studio_build_preview`, `studio_dev_server_logs`, `studio_review_page`, `studio_browser_screenshot`, `studio_browser_console`, `studio_web_fetch`, `studio_inspect_reference`, `studio_load_skill`, `studio_read_local_file`, `studio_list_local_dir`, `studio_ask_user`, `studio_suggest_handoff`).",
            "Tool name mapping: `web_fetch` -> `studio_web_fetch`; `inspect_reference` -> `studio_inspect_reference`; `suggest_handoff` -> `studio_suggest_handoff`; `ask_user` -> `studio_ask_user`; `review_page` -> `studio_review_page`; `build_preview` -> `studio_build_preview`; `load_skill` -> `studio_load_skill`.",
            "Note: Core MCP tools (`overtcms`) are not connected for this external/non-local connection in this turn. Do not claim to have edited OvertCMS Core entries or schemas unless you actually called a live Core tool; focus on site code edits in `src/` and `public/` or ask the user to switch to a local Core site or API-key model for CMS writes.",
          ].join("\n")
        : [
            `Note: ${agentLabel(agentId)} is configured for site code edits only (no Core CMS or Studio browser MCP tools). You can edit site files directly in \`src/\` and \`public/\` and read Studio playbooks in \`.overtcms/skills/*.md\`.`,
            "Do not claim to have created or modified OvertCMS Core schemas, entries, forms, or visibility settings in this turn — tell the user to switch to Claude Code, Codex, OpenCode, or an API key for CMS edits.",
          ].join("\n"),
    conn?.workspaceDir
      ? "Design contract (`docs/DESIGN.md`): on new builds, major redesigns, or reference extractions (`studio_inspect_reference` / `studio_web_fetch`), write `docs/DESIGN.md` (visual thesis, OKLCH color roles & contrast pairs, typography pairing & scale, spacing/grid/radius/border rules, section rhythm, the single signature motion moment, and an explicit never list) before writing layout/CSS/pages; read `docs/DESIGN.md` on subsequent turns/pages."
      : "",
    "Static-first scope guardrail: Stage 1 — Always ask first: \"Can an honest, working static site fulfill this?\" (good fits: marketing, landing, portfolio, agency, blog, docs, launch/waitlist via Core Headless Forms, Cal.com/Calendly booking embeds + enquiry form, product showcases with external checkout links like Stripe Payment Links/Gumroad/Lemon Squeezy). For ambiguous requests (\"build an e-commerce store\", \"build a booking platform\"), NEVER fake a localStorage cart, mock checkout, or fake login — stop before editing files/models, explain static vs full-stack options, and call `studio_ask_user` (when connected) or ask in reply. Stage 2 — For clearly full-stack requests (sign-up/login, per-user dashboards, real-time inventory/checkout/order admin, multi-vendor marketplace, SaaS app logic, server APIs/databases), stop before editing files/models, explain warmly why Studio won't fake a backend, pivot constructively to Studio building the fast SEO/AEO marketing & landing site, and call `studio_suggest_handoff` (when connected).",
    "Respond concisely in clean Markdown. Never fabricate edits or tool checks you did not actually run.",
  ].filter(Boolean);
  return fitAgentSystem(lines.join("\n"), baseSystem, MAX_AGENT_SYSTEM_CHARS);
}

export async function streamLocalAgent(
  cfg: ProviderConfig,
  req: ProviderRequest,
  onEvent: (e: StreamEvent) => void,
  signal?: AbortSignal,
): Promise<AssistantTurn> {
  const agentId = (cfg.agentId && cfg.agentId.trim()) || (isAgentId(cfg.model) ? cfg.model.trim() : "claude");
  const selectedModel = cfg.model && !isAgentId(cfg.model) ? cfg.model.trim() : "";
  const label = selectedModel ? `${agentLabel(agentId)} · ${modelLabel(selectedModel)}` : agentLabel(agentId);
  const latestUser = [...req.messages].reverse().find((m): m is Extract<ChatMessage, { role: "user" }> => m.role === "user");
  const resumeSessionId = req.agentOptions?.resumeSessionId?.trim() || "";
  // A resumed session knows its own turns: it gets the new message, with whatever others said since its last one.
  const unheard = req.messages.slice(req.agentOptions?.resumeFrom ?? req.messages.length);
  const prompt = !resumeSessionId || !latestUser ? formatHistory(req.messages).trim() : unheard.length > 1 ? `This chat went on without you since your last reply. What was said, the newest message last:\n\n${formatHistory(unheard)}` : latestUser.text.trim();
  if (!prompt) throw new ProviderError("Enter a message first.", 400, "bad");

  // Forward attached reference/media images from the latest user message so the CLI can inspect pixels on disk.
  const userImgs = latestUser ? userImagesToSend(req.messages)(latestUser) : [];
  const attachments = userImgs.map((img, idx) => ({
    filename: `reference-${idx + 1}`,
    mediaType: img.mediaType,
    dataBase64: img.data,
  }));

  const activeSkills = skillsFor(store.manifest).map(({ id, title, summary, body }) => ({ id, title, summary, body }));
  const runId = req.agentOptions?.runId?.trim() || `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const activeSiteSlug = (store.slug || "").trim();
  const settings = readSettings();
  const permissionMode = req.agentOptions?.permissionMode ?? settings.permissionMode ?? "ask";
  const extraDirs = req.agentOptions?.extraDirs ?? [];
  const fileAttachments = req.agentOptions?.fileAttachments ?? [];
  const payload: Record<string, unknown> = {
    runId,
    ...(req.agentOptions?.chatId ? { chatId: req.agentOptions.chatId } : {}),
    ...(activeSiteSlug ? { site: activeSiteSlug } : {}),
    system: buildAgentSystem(req.system, agentId),
    prompt,
    skills: activeSkills,
    schemaTier: settings.schemaTier,
    permissionMode,
    ...(resumeSessionId ? { resumeSessionId } : {}),
    ...(extraDirs.length ? { extraDirs } : {}),
    ...(fileAttachments.length ? { fileAttachments } : {}),
    ...(attachments.length ? { attachments } : {}),
    ...(selectedModel && selectedModel !== "default" ? { model: selectedModel } : {}),
    ...(cfg.thinkingLevel && cfg.thinkingLevel !== "off" ? { thinkingLevel: cfg.thinkingLevel } : {}),
  };

  let res: Response;
  try {
    res = await fetch(`/desktop-api/v1/agents/${encodeURIComponent(agentId)}/chat`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
      body: JSON.stringify(payload),
      signal,
    });
  } catch (err) {
    throw networkError(label, err, signal);
  }
  if (!res.ok) {
    // Studio's own server answers here, in words meant for the person (not signed in, not installed).
    const body = await res.text().catch(() => "");
    const said = messageOf(body);
    if (said) throw new ProviderError(redact(said), res.status, res.status === 401 ? "auth" : "bad");
    throw httpError(label, res.status, body, selectedModel || agentId);
  }

  let text = "";
  let streamError: string | null = null;
  const agentMeta: AgentTurnMeta = {};

  try {
    await readSse(
      res,
      (ev) => {
        if (!ev.data) return;
        let parsed: {
          type?: string;
          text?: string;
          message?: string;
          id?: string;
          name?: string;
          input?: Record<string, unknown>;
          isError?: boolean;
          workspaceChanged?: boolean;
          siteCodeChanged?: boolean;
          changedDocs?: string[];
          coreChanged?: boolean;
          prevCommit?: string | null;
          commit?: string | null;
          keptFiles?: string[];
          sessionId?: string | null;
          sessionInvalid?: boolean;
          diffSummary?: AgentTurnMeta["diffSummary"];
          tool?: string;
          exitCode?: number | null;
          stderrTail?: string | null;
          usage?: { usedTokens: number; maxTokens?: number; inputTokens?: number; cachedInputTokens?: number; outputTokens?: number };
          limit?: { windowLabel: string; usedPercent: number; resetsAt?: number };
          handoff?: HandoffCard;
        };
        try {
          parsed = JSON.parse(ev.data) as typeof parsed;
        } catch {
          return;
        }
        if (parsed.type === "text" && typeof parsed.text === "string" && parsed.text) {
          text += parsed.text;
          onEvent({ type: "text", text: parsed.text });
        } else if (parsed.type === "thinking") {
          onEvent({ type: "thinking" });
        } else if (parsed.type === "tool" && parsed.name) {
          onEvent({
            type: "tool",
            id: parsed.id || parsed.name,
            name: parsed.name,
            ...(parsed.input && typeof parsed.input === "object" ? { input: parsed.input } : {}),
          });
        } else if (parsed.type === "tool_done" && parsed.id) {
          onEvent({ type: "toolDone", id: parsed.id, isError: Boolean(parsed.isError) });
        } else if (parsed.type === "notice" && parsed.message) {
          // Studio's own words about the run (a reconnect), not part of the reply.
          onEvent({ type: "notice", text: parsed.message });
        } else if (parsed.type === "ask" && parsed.id && parsed.tool) {
          const ask = parsed.id;
          onEvent({
            type: "ask",
            tool: parsed.tool,
            input: parsed.input ?? {},
            answer: (yes, result, scope) => void answerAgentAsk(agentId, ask, yes, result, scope),
          });
        } else if (parsed.type === "handoff" && parsed.handoff && typeof parsed.handoff === "object") {
          const h = parsed.handoff;
          if (
            typeof h.headline === "string" &&
            typeof h.summary === "string" &&
            typeof h.handoffPrompt === "string" &&
            typeof h.marketingPrompt === "string"
          ) {
            onEvent({ type: "handoff", handoff: h });
          }
        } else if (parsed.type === "usage" && parsed.usage && typeof parsed.usage.usedTokens === "number") {
          onEvent({ type: "usage", usage: parsed.usage });
        } else if (parsed.type === "rate_limit" && parsed.limit && typeof parsed.limit.usedPercent === "number") {
          onEvent({ type: "rateLimit", limit: parsed.limit });
        } else if (parsed.type === "error") {
          streamError = parsed.message || `${label} returned an error.`;
        } else if (parsed.type === "done") {
          if (parsed.workspaceChanged) agentMeta.workspaceChanged = true;
          if (typeof parsed.siteCodeChanged === "boolean") agentMeta.siteCodeChanged = parsed.siteCodeChanged;
          if (Array.isArray(parsed.changedDocs) && parsed.changedDocs.length) agentMeta.changedDocs = parsed.changedDocs;
          if (parsed.coreChanged) agentMeta.coreChanged = true;
          if (parsed.prevCommit) agentMeta.prevCommit = parsed.prevCommit;
          if (parsed.commit) agentMeta.commit = parsed.commit;
          if (parsed.keptFiles?.length) agentMeta.keptFiles = parsed.keptFiles;
          if (parsed.sessionId) agentMeta.sessionId = parsed.sessionId;
          if (parsed.sessionInvalid) agentMeta.sessionInvalid = true;
          if (parsed.diffSummary) agentMeta.diffSummary = parsed.diffSummary;
          if (typeof parsed.exitCode === "number" && parsed.exitCode !== 0 && !streamError) {
            streamError = parsed.stderrTail || `${label} exited with code ${parsed.exitCode}.`;
          }
        }
      },
      signal,
    );
  } catch (err) {
    // On Stop/abort OR dropped stream, check Rust's recorded last-run snapshot so Undo still works.
    const delays = signal?.aborted ? [150, 300, 500, 750, 1000, 1300] : [150, 400];
    for (const delay of delays) {
      await new Promise((r) => setTimeout(r, delay));
      const last = await fetchAgentLastRun(agentId, runId);
      if (last) {
        if (last.workspaceChanged) {
          markWorkspaceCodeDirty({
            siteCodeChanged: last.siteCodeChanged !== false,
            docs: last.changedDocs,
          });
        }
        if (last.siteCodeChanged !== false && last.workspaceChanged || last.coreChanged) {
          void refreshPreview({ content: Boolean(last.coreChanged) });
        }
        const wrapped =
          err instanceof ProviderError
            ? err
            : signal?.aborted
              ? new ProviderError("Stopped.", 0, "aborted")
              : networkError(label, err, signal);
        (wrapped as ProviderError & { agentMeta?: AgentTurnMeta }).agentMeta = last;
        throw wrapped;
      }
    }
    throw err;
  }

  if (agentMeta.workspaceChanged || agentMeta.coreChanged) {
    if (agentMeta.workspaceChanged) {
      markWorkspaceCodeDirty({
        siteCodeChanged: agentMeta.siteCodeChanged !== false,
        docs: agentMeta.changedDocs,
      });
    }
    if ((agentMeta.workspaceChanged && agentMeta.siteCodeChanged !== false) || agentMeta.coreChanged) {
      void refreshPreview({ content: Boolean(agentMeta.coreChanged) });
    }
  }
  if (streamError) {
    if (!text.trim()) {
      const err = new ProviderError(streamError, 502, "bad") as ProviderError & { agentMeta?: AgentTurnMeta };
      if (agentMeta.workspaceChanged || agentMeta.coreChanged || agentMeta.sessionInvalid) err.agentMeta = agentMeta;
      throw err;
    }
    const notice = `\n\n> ${label} stopped with an error: ${streamError}`;
    text += notice;
    onEvent({ type: "text", text: notice });
  }
  return { text, toolCalls: [], stop: "end_turn", agentMeta };
}
