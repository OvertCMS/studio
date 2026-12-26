/**
 * Site settings → Domains: the controller against a stubbed OvertCMS Cloud (its replies shaped as
 * the Studio domain routes give them), and the page drawn from its state without a browser.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configureApiTransport } from "../src/lib/api";
import { cloudState, configureCloud, setActiveCloudProject, type CloudCustomDomain, type CloudProject, type CloudProjectDomainsOverview } from "../src/lib/cloud";
import {
  DomainsController,
  canRouteAdmin,
  defaultRoute,
  dnsRecordsOf,
  dnsSteps,
  domainError,
  domainStatus,
  hostnameProblem,
  normalizeHostname,
  oneClickUrl,
  planLimit,
  routeOptions,
  type DomainsState,
} from "../src/lib/domains";
import { store } from "../src/lib/store";
import { workspacePreviewState } from "../src/lib/workspace";
import { AddDomainDialog, DemoProjectDomains, DomainsLocalNote, DomainsView, type DomainsActions } from "../src/pages/settings/Domains";
import { bindCloudProjectTransport, clearCloudRuntime } from "../src/shell/cloudSession";

// A dialog and a field's help are drawn into the page's body, and there is no page here: their contents alone.
vi.mock("../src/ui/controls", async (orig) => {
  const inside = ({ children }: { children?: unknown }) => children;
  return { ...(await orig<object>()), Modal: inside, FieldShell: inside };
});

class MemoryStorage implements Storage {
  private m = new Map<string, string>();
  get length() {
    return this.m.size;
  }
  clear() {
    this.m.clear();
  }
  getItem(k: string) {
    return this.m.has(k) ? this.m.get(k)! : null;
  }
  key(i: number) {
    return [...this.m.keys()][i] ?? null;
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
  setItem(k: string, v: string) {
    this.m.set(k, String(v));
  }
}

const API = "https://api.cloud.test";
const APP = "https://app.cloud.test";
const PID = "proj_1";

const project = (live: string): CloudProject => ({
  id: PID,
  orgId: "org_1",
  orgName: "Studio Org",
  planTier: "starter",
  name: "Field Notes",
  slug: "field-notes",
  status: "provisioning",
  primaryDomain: "field-notes.overtcms.app",
  primaryDomainTarget: "client_with_admin",
  adminUrl: "https://field-notes.overtcms.app/admin",
  deliveryUrl: "https://field-notes.overtcms.app/delivery/v1",
  liveSiteUrl: live,
  retention: { planTier: "starter", retentionDays: 30, maxThreads: 50 },
});

const overview = (over: Partial<CloudProjectDomainsOverview> = {}): CloudProjectDomainsOverview => ({
  projectId: PID,
  primaryDomain: "field-notes.overtcms.app",
  primaryDomainTarget: "client_with_admin",
  adminUrl: "https://field-notes.overtcms.app/admin",
  deliveryUrl: "https://field-notes.overtcms.app/delivery/v1",
  liveSiteUrl: "https://field-notes.overtcms.app",
  customDomainsAllowed: true,
  maxCustomDomains: 2,
  clients: [{ id: "cl_1", name: "Field Notes site", status: "running", publicUrl: "https://field-notes.overtcms.app" }],
  domains: [],
  ...over,
});

const domain = (hostname: string, over: Partial<CloudCustomDomain> = {}): CloudCustomDomain => ({
  id: `dom_${hostname.replace(/\W/g, "_")}`,
  projectId: PID,
  orgId: "org_1",
  hostname,
  status: "pending_verification",
  target: "client_with_admin",
  verificationToken: "overtcms-verify=0123abcd",
  txtRecordName: `_overtcms-verify.${hostname}`,
  cnameTarget: "edge.overtcms.app",
  createdAt: "2026-12-16T10:00:00Z",
  updatedAt: "2026-12-16T10:00:00Z",
  ...over,
});

interface Call {
  method: string;
  path: string;
  body?: Record<string, unknown>;
}

/**
 * A Cloud that keeps one project's domains: it refuses a domain past the plan, a primary address
 * that would leave Admin unreachable, and a verification before the TXT record is there, as the
 * real one does. Its DNS setup has the provider and a Domain Connect link, and no records.
 */
