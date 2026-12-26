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
import { isMacPlatform } from "../../lib/shortcuts";
import { useStore } from "../../lib/store";
import { Badge, Button, ExternalLink, Modal, Skeleton, cx } from "../../ui/controls";

function statusOf(a: LocalAgent): string {
  if (!a.installed) return a.appInstalled ? "Its command-line tool is missing" : "Not installed";
  if (a.unsupported) return a.note || "Version not supported yet";
  if (a.auth === "signed-in") {
    const base = a.account ? `Signed in as ${a.account}` : "Signed in";
    return a.envKeyActive ? `${base}, with an API key from this computer’s settings` : base;
  }
  if (a.auth === "signed-out") return "Not signed in";
  return a.envKeyActive ? "Uses an API key from this computer’s settings" : "Installed";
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

  // The core providers always; an optional CLI only once it is here (or on its way), the rest in a dialog.
  const [more, setMore] = useState(false);
  const shown = (a: LocalAgent) => isPrimaryAgent(a) || a.installed || a.auth === "signed-in" || activeAgentId === a.id || Boolean(st.flows[a.id]);
  const folded = st.agents.filter((a) => !shown(a));
  const list = st.agents.filter(shown);

  const again = (
    <Button kind="outline" icon="refresh" onClick={() => void refreshAgents(true)} disabled={st.loading} data-agents-refresh="">
      {st.loading ? "Checking…" : "Check again"}
    </Button>
  );
  if (!st.agents.length)
    return st.error ? (
      <div className="agent-empty small" role="alert" data-agents="loading">
        <span className="field-error">{st.error}</span>
        {again}
      </div>
    ) : (
      <div data-agents="loading">
        <Skeleton rows={4} />
      </div>
    );

  const row = (a: LocalAgent) => {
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
            : isMacPlatform()
              ? "Finish in Terminal, then come back"
              : "Finish in the terminal window, then come back"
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
            data-tip={a.path ? `${a.path}${a.version ? ` (version ${a.version})` : ""}` : status}
            data-tip-overflow={a.path ? undefined : ""}
          >
            {status}
          </span>
          <span className="agent-actions">
            {!a.installed ? (
              flow && flow.kind === "install" && !flow.error ? (
                <Button kind="outline" onClick={() => void cancelAgentInstall(a.id)} data-agent-cancel-install={a.id}>
                  Cancel
                </Button>
              ) : a.install ? (
                <Button kind="outline" icon="download" disabled={busy === a.id} onClick={() => void act(a.id, () => installAgent(a.id))} data-agent-install={a.id}>
                  Install
                </Button>
              ) : (
                <ExternalLink kind="outline" href={a.docs} data-agent-get={a.id}>
                  How to install
                </ExternalLink>
              )
            ) : flow && !flow.error ? (
              flow.kind === "browser" ? (
                <Button kind="outline" onClick={() => void cancelAgentSignIn(a.id)} data-agent-cancel={a.id}>
                  Cancel
                </Button>
              ) : (
                <Button kind="outline" icon="refresh" disabled={st.loading} onClick={() => void refreshAgents(true, true)} data-agent-check={a.id}>
                  Check again
                </Button>
              )
            ) : on ? (
              <>
                {a.canSignOut && !compact && (
                  <Button kind="outline" disabled={busy === a.id} onClick={() => void act(a.id, () => signOutAgent(a.id))} data-agent-sign-out={a.id}>
                    Sign out
                  </Button>
                )}
                {inUse ? (
                  <Badge tone="live">In use</Badge>
                ) : (
                  <Button kind="outline" disabled={!usable} onClick={() => pickAgent(a)} data-agent-use={a.id}>
                    Use
                  </Button>
                )}
              </>
            ) : (
              <>
                <Button kind="outline" disabled={busy === a.id} onClick={() => void act(a.id, () => signInAgent(a.id))} data-agent-sign-in={a.id}>
                  Sign in
                </Button>
                {inUse ? (
                  <Badge tone="live">In use</Badge>
                ) : (
                  a.auth === "unknown" &&
                  st.chat && (
                    <Button kind="outline" onClick={() => pickAgent(a)} data-agent-use={a.id}>
                      Use
                    </Button>
                  )
                )}
              </>
            )}
          </span>
        </div>
        {flow?.url && !flow.error && (
          <p className="agent-flow small muted">
            {flow.needsCode
              ? "Finish signing in in your browser. If it shows a code, paste it below."
              : "Did no browser open?"}{" "}
            <ExternalLink href={flow.url}>Open the sign-in page</ExternalLink>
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
  };

  return (
    <div className={cx("agents", compact && "agents-compact")} data-agents="">
      <ul className="agent-list">
        {list.map(row)}
      </ul>
      <div className="agent-foot">
        {folded.length > 0 && (
          <Button kind="outline" aria-haspopup="dialog" onClick={() => setMore(true)} title={folded.map((a) => a.name).join(", ")} data-agents-more="">
            More AI apps
          </Button>
        )}
        {again}
      </div>
      {more && folded.length > 0 && (
        <Modal title="More AI apps" onClose={() => setMore(false)} width={560}>
          <ul className="agent-list">{folded.map(row)}</ul>
        </Modal>
      )}
    </div>
  );
}
