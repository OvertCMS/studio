/**
 * Settings → Connect external AI: this deployment's MCP endpoint (worked out from the address
 * Studio's API calls reach Core at, never a fixed host, and naming the open site) and copy-ready setups for Claude Desktop,
 * ChatGPT and Cursor, each with a placeholder for an agent key made below. When Core signs MCP
 * clients in with OAuth (it answers /.well-known/oauth-authorization-server), a second way: sign
 * in, no key. The agent discovery file (/.well-known/agent-cms.json) is linked for developers.
 */
import { useEffect, useState } from "react";
import { isLocalCore } from "../../desktop/desktop";
import { API_BASE, cloudMcpEndpoint, desktopMcpEndpoint, KEY_PLACEHOLDER, mcpClients, mcpEndpoint, mcpOAuthSnippet, mcpSiteEndpoint, mcpSnippet, oauthAvailable, type McpClient } from "../../lib/mcp";
import { useStore } from "../../lib/store";
import { CodeViewer } from "../../ui/CodeViewer";
import { Button, HelpTip, cx } from "../../ui/controls";
import { Icon } from "../../ui/Icon";

export function McpConnect({ onNewKey }: { onNewKey?: () => void }) {
  const site = useStore().slug ?? "default";
  const core = cloudMcpEndpoint() ?? desktopMcpEndpoint() ?? mcpEndpoint(API_BASE, location.href);
  const endpoint = mcpSiteEndpoint(core, site);
  const local = isLocalCore();
  const [client, setClient] = useState<McpClient>("claude");
  const [copied, setCopied] = useState(false);
  const [oauth, setOauth] = useState(false);
  const [how, setHow] = useState<"key" | "oauth">("key");
  useEffect(() => {
    let live = true;
    void oauthAvailable().then((ok) => {
      if (!live) return;
      setOauth(ok);
      if (ok) setHow("oauth");
    });
    return () => {
      live = false;
    };
  }, []);
  const snip = (c: McpClient) => (how === "oauth" ? mcpOAuthSnippet(c, endpoint) : mcpSnippet(c, core, KEY_PLACEHOLDER, site));
  const snippet = snip(client);
  const copy = () =>
    void navigator.clipboard?.writeText(endpoint).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1400);
      },
      () => undefined,
    );
  return (
    <section className="mcp-card" aria-labelledby="mcp-title" data-mcp-card="" data-set-section="mcp">
      <header className="mcp-head">
        <span className="mcp-icon" aria-hidden="true">
          <Icon name="plug" size={16} />
        </span>
        <h3 id="mcp-title">MCP server</h3>
        <HelpTip label="About this address">
          {local
            ? "Assistants on this Mac reach your site here while Studio is open. An agent key signs each request."
            : "Core serves MCP at /mcp, and this is where clients reach it. An agent key signs each request."}
        </HelpTip>
        <span className="mcp-fill" />
        {onNewKey && (
          <Button size="sm" kind="outline" icon="key" onClick={onNewKey} data-mcp-new-key="">
            New agent key
          </Button>
        )}
      </header>
      {oauth && (
        <div className="mcp-how" role="radiogroup" aria-label="How clients sign in" data-mcp-oauth="">
          <label className="check-line">
            <input type="radio" name="mcp-how" checked={how === "oauth"} onChange={() => setHow("oauth")} data-mcp-how="oauth" />
            <span>Sign in with OAuth (no key)</span>
          </label>
          <label className="check-line">
            <input type="radio" name="mcp-how" checked={how === "key"} onChange={() => setHow("key")} data-mcp-how="key" />
            <span>With an agent key</span>
          </label>
        </div>
      )}
      <div className="mcp-endpoint">
        <input className="input mono" readOnly value={endpoint} aria-label="MCP endpoint" onFocus={(e) => e.currentTarget.select()} data-mcp-endpoint={endpoint} />
        <Button kind="outline" icon={copied ? "check" : "copy"} onClick={copy} data-mcp-copy="">
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
      <CodeViewer
        className="mcp-snippet"
        label={snippet.where}
        text={snippet.text}
        maxHeight={320}
        toolbar={
          <div className="code-tabs" role="tablist" aria-label="Client">
            {mcpClients(local).map((c) => (
              <button key={c} type="button" role="tab" aria-selected={c === client} className={cx("code-tab", c === client && "on")} onClick={() => setClient(c)} data-mcp-client={c}>
                {snip(c).label}
              </button>
            ))}
            <span className="mcp-where mono" data-mcp-where={client}>
              {snippet.where}
            </span>
          </div>
        }
      />
      <p className="mcp-foot muted small">
        Building an agent?{" "}
        <a href={core.replace(/\/mcp$/, "/.well-known/agent-cms.json")} target="_blank" rel="noopener" data-agent-discovery="">
          The discovery file <Icon name="external" size={12} />
        </a>{" "}
        lists every endpoint, scope and limit.
      </p>
    </section>
  );
}
