/**
 * The AI a person already pays for, signed in on this computer: Claude Code, Codex, Antigravity,
 * Gemini CLI, OpenCode, Copilot CLI and Kiro. The desktop app finds each agent's program and asks it
 * (passively) whether someone is signed in; signing in and out runs the agent's own sign-in, so the
 * account stays the agent's and Studio never sees a token (src-tauri/src/server/agents.rs).
 *
 * These come first in Connect AI and Settings → AI & models; an API key is the second way.
 * `chat` says whether Studio can chat through them yet (the next step: DESKTOP.md, "AI through the
 * person's own accounts").
 */
import { useEffect, useSyncExternalStore } from "react";
import { call, isDesktop } from "../desktop/desktop";
import { onDesktopEvent } from "../desktop/browser";

export type AgentAuth = "signed-in" | "signed-out" | "unknown";

export interface LocalAgent {
  id: string;
  name: string;
  maker: string;
  docs: string;
  /** The command that installs it, when there is one to show. */
  install: string | null;
  signIn: { kind: "browser" } | { kind: "terminal"; command: string };
  canSignOut: boolean;
  installed: boolean;
  /** Its desktop app is here, but not the command line Studio drives. */
  appInstalled?: boolean;
  path?: string;
  version?: string | null;
  auth: AgentAuth;
  account?: string | null;
  note?: string | null;
}

/** A sign-in or CLI install started from Studio: in the person's browser, in Terminal, or installing. */
export interface AgentFlow {
  kind: "browser" | "terminal" | "install";
  url?: string | null;
  lastLine?: string | null;
  error?: string;
}

interface State {
  loading: boolean;
  agents: LocalAgent[];
  chat: boolean;
  error: string | null;
  flows: Record<string, AgentFlow>;
}

/** Claude Code, Codex and Antigravity first (the most used), then the rest as they stand: signed in,
 * here, missing. */
const FIRST = ["claude", "codex", "antigravity"];
const rank = (a: LocalAgent) => (a.auth === "signed-in" ? 0 : a.installed ? 1 : a.appInstalled ? 2 : 3);
function ordered(list: LocalAgent[]): LocalAgent[] {
  const first = FIRST.map((id) => list.find((a) => a.id === id)).filter((a): a is LocalAgent => Boolean(a));
  const rest = list.filter((a) => !FIRST.includes(a.id)).sort((a, b) => rank(a) - rank(b));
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

/** Looks again: every agent's program, version and sign-in (a second or two). */
export async function refreshAgents(): Promise<void> {
  if (!agentsAvailable()) return;
  set({ loading: true });
  try {
    const res = await call<{ agents: LocalAgent[]; chat?: boolean }>("/agents");
    loaded = true;
    const flows = { ...state.flows };
    // A sign-in or install that has finished drops its "waiting" line.
    for (const a of res.agents) {
      if (a.auth === "signed-in") delete flows[a.id];
      else if (a.installed && flows[a.id]?.kind === "install") delete flows[a.id];
    }
    set({ loading: false, agents: ordered(res.agents), chat: res.chat === true, error: null, flows });
  } catch (err) {
    set({ loading: false, error: err instanceof Error ? err.message : "Could not look for AI agents on this computer." });
  }
}

let poll: ReturnType<typeof setInterval> | null = null;
/** While a browser sign-in or CLI install runs: live progress and end status. */
function watchFlow() {
  if (poll) return;
  poll = setInterval(async () => {
    const ids = Object.keys(state.flows).filter((k) => {
      const kind = state.flows[k]?.kind;
      return kind === "browser" || kind === "install";
    });
    if (!ids.length) {
      clearInterval(poll!);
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
      const r = await call<{ running: boolean; url?: string | null; exitCode?: number | null; lastLine?: string }>(`/agents/${k}/sign-in`).catch(() => null);
      if (!r) continue;
      if (r.url && state.flows[k] && state.flows[k]!.url !== r.url) set({ flows: { ...state.flows, [k]: { ...state.flows[k]!, url: r.url } } });
      if (!r.running && r.exitCode != null) {
        const flows = { ...state.flows };
        if (r.exitCode === 0) delete flows[k];
        else flows[k] = { kind: "browser", error: r.lastLine || "The sign-in did not finish." };
        set({ flows });
        void refreshAgents();
      }
    }
  }, 1500);
}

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
  const res = await call<{ kind: "browser" | "terminal" }>(`/agents/${id}/sign-in`, { method: "POST" });
  set({ flows: { ...state.flows, [id]: { kind: res.kind } } });
  if (res.kind === "browser") watchFlow();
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
    set({ flows: { ...state.flows, [id]: { kind: "terminal" } } });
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
    if (e.type === "agent-sign-in") void refreshAgents();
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

/** The agents on this computer; looks once, the first time something shows them. */
export function useAgents(): State {
  const s = useSyncExternalStore(subscribe, () => state);
  useEffect(() => {
    wire();
    if (!loaded && !state.loading) void refreshAgents();
  }, []);
  return s;
}
