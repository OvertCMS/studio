/**
 * Connecting an outside assistant to this site: Core's MCP endpoint and the setup snippets for
 * Claude Desktop, ChatGPT and Cursor. Core serves Streamable HTTP MCP at `POST /mcp` with an
 * agent API key as a bearer token. Nothing here names a host: the endpoint is worked out from the
 * address Studio's own API calls go to, as the browser sees it.
 */

import { desktopInfo, isDesktop } from "../desktop/desktop";
import { activeCloudProject, isCloudMode } from "./cloud";
import { ADMIN_API } from "./endpoints";

/** Where Studio sends its API calls (the same base as every Admin API route). */
export const API_BASE = ADMIN_API;

/** What the snippets show until a real key is pasted in. */
export const KEY_PLACEHOLDER = "YOUR_AGENT_KEY";

/**
 * Core's MCP endpoint as a client can reach it: `<origin of the API>/mcp`. With a relative (or
 * proxied) API base that origin is the browser's own, the page Studio was loaded from.
 */
export function mcpEndpoint(apiBase: string, pageHref: string): string {
  const api = new URL(apiBase, pageHref);
  return new URL("/mcp", api.origin).href;
}

/**
 * In the desktop app, Studio's own address answers only its window, so clients reach the connected
 * Core at its own address (the built-in Core listens on this computer only). Null on the web.
 */
export function desktopMcpEndpoint(coreUrl = desktopInfo()?.connection?.coreUrl): string | null {
  return coreUrl ? `${coreUrl.replace(/\/+$/, "")}/mcp` : null;
}

/** In Cloud, clients reach the project's Core at the project's own address, not Studio's. Null elsewhere. */
export function cloudMcpEndpoint(deliveryUrl = isCloudMode() ? activeCloudProject()?.deliveryUrl : undefined): string | null {
  return deliveryUrl ? new URL("/mcp", deliveryUrl).href : null;
}

/** Tells Core which of its sites a request is for. A key opens one site only, and without this Core takes its default one. */
const SITE_HEADER = "X-OvertCMS-Site";

/** The endpoint for a client that is given an address and nothing else. */
export const mcpSiteEndpoint = (endpoint: string, site: string) => `${endpoint}?site=${encodeURIComponent(site)}`;

export type McpClient = "claude" | "chatgpt" | "cursor";

export interface McpSnippet {
  client: McpClient;
  label: string;
  /** Where the snippet goes. */
  where: string;
  text: string;
}

const json = (v: unknown) => JSON.stringify(v, null, 2);

/** A ready-to-paste setup for one client and one site; the key stays a placeholder unless one is given. */
export function mcpSnippet(client: McpClient, endpoint: string, key = KEY_PLACEHOLDER, site?: string): McpSnippet {
  const headers = { Authorization: `Bearer ${key}`, ...(site ? { [SITE_HEADER]: site } : {}) };
  switch (client) {
    case "claude":
      // Claude Desktop starts local (stdio) servers from its config; the zero-dependency
      // @overtcms/mcp bridge forwards to the HTTP endpoint with the key as a bearer token.
      return {
        client,
        label: "Claude Desktop",
        where: "claude_desktop_config.json",
        text: json({ mcpServers: { overtcms: { command: "npx", args: ["-y", "@overtcms/mcp"], env: { OVERTCMS_URL: endpoint, OVERTCMS_API_KEY: key, ...(site ? { OVERTCMS_SITE: site } : {}) } } } }),
      };
    case "cursor":
      return {
        client,
        label: "Cursor",
        where: ".cursor/mcp.json",
        text: json({ mcpServers: { overtcms: { url: endpoint, headers } } }),
      };
    case "chatgpt":
      // ChatGPT's own connectors sign in with OAuth; with an agent key, the Responses API takes
      // a remote MCP server as a tool.
      return {
        client,
        label: "ChatGPT",
        where: "Responses API · tools",
        text: json({ type: "mcp", server_label: "overtcms", server_url: endpoint, headers, require_approval: "always" }),
      };
  }
}

export const MCP_CLIENTS: McpClient[] = ["claude", "chatgpt", "cursor"];

/** The clients that can reach the endpoint: ChatGPT calls from its own servers, never from this computer. */
export const mcpClients = (onThisComputer: boolean): McpClient[] => (onThisComputer ? MCP_CLIENTS.filter((c) => c !== "chatgpt") : MCP_CLIENTS);

/** The app's own server wants the window's cookie before it passes a request on; it never sends the session with a key. */
const credentials = (): RequestCredentials => (isDesktop() ? "same-origin" : "omit");

/**
 * Sign-in with OAuth (no key): clients that do the OAuth dance themselves only need the address,
 * the site's own (`mcpSiteEndpoint`).
 * Shown when Core answers `/.well-known/oauth-authorization-server`.
 */
export function mcpOAuthSnippet(client: McpClient, endpoint: string): McpSnippet {
  switch (client) {
    case "claude":
      return { client, label: "Claude", where: "Settings › Connectors › Add custom connector", text: `Name: OvertCMS\nRemote MCP server URL: ${endpoint}` };
    case "chatgpt":
      return { client, label: "ChatGPT", where: "Settings › Connectors › Create", text: `Name: OvertCMS\nMCP server URL: ${endpoint}\nAuthentication: OAuth` };
    case "cursor":
      return { client, label: "Cursor", where: ".cursor/mcp.json", text: json({ mcpServers: { overtcms: { url: endpoint } } }) };
  }
}

/** A Core address beside the API's own origin, or the Cloud project's (`/.well-known/…`, `/agent/v1/…`). */
export function coreHref(path: string, apiBase = cloudMcpEndpoint() ?? API_BASE, pageHref = location.href): string {
  return new URL(path, new URL(apiBase, pageHref).origin).href;
}

/** Whether Core signs MCP clients in with OAuth: its authorization-server metadata answers. */
export async function oauthAvailable(): Promise<boolean> {
  try {
    const r = await fetch(coreHref("/.well-known/oauth-authorization-server"), { credentials: credentials(), headers: { Accept: "application/json" } });
    return r.ok;
  } catch {
    return false;
  }
}

/**
 * The prompt Core writes for one agent key (GET /agent/v1/prompt): what the site holds and how to
 * work with it, scoped to that key and the site it opens. Null when the key may not read the schema, or on any error.
 */
export async function agentPrompt(secret: string, site: string): Promise<string | null> {
  try {
    const r = await fetch(coreHref("/agent/v1/prompt"), { credentials: credentials(), headers: { Authorization: `Bearer ${secret}`, Accept: "text/markdown", [SITE_HEADER]: site } });
    if (!r.ok) return null;
    const text = await r.text();
    return text.trim() ? text : null;
  } catch {
    return null;
  }
}
