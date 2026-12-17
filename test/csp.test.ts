/**
 * The Docker image's Content-Security-Policy: docker/nginx.conf.template rendered the way the nginx
 * image does it (envsubst of the variables that are defined, and only those), with
 * STUDIO_CONNECT_SRC set and left empty. No dependency: the template is read and substituted here.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { contentSecurityPolicy } from "../vite.config";

const root = join(__dirname, "..");
const template = readFileSync(join(root, "docker/nginx.conf.template"), "utf8");
const dockerfile = readFileSync(join(root, "Dockerfile"), "utf8");

/** What the nginx image's 20-envsubst-on-templates.sh does: `envsubst "${A} ${B} …"` for the defined variables. */
function envsubst(text: string, env: Record<string, string>): string {
  let out = text;
  for (const [name, value] of Object.entries(env)) out = out.replaceAll(`\${${name}}`, value).replace(new RegExp(`\\$${name}(?![A-Za-z0-9_])`, "g"), value);
  return out;
}

/** The variables the image defines (its ENV lines), as `docker run` sees them before any -e. */
function imageEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const m of dockerfile.matchAll(/^ENV\s+([\s\S]*?)(?<!\\)$/gm)) {
    for (const pair of m[1]!.replace(/\\\n/g, " ").matchAll(/([A-Z_][A-Z0-9_]*)=("[^"]*"|\S*)/g)) env[pair[1]!] = pair[2]!.replace(/^"|"$/g, "");
  }
  return env;
}

const policies = (conf: string) => [...conf.matchAll(/add_header Content-Security-Policy "([^"]*)" always;/g)].map((m) => m[1]!);

describe("the Content-Security-Policy", () => {
  it("the image defines STUDIO_CONNECT_SRC (empty), so nginx always gets a value", () => {
    const env = imageEnv();
    expect(env).toHaveProperty("STUDIO_CONNECT_SRC", "");
    expect(env).toHaveProperty("OVERTCMS_API_URL");
  });

  it("left empty: scripts from Studio only, connections to Studio, https and this machine; nothing unreplaced", () => {
    const conf = envsubst(template, imageEnv());
    const list = policies(conf);
    expect(list).toHaveLength(2);
    expect(new Set(list).size).toBe(1);
    const csp = list[0]!;
    expect(csp).toBe(`frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'; script-src 'self'; connect-src 'self' https: http://localhost:* http://127.0.0.1:* `);
    expect(conf).not.toContain("${");
    // Browsers reject IPv6 literals ("http://[::1]:*") in source lists and log an error on every page.
    expect(csp).not.toContain("[");
    // nginx's own variables are left alone.
    expect(conf).toContain("$http_upgrade");
    expect(conf).toContain("$proxy_add_x_forwarded_for");
    // No frame-src or default-src: the site's canvas page still loads in Studio's iframe.
    expect(csp).not.toMatch(/default-src|frame-src|child-src/);
    expect(csp.trim()).toBe(contentSecurityPolicy(""));
  });

  it("set: the origins join connect-src in both places", () => {
    const extra = "http://gpu.example.com:11434 http://models.example.com";
    const conf = envsubst(template, { ...imageEnv(), STUDIO_CONNECT_SRC: extra });
    const list = policies(conf);
    expect(list).toHaveLength(2);
    for (const csp of list) {
      expect(csp).toContain(`connect-src 'self' https: http://localhost:* http://127.0.0.1:* ${extra}`);
      // Plain http elsewhere stays out unless listed.
      expect(csp).not.toMatch(/connect-src[^;]* http:(\s|;|$)/);
      expect(csp).toContain("script-src 'self'");
      expect(csp).toContain("frame-ancestors 'none'");
    }
    expect(list[0]).toBe(contentSecurityPolicy(extra));
    expect(conf).not.toContain("${");
  });

  it("not defined at all, the template would keep the placeholder: why the image defines it", () => {
    const { STUDIO_CONNECT_SRC: _, ...rest } = imageEnv();
    expect(envsubst(template, rest)).toContain("${STUDIO_CONNECT_SRC}");
  });

  it("the start script refuses a value that is not a list of origins", () => {
    const script = join(root, "docker/40-studio-config.sh");
    for (const bad of [`x" always; add_header X "y`, "https://a.example.com; script-src *", "'unsafe-inline'"]) {
      const r = spawnSync("sh", [script], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", STUDIO_CONNECT_SRC: bad }, encoding: "utf8" });
      expect(r.status, bad).toBe(1);
      expect(r.stderr).toContain("STUDIO_CONNECT_SRC");
    }
  });

  it("index.html has no inline script, so script-src 'self' holds", () => {
    const html = readFileSync(join(root, "index.html"), "utf8");
    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
    expect(scripts.length).toBeGreaterThan(0);
    for (const [, attrs, body] of scripts) {
      expect(attrs).toMatch(/\bsrc="/);
      expect(body!.trim()).toBe("");
    }
    expect(html).not.toMatch(/\son[a-z]+=/i);
    expect(existsSync(join(root, "public/theme-boot.js"))).toBe(true);
  });
});
