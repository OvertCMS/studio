/**
 * The AI a person already pays for, signed in on this computer: Claude Code, Codex, Antigravity,
 * Gemini CLI, OpenCode, Copilot CLI and Kiro. The desktop app finds each agent's program and asks it
 * (passively) whether someone is signed in; signing in and out runs the agent's own sign-in, so the
 * account stays the agent's and Studio never sees a token (src-tauri/src/server/agents.rs).
 *
 * These come first in Connect AI and Settings → AI & models; an API key is the second way.
 * `chat` says whether Studio can run interactive chat turns through the agent.
 * person's own accounts").
 */
import { useEffect, useSyncExternalStore } from "react";
import { call, isDesktop } from "../desktop/desktop";
import { onDesktopEvent } from "../desktop/browser";
import type { AgentTurnMeta, ApprovalScope, ModelOption } from "./types";

export type AgentAuth = "signed-in" | "signed-out" | "unknown";

export interface LocalAgent {
  id: string;
  name: string;
  maker: string;
  description?: string;
  primary?: boolean;
  docs: string;
  /** The command that installs it, when there is one to show. */
  install: string | null;
  signIn: { kind: "browser" } | { kind: "oauth-code" } | { kind: "terminal"; command: string };
  canSignOut: boolean;
  installed: boolean;
  /** Its desktop app is here, but not the command line Studio drives. */
  appInstalled?: boolean;
  path?: string;
  version?: string | null;
  auth: AgentAuth;
  account?: string | null;
  note?: string | null;
  /** True when Studio wires Core + Studio MCP servers directly into this CLI. */
  mcpSupport?: boolean;
  /** True when an incompatible major CLI version (e.g. OpenCode 2.x) is installed. */
  unsupported?: boolean;
  /** True when a shell-inherited provider API key is active in the environment. */
  envKeyActive?: boolean;
}

/** A sign-in or CLI install started from Studio: in the person's browser, in Terminal, or installing. */
export interface AgentFlow {
  kind: "browser" | "terminal" | "install";
  url?: string | null;
  needsCode?: boolean;
  codeSubmitted?: boolean;
  codeError?: string | null;
  lastLine?: string | null;
  error?: string;
  /** The sign-in state when a Terminal step began: another one means that step is over. */
  from?: AgentAuth;
}

interface State {
  loading: boolean;
  agents: LocalAgent[];
  chat: boolean;
  error: string | null;
  flows: Record<string, AgentFlow>;
}

/** Claude Code, Codex, Antigravity and OpenCode first (the 4 core providers), then optional CLIs. */
const FIRST = ["claude", "codex", "antigravity", "opencode"];
/** A core provider: the desktop app says so (`primary`); an older one that doesn't, by its id. */
export const isPrimaryAgent = (a: LocalAgent) => a.primary ?? FIRST.includes(a.id);
const rank = (a: LocalAgent) => (a.auth === "signed-in" ? 0 : a.installed ? 1 : a.appInstalled ? 2 : 3);
const place = (a: LocalAgent) => (FIRST.includes(a.id) ? FIRST.indexOf(a.id) : FIRST.length);
function ordered(list: LocalAgent[]): LocalAgent[] {
  const first = list.filter(isPrimaryAgent).sort((a, b) => place(a) - place(b));
  const rest = list.filter((a) => !isPrimaryAgent(a)).sort((a, b) => rank(a) - rank(b));
  return [...first, ...rest];
}

let state: State = { loading: false, agents: [], chat: false, error: null, flows: {} };
let loaded = false;
const subs = new Set<() => void>();
const set = (patch: Partial<State>) => {
  state = { ...state, ...patch };
  for (const fn of subs) fn();
};
const subscribe = (fn: () => void) => {
  subs.add(fn);
  return () => void subs.delete(fn);
};

export const agentsAvailable = () => isDesktop();

/** Authoritative MCP capability flag from Rust (`agents.rs`), with a safe fallback before load. */
export function agentMcpSupport(agentId: string): boolean {
  const found = state.agents.find((a) => a.id === agentId);
  if (found && typeof found.mcpSupport === "boolean") return found.mcpSupport;
  return agentId === "claude" || agentId === "codex" || agentId === "opencode";
}

/** Fetches snapshot metadata recorded for a completed or aborted CLI turn so Undo survives Stop. */
export async function fetchAgentLastRun(
  agentId: string,
  runId: string,
): Promise<AgentTurnMeta | null> {
  if (!agentsAvailable() || !agentId.trim() || !runId.trim()) return null;
  try {
    return await call(`/agents/${encodeURIComponent(agentId.trim())}/last-run?runId=${encodeURIComponent(runId.trim())}`);
  } catch {
    return null;
  }
}