function fakeCloud(start: CloudProjectDomainsOverview) {
  const db = { overview: structuredClone(start), dnsReady: false, dnsSetup: null as Record<string, unknown> | null, projects: [project(start.liveSiteUrl)] };
  const calls: Call[] = [];
  const reply = (status: number, data: unknown) => new Response(status === 204 ? null : JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
  const fail = (status: number, code: string, message: string) => reply(status, { error: { code, message } });
  const base = `/v1/studio/projects/${PID}/domains`;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const path = new URL(url).pathname;
      const method = (init.method ?? "GET").toUpperCase();
      const body = typeof init.body === "string" && init.body ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
      calls.push({ method, path, body });
      const o = db.overview;
      if (path === "/v1/studio/projects" && method === "GET") return reply(200, { projects: db.projects });
      if (path === base && method === "GET") return reply(200, o);
      if (path === base && method === "POST") {
        if (!o.customDomainsAllowed || o.domains.length >= o.maxCustomDomains) return fail(402, "domain_limit_reached", `your Starter plan allows up to ${o.maxCustomDomains} custom domain(s); upgrade to add more`);
        if (o.domains.some((d) => d.hostname === body?.hostname)) return fail(409, "domain_already_registered", "this domain is already attached to a project");
        const d = domain(String(body?.hostname), { target: String(body?.target ?? "auto") });
        o.domains.push(d);
        return reply(201, { domain: d });
      }
      if (path === `${base}/primary` && method === "PATCH") {
        const adminElsewhere = o.domains.some((d) => (d.status === "active" || d.status === "verified") && d.target !== "client");
        if (body?.target === "client" && !adminElsewhere) return fail(400, "validation_error", "at least one verified domain must keep the Admin panel reachable; verify a custom domain serving Admin before setting the primary domain to Client-only");
        o.primaryDomainTarget = String(body?.target);
        o.adminUrl = body?.target === "admin" ? "https://field-notes.overtcms.app" : "https://field-notes.overtcms.app/admin";
        return reply(200, o);
      }
      const m = path.match(new RegExp(`^${base}/([^/]+)(/dns-setup|/verify)?$`));
      const d = m ? o.domains.find((x) => x.id === m[1]) : undefined;
      if (m && !d) return fail(404, "domain_not_found", "custom domain not found");
      if (d && m?.[2] === "/dns-setup") return reply(200, { dnsSetup: db.dnsSetup ?? { domainId: d.id, hostname: d.hostname, apexDomain: "example.com", subhost: "www", provider: "cloudflare", providerLabel: "Cloudflare", nameservers: ["ada.ns.cloudflare.com", "bob.ns.cloudflare.com"], domainConnectSupported: true, domainConnectUrl: "https://dash.cloudflare.com/domainconnect/v2/apply?x=1" } });
      if (d && m?.[2] === "/verify") {
        if (!db.dnsReady) {
          d.status = "pending_verification";
          d.lastError = `DNS ownership verification pending: add TXT ${d.txtRecordName} = ${d.verificationToken}`;
          return fail(400, "validation_error", "DNS TXT verification record not found yet");
        }
        d.status = "active";
        d.lastError = undefined;
        o.liveSiteUrl = `https://${d.hostname}`;
        db.projects = [{ ...db.projects[0]!, liveSiteUrl: o.liveSiteUrl }];
        return reply(200, { domain: d });
      }
      if (d && method === "PATCH") {
        d.target = String(body?.target);
        return reply(200, { domain: d });
      }
      if (d && method === "DELETE") {
        o.domains = o.domains.filter((x) => x.id !== d.id);
        return reply(200, { deleted: true });
      }
      return fail(404, "not_found", `no route ${method} ${path}`);
    }),
  );
  return { db, calls };
}

