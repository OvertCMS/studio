/**
 * Site settings → Domains, without React: the words for a routing target and a domain's status,
 * the DNS records to add, the plan's limit, and a controller that loads a Cloud project's domains
 * and changes them (lib/cloud.ts's helpers), keeping each row's own progress and errors. The page
 * (pages/settings/Domains.tsx) only draws this state; the tests drive the controller against a stubbed fetch.
 */
import {
  CloudApiError,
  addProjectDomain,
  deleteProjectDomain,
  getProjectDomainDNSSetup,
  loadOrgRole,
  loadProjectDomains,
  updateCustomDomainRouting,
  updatePrimaryDomainRouting,
  verifyProjectDomain,
  type CloudCustomDomain,
  type CloudDomainDNSRecord,
  type CloudDomainDNSSetup,
  type CloudProjectClientSummary,
  type CloudProjectDomainsOverview,
} from "./cloud";
import type { SelectOption } from "../ui/Select";

/** What an address serves: the site and Admin at /admin, the site alone, Admin alone, or Cloud's choice. */
export type RouteTarget = "client_with_admin" | "client" | "admin" | "auto";

export const ROUTE_LABEL: Record<RouteTarget, string> = {
  client_with_admin: "Site + Admin",
  client: "Site only",
  admin: "Admin only",
  auto: "Automatic",
};

export const routeOf = (target: string | undefined): RouteTarget => (target === "client_with_admin" || target === "client" || target === "admin" ? target : "auto");

export const runningSite = (clients: readonly CloudProjectClientSummary[]) => clients.some((c) => c.status === "running");

/**
 * Whether someone may choose where Admin is served: Cloud lets the organization's owners and admins,
 * and other members only add addresses for the site alone. Fails closed while the role is unknown.
 */
export const canRouteAdmin = (role: string | undefined) => role === "owner" || role === "admin";

/** Whether someone may change or remove an address that serves this: whoever may not route Admin has the ones for the site alone. */
export const canChangeAddress = (role: string | undefined, target: string | undefined) => canRouteAdmin(role) || routeOf(target) === "client";

/** What a new domain serves unless changed. */
export const defaultRoute = (role: string | undefined): RouteTarget => (canRouteAdmin(role) ? "client_with_admin" : "client");

/**
 * The choices for an address. "Automatic" is offered only while the address is on it (Cloud's
 * default), so the list says what is true without inviting it. With no site deployed yet, "Site
 * only" would answer nothing, so it waits; "Site + Admin" serves Admin at / until the site runs.
 * Who may not route Admin (`role`) has "Site only" alone.
 */
export function routeOptions(clients: readonly CloudProjectClientSummary[], current: RouteTarget, hasPublishedSite = false, role?: string): SelectOption<RouteTarget>[] {
  const mayAdmin = canRouteAdmin(role);
  const hasSite = hasPublishedSite || clients.length > 0;
  const out: SelectOption<RouteTarget>[] = [];
  if (current === "auto") out.push({ value: "auto", label: ROUTE_LABEL.auto, meta: "Cloud decides" });
  out.push(
    { value: "client_with_admin", label: ROUTE_LABEL.client_with_admin, meta: mayAdmin ? "Admin at /admin" : "Owners and admins only", disabled: !mayAdmin },
    { value: "client", label: ROUTE_LABEL.client, meta: hasSite ? "No Admin" : "Deploy the site first", disabled: mayAdmin && !hasSite && current !== "client" },
    { value: "admin", label: ROUTE_LABEL.admin, meta: mayAdmin ? "Admin at /" : "Owners and admins only", disabled: !mayAdmin },
  );
  return out;
}

/** What an address does with a target, in a line. */
export function routeSummary(target: RouteTarget, clients: readonly CloudProjectClientSummary[], hasPublishedSite = false): string {
  const live = hasPublishedSite || runningSite(clients);
  switch (target) {
    case "client_with_admin":
      return live ? "The site at /, Admin at /admin." : "Admin at / until the site is deployed, then the site at / and Admin at /admin.";
    case "client":
      return live ? "The site only. Admin stays on another address." : "The site only, once it is deployed. Nothing answers here until then.";
    case "admin":
      return "Admin and the content APIs at /. The site needs another address.";
    default:
      return live ? "Automatic: the site at /, Admin at /admin." : "Automatic: Admin at / until the site is deployed.";
  }
}

