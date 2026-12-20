/**
 * "Your AI accounts": the agents on this computer (src/ai/agents.ts), each with whether it is
 * installed and signed in, and its own sign-in. First in Connect AI and in Settings → AI & models;
 * an API key comes second.
 */
import { useState, useSyncExternalStore } from "react";
import { cancelAgentInstall, cancelAgentSignIn, installAgent, refreshAgents, signInAgent, signOutAgent, useAgents, type LocalAgent } from "../agents";
import { activeConfig, keysVersion, subscribeKeys, useLocalAgent } from "../keys";
import { desktop } from "../../desktop/desktop";
import { useStore } from "../../lib/store";
import { Button, cx } from "../../ui/controls";
import { Icon } from "../../ui/Icon";

function statusOf(a: LocalAgent): string {
  if (!a.installed) return a.appInstalled ? "The app is here, without its command line" : "Not on this computer";
  if (a.auth === "signed-in") return a.account ? `Signed in as ${a.account}` : "Signed in";
  if (a.auth === "signed-out") return "Not signed in";
  return "Installed";
}

export function AgentList({ compact = false, onUsed }: { compact?: boolean; onUsed?: () => void }) {
  const s = useStore();
  const st = useAgents();
  useSyncExternalStore(subscribeKeys, keysVersion);
  const current = activeConfig();
  const activeAgentId = current?.provider === "agent" ? current.model : null;
  const [busy, setBusy] = useState<string | null>(null);

  const pickAgent = (a: LocalAgent) => {
    useLocalAgent(a.id);
    s.toast(`Using ${a.name}`, "success");
    onUsed?.();
  };

  const act = async (id: string, fn: () => Promise<unknown>) => {
    setBusy(id);
    try {
      await fn();
    } catch (err) {
      s.toast(err instanceof Error ? err.message : "That did not work.", "error");
    } finally {
      setBusy(null);
    }
  };

  // In Connect AI, the agents that are here come first; the others fold under "More".
  const here = st.agents.filter((a) => a.installed);
  const [showAll, setShowAll] = useState(!compact);
  const list = compact && !showAll ? here : st.agents;
  const hidden = st.agents.length - list.length;

  if (!st.agents.length)
    return (
      <div className="agent-empty muted small" role="status" data-agents="loading">
        {st.error ? st.error : (
          <>
            <span className="spinner" /> Looking for AI agents on this computer…
          </>
        )}
      </div>
    );

  return (
    <div className={cx("agents", compact && "agents-compact")} data-agents="">
      {compact && !here.length && <p className="muted small agent-none">None of these agents is on this computer yet.</p>}
      <ul className="agent-list">
        {list.map((a) => {
          const flow = st.flows[a.id];
          const on = a.auth === "signed-in";
          const inUse = activeAgentId === a.id;
          const usable = st.chat && a.installed && (on || a.auth === "unknown");
          return (
            <li key={a.id} className={cx("agent", !a.installed && "off")} data-agent={a.id} data-agent-auth={a.installed ? a.auth : "missing"}>
              <div className="agent-row">
                <span className={cx("ai-dot", (on || inUse) && "on")} aria-hidden="true" />
                <span className="agent-name">
                  <strong>{a.name}</strong>
                  <span className="muted small">{a.maker}</span>
                </span>
                <span className="agent-status small ellipsis" data-tip={a.path ? `${a.path}${a.version ? ` · ${a.version}` : ""}` : undefined}>
                  {flow && !flow.error
                    ? flow.kind === "install"
                      ? flow.lastLine || "Installing…"
                      : flow.kind === "browser"
                        ? "Waiting for your browser…"
                        : "Finish in Terminal, then come back"
                    : statusOf(a)}
                </span>
                <span className="agent-actions">
                  {!a.installed ? (
                    flow && flow.kind === "install" && !flow.error ? (
                      <Button size="sm" kind="ghost" onClick={() => void cancelAgentInstall(a.id)} data-agent-cancel-install={a.id}>
                        Cancel
                      </Button>
                    ) : a.install ? (
                      <Button size="sm" kind="outline" icon="download" disabled={busy === a.id} onClick={() => void act(a.id, () => installAgent(a.id))} data-agent-install={a.id}>
                        Install
                      </Button>
                    ) : (
                      <Button size="sm" kind="ghost" icon="external" onClick={() => void desktop.openExternal(a.docs)} data-agent-get={a.id}>
                        Docs
                      </Button>
                    )
                  ) : flow && !flow.error ? (
                    flow.kind === "browser" ? (
                      <Button size="sm" kind="ghost" onClick={() => void cancelAgentSignIn(a.id)} data-agent-cancel={a.id}>
                        Cancel
                      </Button>
                    ) : (
                      <Button size="sm" kind="outline" icon="refresh" disabled={st.loading} onClick={() => void refreshAgents()} data-agent-check={a.id}>
                        Check again
                      </Button>
                    )
                  ) : on ? (
                    <>
                      {a.canSignOut && !compact && (
                        <Button size="sm" kind="ghost" disabled={busy === a.id} onClick={() => void act(a.id, () => signOutAgent(a.id))} data-agent-sign-out={a.id}>
                          Sign out
                        </Button>
                      )}
                      <Button size="sm" kind={inUse ? "primary" : "outline"} disabled={!usable || inUse} onClick={() => pickAgent(a)} data-agent-use={a.id}>
                        {inUse ? "In use" : "Use"}
                      </Button>
                    </>
                  ) : (
                    <>
                      <Button size="sm" kind="outline" disabled={busy === a.id} onClick={() => void act(a.id, () => signInAgent(a.id))} data-agent-sign-in={a.id}>
                        Sign in
                      </Button>
                      {a.auth === "unknown" && st.chat && (
                        <Button size="sm" kind={inUse ? "primary" : "ghost"} disabled={inUse} onClick={() => pickAgent(a)} data-agent-use={a.id}>
                          {inUse ? "In use" : "Use"}
                        </Button>
                      )}
                    </>
                  )}
                </span>
              </div>
              {flow?.url && !flow.error && (
                <p className="agent-flow small muted">
                  Did no browser open?{" "}
                  <button type="button" className="link-btn" onClick={() => void desktop.openExternal(flow.url!)}>
                    Open the sign-in page
                  </button>
                </p>
              )}
              {flow?.error && (
                <p className="agent-flow small field-error" role="alert">
                  {flow.error}
                </p>
              )}
            </li>
          );
        })}
      </ul>
      <div className="agent-foot">
        {hidden > 0 && (
          <button type="button" className="link-btn small" onClick={() => setShowAll(true)} data-agents-more="">
            {hidden} more
          </button>
        )}
        <button type="button" className="link-btn small agent-refresh" onClick={() => void refreshAgents()} disabled={st.loading} data-agents-refresh="">
          {st.loading ? <span className="spinner" /> : <Icon name="refresh" size={12} />} Look again
        </button>
      </div>
    </div>
  );
}