const noop: DomainsActions = { setPrimaryRoute: () => {}, setDomainRoute: () => {}, toggleDns: () => {}, verify: () => {}, reload: () => {}, askAdd: () => {}, askRemove: () => {} };
const page = (state: DomainsState) => renderToStaticMarkup(createElement(DomainsView, { state, appUrl: APP, orgId: "org_1", actions: noop }));
/** The page's text, without its markup, spaces collapsed. */
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");
/** Waits for the DNS setup a call opened (it loads in the background). */
const dnsLoaded = (c: DomainsController, id: string) => vi.waitFor(() => expect(c.state.dns[id]?.loading).toBe(false));

beforeEach(() => {
  vi.stubGlobal("localStorage", new MemoryStorage());
  vi.stubGlobal("sessionStorage", new MemoryStorage());
  configureCloud(API, APP);
});

afterEach(() => {
  clearCloudRuntime();
  configureApiTransport(null);
  configureCloud("", "https://app.overtcms.com");
  setActiveCloudProject(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Domains: loading the overview", () => {
  it("draws the live site, Admin, Cloud dashboard, the Delivery API and how the address routes", async () => {
    fakeCloud(overview());
    const c = new DomainsController(PID);
    expect(page(c.state)).toContain('role="status"'); // loading
    await c.load();
    const html = page(c.state);
    expect(c.state.overview?.primaryDomain).toBe("field-notes.overtcms.app");
    expect(html).toContain(`href="${APP}/orgs/org_1/projects/${PID}/sites" target="_blank" rel="noopener noreferrer" data-open-cloud="">Open Cloud`);
    expect(html).toContain('href="https://field-notes.overtcms.app" target="_blank"');
    expect(html).toMatch(/<a class="btn btn-outline btn-md" href="https:\/\/field-notes\.overtcms\.app\/admin" target="_blank" rel="noopener noreferrer" data-open-admin="">Open Admin/);
    expect(html).toContain('data-copy="Admin address"');
    expect(html).toContain("https://field-notes.overtcms.app/delivery/v1");
    expect(text(html)).toContain("Site + Admin");
    expect(text(html)).toContain("The site at /, Admin at /admin.");
    expect(html).toContain("data-domain-add");
    expect(html).toContain("data-domains-empty");
    expect(html).toContain('data-domains-count="">0 of 2');
    expect(html).not.toContain("data-domain-plan");
  });

  it("scopes Admin and Delivery API to a secondary site and shows Not deployed yet when undeployed", async () => {
    fakeCloud(
      overview({
        clients: [],
        domains: [],
        liveSiteUrl: "https://journal-field-notes.overtcms.app",
        adminUrl: "https://field-notes.overtcms.app/admin?site=journal",
        deliveryUrl: "https://field-notes.overtcms.app/delivery/v1/sites/journal",
      }),
    );
    const c = new DomainsController(PID, "journal");
    await c.load();
    const html = renderToStaticMarkup(createElement(DomainsView, { state: c.state, appUrl: APP, orgId: "org_1", siteSlug: "journal", actions: noop }));
    expect(text(html)).toContain("Not deployed yet");
    expect(text(html)).toContain("Publishes to journal-field-notes.overtcms.app once deployed");
    expect(html).toContain('href="https://field-notes.overtcms.app/admin?site=journal"');
    expect(text(html)).toContain("opens journal");
    expect(html).toContain("https://field-notes.overtcms.app/delivery/v1/sites/journal");
    expect(html).not.toContain("data-primary-route");
  });

  it("says what went wrong, with Try again, when the overview cannot load", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: { code: "forbidden", message: "you do not have access to this project" } }), { status: 403 })),
    );
    const c = new DomainsController(PID);
    await c.load();
    expect(c.state.error).toBe("Your role in this organization cannot change its domains.");
    expect(page(c.state)).toContain("data-domains-retry");
  });

  it("distinguishes private-preview, not_org_member, and origin 403s from organization role errors", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: { code: "studio_private_preview", message: "OvertCMS Studio is currently in private preview." } }), { status: 403 })),
    );
    const c1 = new DomainsController(PID);
    await c1.load();
    expect(c1.state.error).toBe("OvertCMS Studio is currently in private preview for this account.");
    expect(c1.state.accountMismatch).toBe(false);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: { code: "not_org_member", message: "you do not have access to this project" } }), { status: 403 })),
    );
    const c2 = new DomainsController(PID);
    await c2.load();
    expect(c2.state.error).toContain("Switch to the account that owns it");
    expect(c2.state.accountMismatch).toBe(true);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: { code: "csrf_origin_mismatch", message: "cross-origin request rejected" } }), { status: 403 })),
    );
    const c3 = new DomainsController(PID);
    await c3.load();
    expect(c3.state.error).toBe("OvertCMS Cloud rejected this request. Update Studio and try again.");
    expect(c3.state.accountMismatch).toBe(false);
  });

  it("outside OvertCMS Cloud, says where the site's address is set instead", () => {
    const html = renderToStaticMarkup(createElement(DomainsLocalNote));
    expect(text(html)).toContain("Domains are managed in OvertCMS Cloud.");
    expect(html).toContain('href="/settings/site"');
  });
});