export interface DomainStatus {
  label: string;
  tone: "live" | "info" | "draft" | "danger" | "neutral";
}

/** A domain's status as a pill: Active, Verified (its certificate on the way), Pending DNS, Error. */
export function domainStatus(d: Pick<CloudCustomDomain, "status">): DomainStatus {
  switch (d.status) {
    case "active":
      return { label: "Active", tone: "live" };
    case "verified":
      return { label: "Verified", tone: "info" };
    case "pending_verification":
    case "pending":
      return { label: "Pending DNS", tone: "draft" };
    case "failed":
      return { label: "Error", tone: "danger" };
    default:
      return { label: d.status ? d.status.charAt(0).toUpperCase() + d.status.slice(1).replace(/_/g, " ") : "Unknown", tone: "neutral" };
  }
}

/** Is the domain's DNS still to be done (or done wrong)? */
export const needsDns = (d: Pick<CloudCustomDomain, "status">) => d.status !== "active" && d.status !== "verified";

/**
 * The records to add at the DNS provider: Cloud's own list when it gives one, else the two every
 * custom domain needs, from the domain itself: the CNAME that routes it, the TXT that proves it.
 */
export function dnsRecordsOf(d: CloudCustomDomain, setup: CloudDomainDNSSetup | null | undefined): CloudDomainDNSRecord[] {
  if (setup?.records?.length) return setup.records;
  const out: CloudDomainDNSRecord[] = [];
  if (d.cnameTarget) out.push({ type: "CNAME", name: d.hostname, value: d.cnameTarget, note: "Points the address at the site." });
  if (d.txtRecordName && d.verificationToken) out.push({ type: "TXT", name: d.txtRecordName, value: d.verificationToken, note: "Proves the domain is yours." });
  return out;
}

/** Is `hostname` the root of its domain (example.com, not www.example.com)? */
export function isApex(hostname: string, setup?: CloudDomainDNSSetup | null): boolean {
  if (setup?.apexDomain) return setup.apexDomain.toLowerCase() === hostname.toLowerCase();
  if (setup && typeof setup.subhost === "string") return setup.subhost === "" || setup.subhost === "@";
  return hostname.split(".").length === 2;
}

/** The steps beside the records: Cloud's, else Studio's own. */
export function dnsSteps(d: CloudCustomDomain, setup: CloudDomainDNSSetup | null | undefined): string[] {
  if (setup?.instructions?.length) return setup.instructions;
  const steps = ["Add these records where the domain's DNS is managed."];
  if (isApex(d.hostname, setup)) steps.push("At the root of a domain, use the provider's ALIAS, ANAME or flattened CNAME record if a plain CNAME is refused.");
  if ((setup?.provider ?? "").toLowerCase().includes("cloudflare") || (setup?.providerLabel ?? "").toLowerCase().includes("cloudflare")) steps.push("On Cloudflare, keep the CNAME as DNS only (the grey cloud).");
  steps.push("DNS can take a few minutes to an hour to spread. Then Verify DNS.");
  return steps;
}

/** The provider by name, when Cloud recognised it. */
export function providerName(setup: CloudDomainDNSSetup | null | undefined): string | null {
  const label = setup?.providerLabel?.trim();
  if (label) return label;
  const id = setup?.provider?.trim();
  return id && id !== "unknown" && id !== "other" ? id : null;
}

/** The one-click setup link at the provider, when there is one (https only). */
export function oneClickUrl(setup: CloudDomainDNSSetup | null | undefined): string | null {
  const url = setup?.autoConfigUrl || (setup?.domainConnectSupported !== false ? setup?.domainConnectUrl : undefined);
  return url && /^https:\/\//i.test(url) ? url : null;
}

/** Why no domain can be added now (and what to say instead of a button), or null. */
export function planLimit(o: Pick<CloudProjectDomainsOverview, "customDomainsAllowed" | "maxCustomDomains" | "domains">): { kind: "none" | "full"; text: string; action: string } | null {
  if (!o.customDomainsAllowed || o.maxCustomDomains <= 0) return { kind: "none", text: "Custom domains come with a paid plan.", action: "See plans" };
  if (o.domains.length >= o.maxCustomDomains) {
    const n = o.maxCustomDomains;
    return { kind: "full", text: `This plan includes ${n} custom domain${n === 1 ? "" : "s"}, all in use.`, action: "Upgrade" };
  }
  return null;
}

