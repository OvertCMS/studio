/**
 * "Your AI accounts": the agents on this computer (src/ai/agents.ts), each with whether it is
 * installed and signed in, and its own sign-in. First in Connect AI and in Settings → AI & models;
 * an API key comes second.
 *
 * The four core providers (Claude Code, Codex, Antigravity, OpenCode) always show, each with the
 * line that tells it apart (Antigravity is not the Gemini CLI); the optional CLIs fold under
 * "More" until one is installed, signed in, in use or being installed.
 */
import { useState, useSyncExternalStore } from "react";
import { cancelAgentInstall, cancelAgentSignIn, installAgent, isPrimaryAgent, refreshAgents, signInAgent, signOutAgent, submitAgentSignInCode, useAgents, type LocalAgent } from "../agents";
import { activeConfig, keysVersion, subscribeKeys, useLocalAgent } from "../keys";
import { desktop } from "../../desktop/desktop";
import { useStore } from "../../lib/store";
import { Button, cx } from "../../ui/controls";
import { Icon } from "../../ui/Icon";

function statusOf(a: LocalAgent): string {
  if (!a.installed) return a.appInstalled ? "The app is here, without its command line" : "Not on this computer";
  if (a.unsupported) return a.note || "Version not supported yet";
  if (a.auth === "signed-in") {
    const base = a.account ? `Signed in as ${a.account}` : "Signed in";
    return a.envKeyActive ? `${base} · Uses an API key from your environment` : base;
  }
  if (a.auth === "signed-out") return "Not signed in";
  return a.envKeyActive ? "Installed · Uses an API key from your environment" : "Installed";
}

export function AgentList({ compact = false, onUsed }: { compact?: boolean; onUsed?: () => void }) {
  const s = useStore();
  const st = useAgents();
  useSyncExternalStore(subscribeKeys, keysVersion);
  const current = activeConfig();
  const activeAgentId = current?.provider === "agent" ? (current.agentId ?? null) : null;
  const [busy, setBusy] = useState<string | null>(null);
  const [codes, setCodes] = useState<Record<string, string>>({});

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

  // The core providers always; an optional CLI only once it is here (or on its way), the rest under "More".
  const [more, setMore] = useState(false);
  const shown = (a: LocalAgent) => isPrimaryAgent(a) || a.installed || a.auth === "signed-in" || activeAgentId === a.id || Boolean(st.flows[a.id]);
  const folded = st.agents.filter((a) => !shown(a));
  const list = more ? st.agents : st.agents.filter(shown);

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
      <ul className="agent-list">
        {list.map((a) => {
          const flow = st.flows[a.id];
          const on = a.auth === "signed-in";
          const inUse = activeAgentId === a.id;
          const usable = st.chat && a.installed && !a.unsupported && (on || a.auth === "unknown");
          const status =
            flow && !flow.error
              ? flow.kind === "install"
                ? flow.lastLine || "Installing…"
                : flow.kind === "browser"
                  ? flow.needsCode
                    ? flow.codeSubmitted
                      ? "Completing sign-in…"
                      : `Paste the code from ${a.name}`
                    : "Waiting for your browser…"
                  : "Finish in Terminal, then come back"
              : statusOf(a);
          return (
            <li key={a.id} className={cx("agent", !a.installed && "off")} data-agent={a.id} data-agent-auth={a.installed ? a.auth : "missing"} data-agent-primary={isPrimaryAgent(a) ? "" : undefined}>
              <div className={cx("agent-row", a.description && "has-desc")}>
                <span className={cx("ai-dot", (on || inUse) && "on")} aria-hidden="true" />
                <span className="agent-name">
                  <strong>{a.name}</strong>
                  {!a.description && <span className="muted small">{a.maker}</span>}
                </span>
                {a.description && (
                  <span className="agent-desc small" data-tip={a.description} data-tip-overflow="" data-agent-desc={a.id}>
                    {a.description}
                  </span>
                )}
                {/* Where its program is (and its version), or the status itself when it is cut short. */}
                <span
                  className="agent-status small ellipsis"
                  data-tip={a.path ? `${a.path}${a.version ? ` · ${a.version}` : ""}` : status}
                  data-tip-overflow={a.path ? undefined : ""}
                >
                  {status}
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
                      <Button size="sm" kind="outline" icon="refresh" disabled={st.loading} onClick={() => void refreshAgents(true, true)} data-agent-check={a.id}>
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
                  {flow.needsCode
                    ? "Finish signing in in your browser. If it shows a code instead of returning automatically, paste it below."
                    : "Did no browser open?"}{" "}
                  <button type="button" className="link-btn" onClick={() => void desktop.openExternal(flow.url!)}>
                    Open the sign-in page
                  </button>
                </p>
              )}
              {flow?.needsCode && !flow.error && (
                <form
                  className="agent-flow agent-code-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const value = (codes[a.id] ?? "").trim();
                    if (!value || flow.codeSubmitted || busy === a.id) return;
                    void act(a.id, async () => {
                      await submitAgentSignInCode(a.id, value);
                    });
                  }}
                >
                  <input
                    type="text"
                    className="input agent-code-input"
                    placeholder={`Paste the code from ${a.name}…`}
                    aria-label={`Authorization code for ${a.name}`}
                    autoComplete="off"
                    spellCheck={false}
                    value={codes[a.id] ?? ""}
                    disabled={flow.codeSubmitted || busy === a.id}
                    onChange={(e) => setCodes((prev) => ({ ...prev, [a.id]: e.target.value }))}
                    data-agent-code-input={a.id}
                  />
                  <Button
                    size="sm"
                    kind="primary"
                    type="submit"
                    disabled={!(codes[a.id] ?? "").trim() || flow.codeSubmitted || busy === a.id}
                    data-agent-code-submit={a.id}
                  >
                    {flow.codeSubmitted ? "Verifying…" : "Continue"}
                  </Button>
                </form>
              )}
              {flow?.codeError && !flow.error && (
                <p className="agent-flow small field-error" role="alert">
                  {flow.codeError}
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
        {folded.length > 0 && (
          <button
            type="button"
            className="link-btn small agent-more"
            aria-expanded={more}
            onClick={() => setMore(!more)}
            data-tip={more ? undefined : folded.map((a) => a.name).join(", ")}
            data-agents-more=""
          >
            <Icon name="chevron-right" size={12} />
            {more ? "Fewer" : "More"}
            {!more && <span className="agent-more-count">{folded.length}</span>}
          </button>
        )}
        <button type="button" className="link-btn small agent-refresh" onClick={() => void refreshAgents(true)} disabled={st.loading} data-agents-refresh="">
          {st.loading ? <span className="spinner" /> : <Icon name="refresh" size={12} />} Look again
        </button>
      </div>
    </div>
  );
}