describe("Domains: adding a domain and its DNS records", () => {
  it("adds what was typed as a hostname, routes it to the site and Admin, and opens its DNS setup", async () => {
    const { calls } = fakeCloud(overview());
    const c = new DomainsController(PID);
    await c.load();
    const d = await c.add("  https://WWW.Example.com/blog  ", "client_with_admin");
    const post = calls.find((x) => x.method === "POST");
    expect(post?.body).toEqual({ hostname: "www.example.com", target: "client_with_admin" });
    expect(c.state.overview?.domains.map((x) => x.hostname)).toEqual(["www.example.com"]);
    expect(c.state.open).toEqual([d.id]);
    await dnsLoaded(c, d.id);
    const html = page(c.state);
    const t = text(html);
    expect(html).toContain('data-domain="www.example.com"');
    expect(t).toContain("Pending DNS");
    expect(t).toContain("DNS managed by Cloudflare");
    expect(html).toMatch(/href="https:\/\/dash\.cloudflare\.com\/domainconnect\/v2\/apply\?x=1" target="_blank" rel="noopener noreferrer" data-dns-autoconfig="">Set up in Cloudflare/);
    expect(html).toContain('href="https://dash.cloudflare.com/domainconnect/v2/apply?x=1"');
    // The backend gives no records: they come from the domain itself, each copyable.
    expect(html).toContain('data-dns-records="2"');
    expect(html).toContain('data-copy="CNAME record name"');
    expect(html).toContain("edge.overtcms.app");
    expect(html).toContain("_overtcms-verify.www.example.com");
    expect(html).toContain('data-copy="TXT record value"');
    expect(html).toContain("overtcms-verify=0123abcd");
    expect(t).toContain("keep the CNAME as DNS only");
    expect(t).toContain("ada.ns.cloudflare.com");
    expect(html).toContain('data-dns-setup="www.example.com"');
  });

  it("uses Cloud's own records, steps and setup link when it gives them", () => {
    const d = domain("example.com");
    const setup = { hostname: "example.com", providerLabel: "Porkbun", autoConfigUrl: "https://porkbun.example/apply", records: [{ type: "ALIAS", name: "@", value: "edge.overtcms.app" }], instructions: ["Add the ALIAS record."] };
    expect(dnsRecordsOf(d, setup)).toEqual([{ type: "ALIAS", name: "@", value: "edge.overtcms.app" }]);
    expect(dnsSteps(d, setup)).toEqual(["Add the ALIAS record."]);
    expect(oneClickUrl(setup)).toBe("https://porkbun.example/apply");
    expect(oneClickUrl({ hostname: "x", domainConnectUrl: "http://insecure.example" })).toBeNull();
    // Without Cloud's steps, a root domain hears about ALIAS records.
    expect(dnsSteps(d, null).join(" ")).toContain("ALIAS, ANAME or flattened CNAME");
  });

  it("refuses what is not a domain before asking Cloud, and words Cloud's refusals", async () => {
    const { calls } = fakeCloud(overview({ domains: [domain("www.example.com")] }));
    const c = new DomainsController(PID);
    await c.load();
    await expect(c.add("not a domain", "client")).rejects.toThrow("That is not a domain name.");
    await expect(c.add("blog.overtcms.app", "client")).rejects.toThrow("already OvertCMS Cloud's");
    expect(calls.filter((x) => x.method === "POST")).toHaveLength(0);
    await expect(c.add("www.example.com", "client")).rejects.toThrow("That domain is already attached to a site.");
  });
});