/** Billing in OvertCMS Cloud for the site's organization. */
export const billingUrl = (appUrl: string, orgId: string | undefined) => (orgId ? `${appUrl}/orgs/${encodeURIComponent(orgId)}/billing` : appUrl);

/** The project's Sites page in OvertCMS Cloud dashboard. */
export function cloudDashboardUrl(appUrl: string, orgId?: string, projectId?: string): string {
  const base = appUrl.replace(/\/+$/, "");
  if (orgId && projectId) return `${base}/orgs/${encodeURIComponent(orgId)}/projects/${encodeURIComponent(projectId)}/sites`;
  if (orgId) return `${base}/orgs/${encodeURIComponent(orgId)}`;
  return base;
}

/** Whether a live site is actually reachable at `liveSiteUrl` (rather than an undeployed default address). */
export function hasLiveSiteDeployment(
  o: Pick<CloudProjectDomainsOverview, "clients" | "domains" | "liveSiteUrl" | "liveSitePublished" | "primaryDomain">,
  configuredSiteBaseUrl?: string,
): boolean {
  if (o.liveSitePublished) return true;
  if (runningSite(o.clients ?? [])) return true;
  if ((o.domains ?? []).some((d) => (d.status === "active" || d.status === "verified") && routeOf(d.target) !== "admin")) return true;
  const customBase = configuredSiteBaseUrl?.trim().replace(/\/+$/, "");
  const primary = o.primaryDomain?.trim().toLowerCase();
  if (customBase && /^https?:\/\//i.test(customBase)) {
    try {
      const host = new URL(customBase).hostname.toLowerCase();
      if (host && host !== primary && !host.endsWith(".overtcms.app")) return true;
    } catch {
      return false;
    }
  }
  return false;
}

/** What was typed, as a hostname: no scheme, path, port or trailing dot, in lower case. */
export function normalizeHostname(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, "")
    .replace(/[/?#].*$/, "")
    .replace(/:\d+$/, "")
    .replace(/\.$/, "");
}

const HOSTNAME = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

/** Why `hostname` cannot be a custom domain, or null when it can be tried. */
export function hostnameProblem(hostname: string, primaryDomain?: string): string | null {
  if (!hostname) return "Enter a domain, such as example.com or www.example.com.";
  if (/^\d+(\.\d+){3}$/.test(hostname)) return "Enter a domain name, not an IP address.";
  if (!HOSTNAME.test(hostname)) return "That is not a domain name. Try example.com or www.example.com.";
  const platform = primaryDomain?.split(".").slice(1).join(".");
  if (platform && (hostname === platform || hostname.endsWith(`.${platform}`))) return "That address is already OvertCMS Cloud's. Enter a domain you own.";
  return null;
}

/** Cloud's error, as a sentence for the page. */
export function domainError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? "");
  const code = err instanceof CloudApiError ? err.code : undefined;
  if (/admin panel reachable|admin_lockout/i.test(raw)) return "Admin has to stay reachable on at least one verified address. Route another address to Admin first.";
  if (code === "domain_already_registered" || /already attached/i.test(raw)) return "That domain is already attached to a site.";
  if (/TXT verification record not found|verification pending/i.test(raw)) return "The TXT record is not there yet. DNS can take a few minutes to an hour; try again shortly.";
  if (code === "admin_origin_shared") return "Only an organization owner or admin can change where Admin is served. Choose Site only for a new domain.";
  if (code === "not_org_member") return "This account does not have access to this site's domains. Switch to the account that owns it.";
  if (code === "studio_private_preview") return "OvertCMS Studio is currently in private preview for this account.";
  if (code === "csrf_origin_mismatch" || code === "origin_not_allowed") return "OvertCMS Cloud rejected this request. Update Studio and try again.";
  if (err instanceof CloudApiError && err.status === 403) return "Your role in this organization cannot change its domains.";
  const text = raw.trim() || "Something went wrong.";
  const sentence = text.charAt(0).toUpperCase() + text.slice(1);
  return /[.!?]$/.test(sentence) ? sentence : `${sentence}.`;
}

export interface DnsState {
  setup: CloudDomainDNSSetup | null;
  loading: boolean;
  error: string | null;
}

export interface RowState {
  busy?: "verify" | "route" | "remove" | null;
  error?: string | null;
  /** A short good outcome ("Verified"), cleared by the next action. */
  ok?: string | null;
}