/** Tells the server what the person decided about a call an agent waits on. */
export async function answerAgentAsk(agentId: string, ask: string, approved: boolean, result?: string, scope?: ApprovalScope): Promise<void> {
  // Gone when the agent stopped waiting: there is nobody left to tell.
  await call(`/agents/${encodeURIComponent(agentId)}/answer`, {
    method: "POST",
    body: JSON.stringify({ ask, approved, ...(result ? { result } : {}), ...(scope ? { scope } : {}) }),
  }).catch(() => undefined);
}

/**
 * Looks again: every agent's program, version and sign-in (a second or two). `done`: the person says
 * their step in Terminal is over, so its "waiting" line goes whatever the agent answers.
 */
export async function refreshAgents(refreshPath = false, done = false): Promise<void> {
  if (!agentsAvailable()) return;
  set({ loading: true });
  try {
    const q = refreshPath ? "?refresh=1" : "";
    const res = await call<{ agents: LocalAgent[]; chat?: boolean }>(`/agents${q}`);
    loaded = true;
    const flows = { ...state.flows };
    // A sign-in or install that has finished drops its "waiting" line.
    for (const a of res.agents) {
      const flow = flows[a.id];
      if (a.auth === "signed-in" && !(flow?.kind === "terminal" && flow.from === "signed-in")) delete flows[a.id];
      else if (flow?.kind === "terminal" && (done || a.auth !== flow.from)) delete flows[a.id];
      else if (a.installed && flows[a.id]?.kind === "install") delete flows[a.id];
    }
    set({ loading: false, agents: ordered(res.agents), chat: res.chat === true, error: null, flows });
  } catch (err) {
    set({ loading: false, error: err instanceof Error ? err.message : "Could not look for AI agents on this computer." });
  }
}

let poll: ReturnType<typeof setInterval> | null = null;
let polling = false;
/** While a browser sign-in or CLI install runs: live progress and end status. */
function watchFlow() {
  if (poll) return;
  poll = setInterval(() => {
    if (polling) return;
    polling = true;
    void (async () => {
      try {
        const ids = Object.keys(state.flows).filter((k) => {
          const flow = state.flows[k];
          // One that failed is over: its message stays until the person tries again.
          return !flow?.error && (flow?.kind === "browser" || flow?.kind === "install");
        });
        if (!ids.length) {
          if (poll) clearInterval(poll);
          poll = null;
          return;
        }
        for (const k of ids) {
          const flow = state.flows[k];
          if (!flow) continue;
          if (flow.kind === "install") {
            const r = await call<{ running: boolean; exitCode?: number | null; lastLine?: string }>(`/agents/${k}/install`).catch(() => null);
            if (!r) continue;
            if (r.running) {
              if (r.lastLine && flow.lastLine !== r.lastLine) {
                set({ flows: { ...state.flows, [k]: { ...flow, lastLine: r.lastLine } } });
              }
            } else if (r.exitCode != null) {
              const flows = { ...state.flows };
              if (r.exitCode === 0) delete flows[k];
              else flows[k] = { kind: "install", error: r.lastLine || "Installation did not finish." };
              set({ flows });
              void refreshAgents();
            }
            continue;
          }
          const r = await call<{
            running: boolean;
            url?: string | null;
            needsCode?: boolean;
            codeSubmitted?: boolean;
            codeError?: string | null;
            exitCode?: number | null;
            lastLine?: string;
          }>(`/agents/${k}/sign-in`).catch(() => null);
          if (!r) continue;
          const cur = state.flows[k];
          if (
            cur &&
            (r.url !== cur.url ||
              Boolean(r.needsCode) !== Boolean(cur.needsCode) ||
              Boolean(r.codeSubmitted) !== Boolean(cur.codeSubmitted) ||
              (r.codeError ?? null) !== (cur.codeError ?? null))
          ) {
            set({
              flows: {
                ...state.flows,
                [k]: {
                  ...cur,
                  url: r.url ?? cur.url,
                  needsCode: r.needsCode ?? cur.needsCode,
                  codeSubmitted: r.codeSubmitted ?? cur.codeSubmitted,
                  codeError: r.codeError ?? null,
                },
              },
            });
          }
          if (!r.running && r.exitCode != null) {
            const flows = { ...state.flows };
            if (r.exitCode === 0) delete flows[k];
            else flows[k] = { kind: "browser", error: r.lastLine || "The sign-in did not finish." };
            set({ flows });
            void refreshAgents();
          }
        }
      } finally {
        polling = false;
      }
    })();
  }, 1000);
}