describe("Domains: verifying DNS", () => {
  it("says the TXT record is not there yet, then goes live, and the Canvas and All sites follow", async () => {
    const { db } = fakeCloud(overview({ domains: [domain("www.example.com")] }));
    const live = "https://field-notes.overtcms.app";
    setActiveCloudProject(null);
    cloudState().projects.splice(0, cloudState().projects.length);
    // Studio bound to the project, as on sign-in: the canvas falls back to its live address.
    await import("../src/lib/cloud").then((m) => m.loadCloudProjects());
    bindCloudProjectTransport(cloudState().projects[0]!);
    expect(store.config.previewUrl).toBe(live);
    expect(workspacePreviewState().previewUrl).toBe(live);
    const drawn = vi.fn();
    const unsubscribe = store.subscribe(drawn);

    const c = new DomainsController(PID);
    await c.load();
    const id = c.state.overview!.domains[0]!.id;

    expect(await c.verify(id)).toBe(false);
    expect(c.state.rows[id]?.error).toBe("The TXT record is not there yet. DNS can take a few minutes to an hour; try again shortly.");
    expect(c.state.open).toContain(id);
    await dnsLoaded(c, id);
    expect(text(page(c.state))).toContain("The TXT record is not there yet.");
    expect(store.config.previewUrl).toBe(live);

    db.dnsReady = true;
    expect(await c.verify(id)).toBe(true);
    expect(c.state.overview!.domains[0]!.status).toBe("active");
    expect(domainStatus(c.state.overview!.domains[0]!)).toEqual({ label: "Active", tone: "live" });
    expect(c.state.rows[id]?.ok).toBe("DNS verified. The domain is live.");
    expect(c.state.open).not.toContain(id);
    expect(c.state.overview!.liveSiteUrl).toBe("https://www.example.com");
    const html = page(c.state);
    expect(html).toContain('data-domain-pill="Active"');
    expect(html).toContain('href="https://www.example.com" target="_blank"');

    // lib/cloud.ts reloads the projects: All sites (useCloud) and the canvas move to the new address.
    await vi.waitFor(() => expect(cloudState().projects[0]?.liveSiteUrl).toBe("https://www.example.com"));
    expect(store.config.previewUrl).toBe("https://www.example.com");
    expect(workspacePreviewState().previewUrl).toBe("https://www.example.com");
    expect(drawn).toHaveBeenCalled();
    unsubscribe();
  });
});

