/**
 * Local AI account adapter (desktop app): streams replies through the coding agent already signed
 * in on this computer (`POST /desktop-api/v1/agents/{id}/chat`), such as Claude Code, Codex,
 * Gemini CLI or OpenCode. Runs inside the active site's folder so file edits hot-reload live in
 * Studio's Canvas and are snapshotted for Undo.
 */
import { desktopInfo } from "../../desktop/desktop";
import { markWorkspaceCodeDirty, refreshPreview } from "../../lib/workspace";
import { modelLabel } from "../keys";
import { ProviderError, type AssistantTurn, type ChatMessage, type ProviderConfig, type ProviderRequest, type StreamEvent } from "../types";
import { httpError, networkError, readSse } from "./sse";

function formatHistory(messages: ChatMessage[]): string {
  const parts: string[] = [];
  for (const m of messages) {
    if (m.role === "user") {
      parts.push(`User:\n${m.text}`);
    } else if (m.role === "assistant") {
      if (m.text.trim()) parts.push(`Assistant:\n${m.text}`);
    } else if (m.role === "tool" && m.results.length) {
      const summary = m.results.map((r) => `[${r.name}]: ${r.content.slice(0, 600)}`).join("\n");
      parts.push(`Tool results:\n${summary}`);
    }
  }
  return parts.join("\n\n---\n\n");
}

function buildAgentSystem(baseSystem: string): string {
  const conn = desktopInfo()?.connection;
  const lines = [
    "You are running inside OvertCMS Studio Desktop as the user's connected local AI account.",
    conn?.workspaceDir
      ? `The active Astro site's source folder is your current working directory (${conn.workspaceDir}). You may read and edit files under src/ and public/ directly; Studio's dev server hot-reloads the Canvas automatically and snapshots your edits for Undo.`
      : "No local site folder is connected for this session; answer directly in markdown.",
    conn?.coreUrl ? `The site's OvertCMS Core is running at ${conn.coreUrl}.` : "",
    "Respond concisely in clean Markdown. Never fabricate edits you did not make.",
  ].filter(Boolean);
  const extra = baseSystem.trim().slice(0, 24_000);
  return extra ? `${lines.join("\n")}\n\n${extra}` : lines.join("\n");
}

export async function streamLocalAgent(
  cfg: ProviderConfig,
  req: ProviderRequest,
  onEvent: (e: StreamEvent) => void,
  signal?: AbortSignal,
): Promise<AssistantTurn> {
  const agentId = cfg.model.trim() || "claude";
  const label = modelLabel(agentId);
  const prompt = formatHistory(req.messages).trim();
  if (!prompt) throw new ProviderError("Enter a message first.", 400, "bad");

  let res: Response;
  try {
    res = await fetch(`/desktop-api/v1/agents/${encodeURIComponent(agentId)}/chat`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
      body: JSON.stringify({ system: buildAgentSystem(req.system), prompt }),
      signal,
    });
  } catch (err) {
    throw networkError(label, err, signal);
  }
  if (!res.ok) throw httpError(label, res.status, await res.text().catch(() => ""), agentId);

  let text = "";
  let streamError: string | null = null;
  let workspaceChanged = false;

  await readSse(
    res,
    (ev) => {
      if (!ev.data) return;
      let parsed: { type?: string; text?: string; message?: string; id?: string; name?: string; workspaceChanged?: boolean };
      try {
        parsed = JSON.parse(ev.data) as typeof parsed;
      } catch {
        return;
      }
      if (parsed.type === "text" && typeof parsed.text === "string" && parsed.text) {
        text += parsed.text;
        onEvent({ type: "text", text: parsed.text });
      } else if (parsed.type === "tool" && parsed.name) {
        onEvent({ type: "tool", id: parsed.id || parsed.name, name: parsed.name });
      } else if (parsed.type === "error") {
        streamError = parsed.message || `${label} returned an error.`;
      } else if (parsed.type === "done" && parsed.workspaceChanged) {
        workspaceChanged = true;
      }
    },
    signal,
  );

  if (workspaceChanged) {
    markWorkspaceCodeDirty();
    void refreshPreview({ content: false });
  }
  if (streamError && !text.trim()) {
    throw new ProviderError(streamError, 502, "bad");
  }
  return { text, toolCalls: [], stop: "end_turn" };
}