const authOf = (id: string) => state.agents.find((a) => a.id === id)?.auth;

export async function installAgent(id: string): Promise<void> {
  await call<{ started: boolean }>(`/agents/${id}/install`, { method: "POST" });
  set({ flows: { ...state.flows, [id]: { kind: "install" } } });
  watchFlow();
}

export async function cancelAgentInstall(id: string): Promise<void> {
  const flows = { ...state.flows };
  delete flows[id];
  set({ flows });
  await call(`/agents/${id}/install`, { method: "DELETE" }).catch(() => undefined);
}

export async function signInAgent(id: string): Promise<void> {
  const res = await call<{ kind: "browser" | "terminal"; needsCode?: boolean }>(`/agents/${id}/sign-in`, { method: "POST" });
  set({ flows: { ...state.flows, [id]: { kind: res.kind, needsCode: res.needsCode === true, from: authOf(id) } } });
  if (res.kind === "browser") watchFlow();
}

export async function submitAgentSignInCode(id: string, code: string): Promise<void> {
  await call<{ ok: boolean }>(`/agents/${id}/sign-in/code`, { method: "POST", body: JSON.stringify({ code }) });
  const cur = state.flows[id];
  if (cur) set({ flows: { ...state.flows, [id]: { ...cur, codeSubmitted: true, codeError: null } } });
}

export async function cancelAgentSignIn(id: string): Promise<void> {
  const flows = { ...state.flows };
  delete flows[id];
  set({ flows });
  await call(`/agents/${id}/sign-in`, { method: "DELETE" }).catch(() => undefined);
}

export async function signOutAgent(id: string): Promise<"done" | "terminal"> {
  const res = await call<{ kind?: string }>(`/agents/${id}/sign-out`, { method: "POST" });
  if (res.kind === "terminal") {
    set({ flows: { ...state.flows, [id]: { kind: "terminal", from: authOf(id) } } });
    return "terminal";
  }
  await refreshAgents();
  return "done";
}

let wired = false;
function wire() {
  if (wired || !agentsAvailable()) return;
  wired = true;
  onDesktopEvent((e) => {
    if (e.type === "agent-sign-in") {
      if (e.exit === 0) {
        const flows = { ...state.flows };
        delete flows[e.id];
        set({ flows });
      } else {
        void call<{ lastLine?: string }>(`/agents/${e.id}/sign-in`)
          .then((r) => {
            if (!state.flows[e.id]) return;
            set({ flows: { ...state.flows, [e.id]: { kind: "browser", error: r.lastLine || "The sign-in did not finish." } } });
          })
          .catch(() => undefined);
      }
      void refreshAgents();
    }
    if (e.type === "agent-install") {
      if (e.exit === 0) {
        const flows = { ...state.flows };
        delete flows[e.id];
        set({ flows });
      }
      void refreshAgents();
    }
  });
  // Back from Terminal or the browser: look again (a sign-in may have finished there).
  window.addEventListener("focus", () => {
    if (Object.keys(state.flows).length) void refreshAgents();
  });
}

/** Fetches the models (and supported thinking levels) available through a local AI account CLI. */
export async function fetchAgentModels(agentId: string, refresh = false): Promise<ModelOption[]> {
  if (!agentsAvailable() || !agentId.trim()) return [];
  const q = refresh ? "?refresh=1" : "";
  const res = await call<{ models?: ModelOption[] }>(`/agents/${encodeURIComponent(agentId.trim())}/models${q}`);
  return Array.isArray(res.models) ? res.models : [];
}

/** Sends a live mid-turn steer instruction directly into an active ACP/Codex session without killing it. */
export async function steerAgentTurn(agentId: string, runId: string, prompt: string): Promise<boolean> {
  if (!agentsAvailable() || !agentId.trim() || !runId.trim() || !prompt.trim()) return false;
  try {
    const res = await call<{ delivered?: boolean }>(`/agents/${encodeURIComponent(agentId.trim())}/steer`, {
      method: "POST",
      body: JSON.stringify({ runId, prompt }),
    });
    return Boolean(res.delivered);
  } catch {
    return false;
  }
}

/** The agents on this computer; looks once, the first time something shows them. */
export function useAgents(): State {
  const s = useSyncExternalStore(subscribe, () => state);
  useEffect(() => {
    wire();
    if (!loaded && !state.loading) void refreshAgents();
  }, []);
  return s;
}