describe("Domains: what a new domain serves, by role", () => {
  /** Cloud's rule: only owners and admins choose where Admin is served. */
  const asRole = async (role: string | null, orgId: string | undefined = "org_1") => {
    const cloud = fakeCloud(overview({ clients: [] }));
    const answer = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      const path = new URL(url).pathname;
      const refuse = (code: string) => new Response(JSON.stringify({ error: { code, message: "only an organization owner or admin can change where the CMS Admin is served" } }), { status: 403 });
      if (path === "/v1/orgs/org_1") return role ? new Response(JSON.stringify({ organization: {}, role })) : refuse("forbidden");
      if (init.method === "POST" && role === "member" && (JSON.parse(String(init.body)) as { target: string }).target !== "client") return refuse("admin_origin_shared");
      return answer(url, init);
    });
    const c = new DomainsController(PID, undefined, undefined, orgId);
    await Promise.all([c.load(), c.loadRole()]);
    return { c, ...cloud };
  };
  const dialog = (role: string | undefined) => text(renderToStaticMarkup(createElement(AddDomainDialog, { clients: [], hasPublishedSite: true, role, onAdd: async () => {}, onClose: () => {} })));

  it("a member starts on Site only, which Cloud takes", async () => {
    const { c, calls } = await asRole("member");
    expect(c.state.role).toBe("member");
    expect(dialog(c.state.role)).toContain("Site only");
    expect(dialog(c.state.role)).not.toContain("Site + Admin");
    expect((await c.add("www.example.com", defaultRoute(c.state.role))).target).toBe("client");
    expect(calls.find((x) => x.method === "POST")?.body).toEqual({ hostname: "www.example.com", target: "client" });
  });

  it("owners and admins start on Site + Admin, while an unknown role fails closed to Site only", async () => {
    for (const role of ["owner", "admin"]) expect(defaultRoute((await asRole(role)).c.state.role), role).toBe("client_with_admin");
    expect(canRouteAdmin(undefined)).toBe(false);
    const { c } = await asRole(null);
    expect([c.state.role, c.state.error]).toEqual([undefined, null]);
    expect(defaultRoute(undefined)).toBe("client");
    expect(dialog(undefined)).toContain("Site only");
    expect(dialog(undefined)).not.toContain("Site + Admin");
  });

  it("unknown role locks existing routing controls in DomainsView and DemoProjectDomains starts as owner", async () => {
    const { c } = await asRole(null);
    c.state = { ...c.state, overview: { ...c.state.overview!, domains: [domain("shop.example.com", { target: "client" }), domain("www.example.com")] } };
    const html = page(c.state);
    const off = (mark: string) => / disabled=""/.test(new RegExp(`<button[^>]*${mark}[^>]*>`).exec(html)![0]);
    expect(["data-primary-route", 'data-domain-route="shop.example.com"', 'data-domain-route="www.example.com"', 'data-domain-remove="www.example.com"'].map(off)).toEqual([true, true, true, true]);
    expect(off('data-domain-remove="shop.example.com"')).toBe(false);

    const demoHtml = renderToStaticMarkup(createElement(DemoProjectDomains));
    expect(demoHtml).toContain("Local preview of Cloud Domains");
    expect(/<button[^>]*data-primary-route[^>]*>/.exec(demoHtml)?.[0]).not.toMatch(/ disabled=""/);
  });

  it("a member can choose nothing Cloud would refuse, and is not locked out of Site only before the site is deployed", () => {
    for (const current of ["client", "client_with_admin"] as const) expect(routeOptions([], current, false, "member").filter((o) => !o.disabled).map((o) => o.value), current).toEqual(["client"]);
    expect(routeOptions([], "client_with_admin", false, "owner").filter((o) => !o.disabled).map((o) => o.value)).toEqual(["client_with_admin", "admin"]);
  });

  it("a member sees what existing addresses serve, and can change only what Cloud lets them", async () => {
    const drawn = async (role: string) => {
      const { c } = await asRole(role);
      c.state = { ...c.state, overview: { ...c.state.overview!, domains: [domain("shop.example.com", { target: "client" }), domain("www.example.com")] } };
      return page(c.state);
    };
    const off = (html: string, mark: string) => / disabled=""/.test(new RegExp(`<button[^>]*${mark}[^>]*>`).exec(html)![0]);
    const marks = ["data-primary-route", 'data-domain-route="shop.example.com"', 'data-domain-route="www.example.com"', 'data-domain-remove="shop.example.com"', 'data-domain-remove="www.example.com"'];
    const [member, owner] = [await drawn("member"), await drawn("owner")];
    expect(marks.map((m) => off(member, m))).toEqual([true, true, true, false, true]);
    expect(text(member)).toContain("Only an organization owner or admin can change");
    expect(marks.map((m) => off(owner, m))).toEqual([false, false, false, false, false]);
    expect(text(owner)).not.toContain("Only an organization owner");
  });

  it("says who can route Admin when Cloud refuses it", async () => {
    const { c } = await asRole("member");
    await expect(c.add("www.example.com", "client_with_admin")).rejects.toThrow("Only an organization owner or admin can change where Admin is served. Choose Site only for a new domain.");
  });
});

