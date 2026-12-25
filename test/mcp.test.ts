import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { API_BASE, KEY_PLACEHOLDER, MCP_CLIENTS, agentPrompt, cloudMcpEndpoint, coreHref, desktopMcpEndpoint, mcpClients, mcpEndpoint, mcpOAuthSnippet, mcpSiteEndpoint, mcpSnippet } from "../src/lib/mcp";

describe("the MCP endpoint", () => {
  it("is the origin of a relative (proxied) API base, as the browser sees it, plus /mcp", () => {
    expect(mcpEndpoint(API_BASE, "https://studio.example.com/settings/connect")).toBe("https://studio.example.com/mcp");
    expect(mcpEndpoint("/admin-api/v1", "http://localhost:5181/")).toBe("http://localhost:5181/mcp");
    expect(mcpEndpoint("admin-api/v1", "https://cms.example.org/studio/settings/connect")).toBe("https://cms.example.org/mcp");
  });

  it("follows an absolute API base to its own origin, whatever its path", () => {
    expect(mcpEndpoint("https://core.example.net/admin-api/v1", "https://studio.example.com/")).toBe("https://core.example.net/mcp");
    expect(mcpEndpoint("http://127.0.0.1:8080/admin-api/v1/", "https://studio.example.com/")).toBe("http://127.0.0.1:8080/mcp");
  });

  it("names no host in the code: the endpoint comes from the page and the API base only", () => {
    const src = readFileSync(new URL("../src/lib/mcp.ts", import.meta.url), "utf8");
    const card = readFileSync(new URL("../src/pages/settings/McpConnect.tsx", import.meta.url), "utf8");
    for (const code of [src, card]) {
      expect(code).not.toMatch(/https?:\/\/(?!\S*example)[a-z0-9.-]+\.[a-z]{2,}/i);
      expect(code).not.toMatch(/overtcms\.(app|com)\b(?!\/mcp")/);
      expect(code).not.toMatch(/localhost|127\.0\.0\.1/);
    }
    expect(card).toMatch(/mcpEndpoint\(API_BASE, location\.href\)/);
  });
});

describe("in the desktop app", () => {
  it("gives clients the Core's own address, which needs only their key, not the app window's cookie", () => {
    expect(desktopMcpEndpoint("http://127.0.0.1:47825")).toBe("http://127.0.0.1:47825/mcp");
    expect(desktopMcpEndpoint("https://cms.example.com/core/")).toBe("https://cms.example.com/core/mcp");
    expect(desktopMcpEndpoint(undefined)).toBeNull();
    const card = readFileSync(new URL("../src/pages/settings/McpConnect.tsx", import.meta.url), "utf8");
    expect(card).toMatch(/desktopMcpEndpoint\(\) \?\? mcpEndpoint/);
  });

  it("offers only clients that run on this computer", () => {
    expect(mcpClients(true)).toEqual(["claude", "cursor"]);
    expect(mcpClients(false)).toEqual(MCP_CLIENTS);
  });
});

describe("the setup snippets", () => {
  const endpoint = "https://studio.example.com/mcp";

  it("has one for Claude Desktop, ChatGPT and Cursor, each with the endpoint and the key placeholder", () => {
    expect(MCP_CLIENTS).toEqual(["claude", "chatgpt", "cursor"]);
    for (const client of MCP_CLIENTS) {
      const s = mcpSnippet(client, endpoint);
      expect(s.text).toContain(endpoint);
      expect(s.text).toContain(KEY_PLACEHOLDER);
      expect(() => JSON.parse(s.text)).not.toThrow();
      expect(s.text).not.toMatch(/ocms_(live|test)_[a-z0-9]/i);
    }
  });

  it("Claude Desktop runs the @overtcms/mcp bridge with the endpoint and the key in its environment", () => {
    const cfg = JSON.parse(mcpSnippet("claude", endpoint).text);
    expect(cfg.mcpServers.overtcms).toEqual({ command: "npx", args: ["-y", "@overtcms/mcp"], env: { OVERTCMS_URL: endpoint, OVERTCMS_API_KEY: KEY_PLACEHOLDER } });
    expect(mcpSnippet("claude", endpoint).where).toBe("claude_desktop_config.json");
  });

  it("Cursor talks HTTP to the endpoint with the key as a bearer token", () => {
    const cfg = JSON.parse(mcpSnippet("cursor", endpoint).text);
    expect(cfg.mcpServers.overtcms).toEqual({ url: endpoint, headers: { Authorization: `Bearer ${KEY_PLACEHOLDER}` } });
  });

  it("ChatGPT (the Responses API) gets a remote MCP tool that asks before each call", () => {
    const tool = JSON.parse(mcpSnippet("chatgpt", endpoint).text);
    expect(tool).toMatchObject({ type: "mcp", server_label: "overtcms", server_url: endpoint, headers: { Authorization: `Bearer ${KEY_PLACEHOLDER}` }, require_approval: "always" });
  });

  it("puts a real key in when one is given", () => {
    const s = mcpSnippet("cursor", endpoint, "ocms_live_abc");
    expect(s.text).toContain("Bearer ocms_live_abc");
    expect(s.text).not.toContain(KEY_PLACEHOLDER);
  });
});

describe("signing in with OAuth, and Core's other addresses", () => {
  const endpoint = "https://studio.example.com/mcp";
  it("needs no key: only the address, for every client", () => {
    for (const c of MCP_CLIENTS) {
      const s = mcpOAuthSnippet(c, endpoint);
      expect(s.text).toContain(endpoint);
      expect(s.text).not.toContain("Bearer");
      expect(s.text).not.toContain(KEY_PLACEHOLDER);
    }
    expect(JSON.parse(mcpOAuthSnippet("cursor", endpoint).text)).toEqual({ mcpServers: { overtcms: { url: endpoint } } });
  });
  it("finds /.well-known and /agent beside the API's origin", () => {
    expect(coreHref("/.well-known/agent-cms.json", "/admin-api/v1", "http://127.0.0.1:5191/settings/connect")).toBe("http://127.0.0.1:5191/.well-known/agent-cms.json");
    expect(coreHref("/agent/v1/prompt", "https://core.example.net/admin-api/v1", "https://studio.example.com/")).toBe("https://core.example.net/agent/v1/prompt");
  });
});

describe("naming the site, since a key opens one site only", () => {
  const endpoint = "https://studio.example.com/mcp";
  afterEach(() => vi.unstubAllGlobals());

  it("each client gets it the way it can send it, the default site too", () => {
    for (const site of ["default", "second"]) {
      expect(JSON.parse(mcpSnippet("claude", endpoint, KEY_PLACEHOLDER, site).text).mcpServers.overtcms.env).toEqual({ OVERTCMS_URL: endpoint, OVERTCMS_API_KEY: KEY_PLACEHOLDER, OVERTCMS_SITE: site });
      expect(JSON.parse(mcpSnippet("cursor", endpoint, KEY_PLACEHOLDER, site).text).mcpServers.overtcms).toEqual({ url: endpoint, headers: { Authorization: `Bearer ${KEY_PLACEHOLDER}`, "X-OvertCMS-Site": site } });
      expect(JSON.parse(mcpSnippet("chatgpt", endpoint, KEY_PLACEHOLDER, site).text).headers).toEqual({ Authorization: `Bearer ${KEY_PLACEHOLDER}`, "X-OvertCMS-Site": site });
    }
  });

  it("the address alone (copied, or for OAuth) carries it, encoded", () => {
    expect(mcpSiteEndpoint(endpoint, "second")).toBe("https://studio.example.com/mcp?site=second");
    expect(mcpSiteEndpoint(endpoint, "a&b c")).toBe("https://studio.example.com/mcp?site=a%26b%20c");
    for (const c of MCP_CLIENTS) expect(mcpOAuthSnippet(c, mcpSiteEndpoint(endpoint, "second")).text).toContain("/mcp?site=second");
  });

  it("the card shows the open site's setups, and changes with it", () => {
    const card = readFileSync(new URL("../src/pages/settings/McpConnect.tsx", import.meta.url), "utf8");
    expect(card).toMatch(/const site = useStore\(\)\.slug/);
    expect(card).toMatch(/const endpoint = mcpSiteEndpoint\(core, site\)/);
    expect(card).toMatch(/mcpSnippet\(c, core, KEY_PLACEHOLDER, site\)/);
  });

  it("in Cloud, clients reach the project's own address", () => {
    expect(cloudMcpEndpoint("https://field-notes.example.com/delivery/v1")).toBe("https://field-notes.example.com/mcp");
    expect(cloudMcpEndpoint()).toBeNull();
  });

  it("asks Core for a key's prompt on the key's site", async () => {
    vi.stubGlobal("location", { href: "https://studio.example.com/settings/connect" });
    const fetched = vi.fn(async (_url: string, _init?: RequestInit) => new Response("# The site"));
    vi.stubGlobal("fetch", fetched);
    expect(await agentPrompt("ocms_test_key", "second")).toBe("# The site");
    expect(fetched.mock.calls[0]![0]).toBe("https://studio.example.com/agent/v1/prompt");
    expect(fetched.mock.calls[0]![1]!.headers).toMatchObject({ Authorization: "Bearer ocms_test_key", "X-OvertCMS-Site": "second" });
  });
});
