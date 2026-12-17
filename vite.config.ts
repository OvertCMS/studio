import type { IncomingMessage, ServerResponse } from "node:http";
import react from "@vitejs/plugin-react";
import { loadEnv, type Plugin, type ProxyOptions } from "vite";
import { defineConfig } from "vitest/config";
import { workspacePlugin } from "./scripts/workspace-middleware";

/**
 * Studio is a static single-page app. Everything it asks of OvertCMS goes to relative URLs, which
 * this server (and nginx in the Docker image) passes to Core at `OVERTCMS_API_URL`, keeping the
 * browser's Host and Origin so Core's cookie session and origin checks see Studio's own address.
 */
const PROXIED = ["/admin-api", "/agent", "/delivery", "/mcp", "/oauth", "/.well-known"];

/**
 * `/studio-config.json`: the runtime settings (preview address, workspace switch, colours), written
 * from the environment so one build serves every site. nginx writes the same file at start.
 */
function studioConfig(env: Record<string, string>): Plugin {
  const previewPort = Number(env.STUDIO_PREVIEW_PORT || 0);
  const previewUrl = (env.STUDIO_PREVIEW_URL || "").trim().replace(/\/+$/, "") || (previewPort ? `http://localhost:${previewPort}` : undefined);
  const body = JSON.stringify({
    canvasUrl: env.STUDIO_CANVAS_URL || undefined,
    previewUrl,
    workspaceEnabled: Boolean((env.STUDIO_WORKSPACE_DIR || "").trim()) || undefined,
    theme: env.STUDIO_THEME || undefined,
    demo: env.STUDIO_DEMO || undefined,
  });
  const serve = (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    if (req.url?.split("?")[0] !== "/studio-config.json") return next();
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Cache-Control", "no-store");
    res.end(body);
  };
  return {
    name: "studio:config",
    configureServer: (server) => void server.middlewares.use(serve),
    configurePreviewServer: (server) => void server.middlewares.use(serve),
  };
}

/**
 * The Content-Security-Policy of the Docker image (docker/nginx.conf.template), also sent by
 * `npm run preview`: scripts from Studio only; the browser may call Studio, any https address
 * (the AI providers), this machine over http (a site on localhost, a local model server) and the
 * origins in STUDIO_CONNECT_SRC. The dev server sends none (its hot reload needs inline scripts).
 */
export function contentSecurityPolicy(connectSrc = ""): string {
  return `frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'; script-src 'self'; connect-src 'self' https: http://localhost:* http://127.0.0.1:* ${connectSrc}`.trim();
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  const target = (env.OVERTCMS_API_URL || "http://127.0.0.1:8080").replace(/\/+$/, "");
  const port = Number(env.STUDIO_PORT || 5173);
  const proxy: Record<string, ProxyOptions> = Object.fromEntries(PROXIED.map((path) => [path, { target, changeOrigin: false, ws: path === "/admin-api" }]));
  return {
    plugins: [react(), studioConfig(env), workspacePlugin(env)],
    server: { host: "127.0.0.1", port, strictPort: true, proxy },
    preview: { host: "127.0.0.1", port, strictPort: true, proxy, headers: { "Content-Security-Policy": contentSecurityPolicy(env.STUDIO_CONNECT_SRC) } },
    build: { target: "es2022", chunkSizeWarningLimit: 600 },
    test: { include: ["test/**/*.test.ts"], environment: "node" },
  };
});