describe("Domains: routing and removing", () => {
  it("routes the default address, and shows Cloud's refusal to leave Admin unreachable", async () => {
    const { calls } = fakeCloud(overview());
    const c = new DomainsController(PID);
    await c.load();
    expect(await c.setPrimaryRoute("admin")).toBe(true);
    expect(calls.find((x) => x.method === "PATCH")).toMatchObject({ path: `/v1/studio/projects/${PID}/domains/primary`, body: { target: "admin" } });
    // Then the Cloud projects again, so the Canvas, All sites and the account menu follow.
    await vi.waitFor(() => expect(calls.at(-1)).toMatchObject({ method: "GET", path: "/v1/studio/projects" }));
    expect(c.state.overview?.primaryDomainTarget).toBe("admin");
    expect(c.state.overview?.adminUrl).toBe("https://field-notes.overtcms.app");

    expect(await c.setPrimaryRoute("client", "cl_1")).toBe(false);
    expect(c.state.primary.error).toBe("Admin has to stay reachable on at least one verified address. Route another address to Admin first.");
    expect(c.state.overview?.primaryDomainTarget).toBe("admin");
    expect(text(page(c.state))).toContain("Admin has to stay reachable");
  });

  it("routes a custom domain", async () => {
    const { calls } = fakeCloud(overview({ domains: [domain("shop.example.com", { status: "active" })] }));
    const c = new DomainsController(PID);
    await c.load();
    const id = c.state.overview!.domains[0]!.id;
    expect(await c.setDomainRoute(id, "client")).toBe(true);
    expect(calls.find((x) => x.method === "PATCH")?.body).toEqual({ target: "client" });
    expect(c.state.overview!.domains[0]!.target).toBe("client");
  });

  it("removes a domain and closes its DNS setup", async () => {
    const { calls } = fakeCloud(overview({ domains: [domain("www.example.com"), domain("example.com")] }));
    const c = new DomainsController(PID);
    await c.load();
    const [first, second] = c.state.overview!.domains;
    c.openDns(first!.id);
    await dnsLoaded(c, first!.id);
    expect(await c.remove(first!.id)).toBe(true);
    expect(calls.some((x) => x.method === "DELETE" && x.path.endsWith(`/domains/${first!.id}`))).toBe(true);
    expect(c.state.overview!.domains.map((d) => d.id)).toEqual([second!.id]);
    expect(c.state.open).toEqual([]);
    expect(c.state.dns[first!.id]).toBeUndefined();
    expect(await c.remove(second!.id)).toBe(true);
    expect(page(c.state)).toContain("data-domains-empty");
  });
});