export interface DomainsState {
  overview: CloudProjectDomainsOverview | null;
  error: string | null;
  /** True when the signed-in Cloud account does not belong to the linked project's organization. */
  accountMismatch?: boolean;
  primary: { busy: boolean; error: string | null };
  rows: Record<string, RowState>;
  /** Domains whose DNS setup is open, in the order they were opened. */
  open: string[];
  dns: Record<string, DnsState>;
  /** The person's role in the site's organization, once known. */
  role?: string;
}

export const EMPTY_DOMAINS: DomainsState = { overview: null, error: null, primary: { busy: false, error: null }, rows: {}, open: [], dns: {} };

export interface DomainsApi {
  loadOrgRole: (orgId: string) => Promise<string | undefined>;
  loadProjectDomains: (projectId: string, siteSlug?: string) => Promise<CloudProjectDomainsOverview>;
  updatePrimaryDomainRouting: (projectId: string, input: { target: string; targetClientId?: string }) => Promise<CloudProjectDomainsOverview>;
  updateCustomDomainRouting: (projectId: string, domainId: string, input: { target: string; targetClientId?: string }) => Promise<CloudCustomDomain>;
  addProjectDomain: (projectId: string, input: { hostname: string; target?: string; targetClientId?: string }) => Promise<CloudCustomDomain>;
  getProjectDomainDNSSetup: (projectId: string, domainId: string) => Promise<CloudDomainDNSSetup>;
  verifyProjectDomain: (projectId: string, domainId: string) => Promise<CloudCustomDomain>;
  deleteProjectDomain: (projectId: string, domainId: string) => Promise<void>;
}

const DEFAULT_DOMAINS_API: DomainsApi = {
  loadOrgRole,
  loadProjectDomains,
  updatePrimaryDomainRouting,
  updateCustomDomainRouting,
  addProjectDomain,
  getProjectDomainDNSSetup,
  verifyProjectDomain,
  deleteProjectDomain,
};

/** A Cloud project's domains, loaded and changed; `subscribe` and `state` suit useSyncExternalStore. */
export class DomainsController {
  state: DomainsState = EMPTY_DOMAINS;
  private listeners = new Set<() => void>();
  private api: DomainsApi;

  constructor(
    readonly projectId: string,
    readonly siteSlug?: string,
    api?: DomainsApi,
    readonly orgId?: string,
  ) {
    this.api = api ?? DEFAULT_DOMAINS_API;
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  private set(patch: Partial<DomainsState>) {
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) fn();
  }

  private row(id: string, patch: RowState) {
    this.set({ rows: { ...this.state.rows, [id]: { ...this.state.rows[id], ...patch } } });
  }

  private domain(id: string) {
    return this.state.overview?.domains.find((d) => d.id === id);
  }

  private replaceDomain(next: CloudCustomDomain) {
    const o = this.state.overview;
    if (!o) return;
    this.set({ overview: { ...o, domains: o.domains.map((d) => (d.id === next.id ? { ...d, ...next } : d)) } });
  }

  /** Loads the overview; a failure shows in place of the page only when nothing has loaded yet. */
  async load(): Promise<void> {
    try {
      const overview = await this.api.loadProjectDomains(this.projectId, this.siteSlug);
      this.set({ overview: { ...overview, clients: overview.clients ?? [], domains: overview.domains ?? [] }, error: null, accountMismatch: false });
    } catch (err) {
      const accountMismatch = err instanceof CloudApiError && err.status === 403 && err.code === "not_org_member";
      if (!this.state.overview) this.set({ error: domainError(err), accountMismatch });
    }
  }

  /** Learns the person's role. While unknown, Admin routing stays locked until confirmed. */
  async loadRole(): Promise<void> {
    const role = this.orgId ? await this.api.loadOrgRole(this.orgId).catch(() => undefined) : undefined;
    if (role) this.set({ role });
  }

  /** Routes the default *.overtcms.app address. Cloud refuses a change that would leave Admin unreachable. */
  async setPrimaryRoute(target: RouteTarget, targetClientId?: string): Promise<boolean> {
    const o = this.state.overview;
    if (!o || this.state.primary.busy) return false;
    this.set({ primary: { busy: true, error: null } });
    try {
      const next = await this.api.updatePrimaryDomainRouting(this.projectId, { target, ...(target !== "admin" && targetClientId ? { targetClientId } : {}) });
      this.set({ overview: { ...o, ...next, clients: next.clients ?? o.clients, domains: next.domains ?? o.domains }, primary: { busy: false, error: null } });
      return true;
    } catch (err) {
      this.set({ primary: { busy: false, error: domainError(err) } });
      return false;
    }
  }

  /** Routes a custom domain, then reloads the overview (its Admin and live addresses may move). */
  async setDomainRoute(id: string, target: RouteTarget, targetClientId?: string): Promise<boolean> {
    if (!this.domain(id)) return false;
    this.row(id, { busy: "route", error: null, ok: null });
    try {
      const d = await this.api.updateCustomDomainRouting(this.projectId, id, { target, ...(target !== "admin" && targetClientId ? { targetClientId } : {}) });
      this.replaceDomain(d);
      this.row(id, { busy: null });
      await this.load();
      return true;
    } catch (err) {
      this.row(id, { busy: null, error: domainError(err) });
      return false;
    }
  }

  /** Adds a domain and opens its DNS setup at once. Throws Cloud's error, as a sentence, for the dialog. */
  async add(hostnameInput: string, target: RouteTarget, targetClientId?: string): Promise<CloudCustomDomain> {
    const o = this.state.overview;
    const hostname = normalizeHostname(hostnameInput);
    const problem = hostnameProblem(hostname, o?.primaryDomain);
    if (problem) throw new Error(problem);
    let d: CloudCustomDomain;
    try {
      d = await this.api.addProjectDomain(this.projectId, { hostname, target, ...(target !== "admin" && targetClientId ? { targetClientId } : {}) });
    } catch (err) {
      throw new Error(domainError(err));
    }
    const cur = this.state.overview;
    if (cur) this.set({ overview: { ...cur, domains: [...cur.domains.filter((x) => x.id !== d.id), d] } });
    this.openDns(d.id);
    return d;
  }

  /** Opens or closes a domain's DNS setup; opening fetches it the first time. */
  toggleDns(id: string) {
    if (this.state.open.includes(id)) this.set({ open: this.state.open.filter((x) => x !== id) });
    else this.openDns(id);
  }

  openDns(id: string) {
    if (!this.state.open.includes(id)) this.set({ open: [...this.state.open, id] });
    const cur = this.state.dns[id];
    if (!cur || (!cur.setup && !cur.loading)) void this.loadDns(id);
  }

  async loadDns(id: string): Promise<void> {
    this.set({ dns: { ...this.state.dns, [id]: { setup: this.state.dns[id]?.setup ?? null, loading: true, error: null } } });
    try {
      const setup = await this.api.getProjectDomainDNSSetup(this.projectId, id);
      this.set({ dns: { ...this.state.dns, [id]: { setup: setup ?? null, loading: false, error: null } } });
    } catch (err) {
      // The records still show (from the domain itself); only the provider is unknown.
      this.set({ dns: { ...this.state.dns, [id]: { setup: null, loading: false, error: domainError(err) } } });
    }
  }

  /** Asks Cloud to check the domain's DNS now. Not found yet: the DNS setup opens, with Cloud's latest note. */
  async verify(id: string): Promise<boolean> {
    if (!this.domain(id)) return false;
    this.row(id, { busy: "verify", error: null, ok: null });
    try {
      const d = await this.api.verifyProjectDomain(this.projectId, id);
      this.replaceDomain(d);
      this.row(id, { busy: null, ok: d.status === "active" ? "DNS verified. The domain is live." : d.status === "verified" ? "DNS verified. Its certificate is on the way." : null });
      if (!needsDns(d)) this.set({ open: this.state.open.filter((x) => x !== id) });
      await this.load();
      return true;
    } catch (err) {
      this.row(id, { busy: null, error: domainError(err) });
      this.openDns(id);
      await this.load();
      return false;
    }
  }

  /** Removes a domain from the site. */
  async remove(id: string): Promise<boolean> {
    if (!this.domain(id)) return false;
    this.row(id, { busy: "remove", error: null, ok: null });
    try {
      await this.api.deleteProjectDomain(this.projectId, id);
      const o = this.state.overview;
      const rows = { ...this.state.rows };
      delete rows[id];
      const dns = { ...this.state.dns };
      delete dns[id];
      this.set({ overview: o ? { ...o, domains: o.domains.filter((d) => d.id !== id) } : o, rows, dns, open: this.state.open.filter((x) => x !== id) });
      await this.load();
      return true;
    } catch (err) {
      this.row(id, { busy: null, error: domainError(err) });
      return false;
    }
  }
}