describe("Domains: the plan's limit", () => {
  it("shows a note that links to billing instead of an Add button when the plan has no custom domains", async () => {
    fakeCloud(overview({ customDomainsAllowed: false, maxCustomDomains: 0 }));
    const c = new DomainsController(PID);
    await c.load();
    const html = page(c.state);
    expect(html).toContain('data-domain-plan="none"');
    expect(text(html)).toContain("Custom domains come with a paid plan.");
    expect(html).toContain(`href="${APP}/orgs/org_1/billing"`);
    expect(html).not.toContain("data-domain-add=");
    expect(html).not.toContain("data-domains-empty");
  });

  it("says when every domain the plan includes is in use, and Cloud refuses one more", async () => {
    fakeCloud(overview({ maxCustomDomains: 1, domains: [domain("www.example.com", { status: "active" })] }));
    const c = new DomainsController(PID);
    await c.load();
    const html = page(c.state);
    expect(html).toContain('data-domain-plan="full"');
    expect(text(html)).toContain("This plan includes 1 custom domain, all in use.");
    expect(text(html)).toContain("Upgrade");
    expect(html).not.toContain("data-domain-add=");
    expect(html).toContain('data-domains-count="">1 of 1');
    await expect(c.add("shop.example.com", "client_with_admin")).rejects.toThrow("Your Starter plan allows up to 1 custom domain(s); upgrade to add more.");
  });

  it("knows the limit from the overview alone", () => {
    expect(planLimit({ customDomainsAllowed: true, maxCustomDomains: 3, domains: [] })).toBeNull();
    expect(planLimit({ customDomainsAllowed: true, maxCustomDomains: 2, domains: [domain("a.example.com"), domain("b.example.com")] })?.kind).toBe("full");
    expect(planLimit({ customDomainsAllowed: false, maxCustomDomains: 0, domains: [] })?.kind).toBe("none");
  });
});

describe("Domains: words and choices", () => {
  it("names each status as a pill", () => {
    expect(domainStatus({ status: "active" }).label).toBe("Active");
    expect(domainStatus({ status: "verified" })).toEqual({ label: "Verified", tone: "info" });
    expect(domainStatus({ status: "pending_verification" })).toEqual({ label: "Pending DNS", tone: "draft" });
    expect(domainStatus({ status: "failed" })).toEqual({ label: "Error", tone: "danger" });
  });

  it("offers Automatic only while an address is on it, Site only once a site is deployed, and fails closed without an admin role", () => {
    const site = [{ id: "cl_1", name: "Site", status: "running" }];
    expect(routeOptions(site, "client_with_admin", false, "owner").map((o) => o.value)).toEqual(["client_with_admin", "client", "admin"]);
    expect(routeOptions(site, "auto", false, "owner").map((o) => o.value)).toEqual(["auto", "client_with_admin", "client", "admin"]);
    expect(routeOptions([], "admin", false, "owner").find((o) => o.value === "client")?.disabled).toBe(true);
    expect(routeOptions(site, "admin", false, "owner").find((o) => o.value === "client")?.disabled).toBe(false);
    expect(routeOptions(site, "client_with_admin").filter((o) => o.disabled).map((o) => o.value)).toEqual(["client_with_admin", "admin"]);
    expect(routeOptions([], "client_with_admin").find((o) => o.value === "client")?.disabled).toBe(false);
  });

  it("reads a hostname out of what was typed", () => {
    expect(normalizeHostname(" HTTPS://www.Example.com:443/path?q=1 ")).toBe("www.example.com");
    expect(normalizeHostname("example.com.")).toBe("example.com");
    expect(hostnameProblem("")).toContain("Enter a domain");
    expect(hostnameProblem("192.168.1.1")).toBe("Enter a domain name, not an IP address.");
    expect(hostnameProblem("-bad-.com")).toContain("not a domain name");
    expect(hostnameProblem("www.example.co.uk")).toBeNull();
    expect(hostnameProblem("example.overtcms.app", "site.overtcms.app")).toContain("already OvertCMS Cloud's");
  });

  it("turns Cloud's errors into sentences", () => {
    expect(domainError(new Error("something odd"))).toBe("Something odd.");
    expect(domainError(new Error("Done already."))).toBe("Done already.");
  });
});
