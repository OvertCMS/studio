/**
 * Site settings → Domains (OvertCMS Cloud): the addresses the site answers at. First the default
 * *.overtcms.app address, with the live site, Admin and the Delivery API beside it (each copyable)
 * and what that address serves: the site with Admin at /admin, the site alone, or Admin alone.
 * Then the custom domains: each with its status, what it serves, Verify DNS and Remove, and a DNS
 * setup in its own dialog (the provider Cloud detected, a one-click setup link when the provider
 * offers one, the records to copy). Adding one opens its DNS setup at once. When the plan has no
 * room for another, a quiet note links to billing in OvertCMS Cloud instead of a button. Outside
 * Cloud (a local Core) the tab says where the site's address is set instead.
 *
 * The logic lives in lib/domains.ts; this file only draws it. After a change that moves the live
 * address, lib/cloud.ts reloads the Cloud projects, so the Canvas and All sites follow.
 */
import { useEffect, useMemo, useState, useSyncExternalStore, type FormEvent } from "react";
import { isLocalCore } from "../../desktop/desktop";
import { isCloudMode, useCloud, type CloudCustomDomain, type CloudProjectClientSummary } from "../../lib/cloud";
import { store } from "../../lib/store";
import { cloudLink, cloudLinkAppUrl, cloudLinkAvailable, useCloudLinkUser } from "../../lib/sync/cloudLink";
import { accountMismatchText, isAccountMismatch, switchCloudAccount, unlinkSite, useSyncStatus } from "../../lib/sync/engine";
import { follow } from "../../router";
import { Badge, Button, Empty, ExternalLink, FieldShell, Modal } from "../../ui/controls";
import { Icon } from "../../ui/Icon";
import { Select, type SelectOption } from "../../ui/Select";
import {
  DomainsController,
  billingUrl,
  canChangeAddress,
  canRouteAdmin,
  cloudDashboardUrl,
  defaultRoute,
  dnsRecordsOf,
  dnsSteps,
  domainStatus,
  hasLiveSiteDeployment,
  needsDns,
  oneClickUrl,
  planLimit,
  providerName,
  routeOf,
  routeOptions,
  routeSummary,
  type DnsState,
  type DomainsApi,
  type DomainsState,
  type RouteTarget,
  type RowState,
} from "../../lib/domains";
import { Confirm, CopyButton, CopyValue, Loading, Row, Section } from "./kit";

export interface DomainsActions {
  setPrimaryRoute: (target: RouteTarget, clientId?: string) => void;
  setDomainRoute: (id: string, target: RouteTarget, clientId?: string) => void;
  toggleDns: (id: string) => void;
  verify: (id: string) => void;
  reload: () => void;
  askAdd: () => void;
  askRemove: (d: CloudCustomDomain) => void;
}

/** An address without its scheme, query string or trailing slash, as people read it. */
export const displayUrl = (url: string) => url.replace(/^https?:\/\//i, "").replace(/[?#].*$/, "").replace(/\/+$/, "");

function withSiteParam(rawUrl: string, siteSlug: string | undefined): string {
  const clean = siteSlug?.trim();
  if (!clean) return rawUrl;
  try {
    const u = new URL(rawUrl);
    if (!u.searchParams.has("site")) u.searchParams.set("site", clean);
    return u.toString();
  } catch {
    return rawUrl;
  }
}

const isHttp = (url: string | undefined): url is string => Boolean(url && /^https?:\/\//i.test(url));

/** A link to an address, and Copy beside it. */
function AddressLink({ href, label }: { href: string; label: string }) {
  return (
    <span className="copy-value">
      <ExternalLink href={href} data-address={label}>
        {displayUrl(href)}
      </ExternalLink>
      <CopyButton value={href} label={label} />
    </span>
  );
}

const clientOptions = (clients: readonly CloudProjectClientSummary[]): SelectOption<string>[] =>
  clients.map((c) => ({ value: c.id, label: c.name || c.id, meta: c.status === "running" ? undefined : c.status.replace(/_/g, " ") }));

/** The deployed site an address serves when it names none: Cloud's choice, a running one. */
const defaultClientId = (clients: readonly CloudProjectClientSummary[]) => (clients.find((c) => c.status === "running") ?? clients[0])?.id ?? "";

/** Outside OvertCMS Cloud: where the site's address is set instead. */
export function DomainsLocalNote() {
  return (
    <section className="set-section" data-set-section="domains-local">
      <p className="notice" data-domains-local="">
        <Icon name="link" size={14} />
        <span>Domains are managed in OvertCMS Cloud. Set this site's address in General.</span>
        <a className="btn btn-outline btn-md" href="/settings/site" onClick={follow} data-domains-general="">
          Open General
        </a>
      </p>
    </section>
  );
}

function DnsSetup({ d, dns, row }: { d: CloudCustomDomain; dns: DnsState | undefined; row: RowState | undefined }) {
  const setup = dns?.setup ?? null;
  const provider = providerName(setup);
  const link = oneClickUrl(setup);
  const records = dnsRecordsOf(d, setup);
  const steps = dnsSteps(d, setup);
  const live = !needsDns(d);
  return (
    <div className="dns-setup" data-dns-setup={d.hostname}>
      <div className="dns-head">
        <span>
          {dns?.loading && !setup ? (
            "Looking up the domain's DNS provider…"
          ) : provider ? (
            <>
              DNS managed by <strong data-dns-provider="">{provider}</strong>
            </>
          ) : (
            "Add these records where the domain's DNS is managed."
          )}
        </span>
        {live ? (
          <ExternalLink kind="outline" href={`https://${d.hostname}`} data-domain-visit="">
            Visit
          </ExternalLink>
        ) : (
          link && (
            <ExternalLink kind="primary" href={link} data-dns-autoconfig="">
              {provider ? `Set up in ${provider}` : "Set up in one click"}
            </ExternalLink>
          )
        )}
      </div>
      <DomainMessage row={row} />
      {d.status === "failed" && d.lastError && (
        <p className="check-result bad inline" data-domain-last-error="">
          <Icon name="warning" size={14} />
          {d.lastError}
        </p>
      )}
      {records.length > 0 && (
        <table className="htable dns-records" data-dns-records={records.length}>
          <thead>
            <tr>
              <th scope="col" className="dns-type">
                Type
              </th>
              <th scope="col">Name</th>
              <th scope="col">Value</th>
            </tr>
          </thead>
          <tbody>
            {records.map((r, i) => (
              <tr key={`${r.type}-${r.name}-${i}`} data-dns-record={r.type}>
                <td className="mono dns-type">{r.type}</td>
                <td>
                  <CopyValue value={r.name} label={`${r.type} record name`} />
                  {r.note && <small className="dns-note">{r.note}</small>}
                </td>
                <td>
                  <CopyValue value={r.value} label={`${r.type} record value`} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {!live && (
        <ol className="dns-steps" data-dns-steps="">
          {steps.map((s, i) => (
            <li key={i}>{s}</li>
          ))}
        </ol>
      )}
      {setup?.nameservers?.length ? (
        <p className="dns-ns">
          Nameservers <span className="mono">{setup.nameservers.join(", ")}</span>
        </p>
      ) : null}
    </div>
  );
}

/** What the last check or change of a domain came to. */
function DomainMessage({ row }: { row: RowState | undefined }) {
  return (
    <div className="domain-msg" role="status" aria-live="polite">
      {row?.error ? (
        <p className="check-result bad inline" data-domain-error="">
          <Icon name="warning" size={14} />
          {row.error}
        </p>
      ) : row?.ok ? (
        <p className="check-result ok inline" data-domain-ok="">
          <Icon name="check" size={14} />
          {row.ok}
        </p>
      ) : null}
    </div>
  );
}

function DomainItem({ d, clients, hasPublishedSite, role, row, actions }: { d: CloudCustomDomain; clients: CloudProjectClientSummary[]; hasPublishedSite: boolean; role?: string; row: RowState | undefined; actions: DomainsActions }) {
  const st = domainStatus(d);
  const route = routeOf(d.target);
  const busy = Boolean(row?.busy);
  return (
    <li className="domain" data-domain={d.hostname} data-domain-status={d.status}>
      <div className="domain-row">
        <button type="button" className="domain-main cell-2" aria-haspopup="dialog" onClick={() => actions.toggleDns(d.id)} data-domain-open={d.hostname}>
          <strong className="ellipsis">{d.hostname}</strong>
          <small className="muted">DNS setup</small>
        </button>
        <span data-domain-pill={st.label}>
          <Badge tone={st.tone}>{st.label}</Badge>
        </span>
        <Select<RouteTarget>
          look="inline"
          label={`What ${d.hostname} serves`}
          value={route}
          options={routeOptions(clients, route, hasPublishedSite, role)}
          onChange={(v) => v !== route && actions.setDomainRoute(d.id, v, d.targetClientId)}
          disabled={busy || !canRouteAdmin(role)}
          data-domain-route={d.hostname}
        />
        <Button kind="outline" icon="refresh" disabled={busy} onClick={() => actions.verify(d.id)} data-domain-verify={d.hostname}>
          {row?.busy === "verify" ? "Checking…" : "Verify DNS"}
        </Button>
        <Button size="sm" kind="quiet" icon="trash" title={`Remove ${d.hostname}`} disabled={busy || !canChangeAddress(role, d.target)} onClick={() => actions.askRemove(d)} data-domain-remove={d.hostname} />
      </div>
      <DomainMessage row={row} />
    </li>
  );
}

/** The page, drawn from the controller's state: no fetching here, so it renders anywhere (and in tests). */
export function DomainsView({
  state,
  appUrl,
  orgId,
  siteSlug,
  siteBaseUrl,
  actions,
}: {
  state: DomainsState;
  appUrl: string;
  orgId?: string;
  siteSlug?: string;
  siteBaseUrl?: string;
  actions: DomainsActions;
}) {
  const o = state.overview;
  if (!o)
    return state.error ? (
      <Empty icon="warning" title="Domains could not load" action={<Button kind="outline" icon="refresh" onClick={actions.reload} data-domains-retry="">Try again</Button>}>
        {state.error}
      </Empty>
    ) : (
      <Loading />
    );
  const clients = o.clients ?? [];
  const locked = !canRouteAdmin(state.role);
  const primaryRoute = routeOf(o.primaryDomainTarget);
  const limit = planLimit(o);
  const setup = o.domains.find((d) => d.id === state.open.at(-1));
  const billing = billingUrl(appUrl, orgId);
  const cloudUrl = cloudDashboardUrl(appUrl, orgId, o.projectId);
  const isSecondarySite = Boolean(siteSlug && siteSlug !== "default");
  const adminHref = isHttp(o.adminUrl) ? withSiteParam(o.adminUrl, siteSlug) : "";
  const liveDeployed = hasLiveSiteDeployment(o, siteBaseUrl);
  const liveHref = isHttp(o.liveSiteUrl) ? o.liveSiteUrl : isHttp(siteBaseUrl) ? siteBaseUrl : "";
  const liveDesc = liveDeployed
    ? "Where visitors see this site."
    : liveHref
      ? `Publishes to ${displayUrl(liveHref)} once deployed, or connect a custom domain below.`
      : "Not deployed yet. Publish this site or connect a custom domain below.";
  const adminDesc = adminHref
    ? isSecondarySite
      ? `${displayUrl(adminHref)}, opens ${siteSlug}`
      : displayUrl(adminHref)
    : "Not reachable yet";
  return (
    <>
      <Section title="Site addresses" id="default">
        <div data-domains-default="">
          <Row label="Live site" desc={liveDesc}>
            {liveDeployed && liveHref ? <AddressLink href={liveHref} label="Live site address" /> : <span className="muted">Not deployed yet</span>}
          </Row>
          <Row label="Admin" desc={adminDesc}>
            {adminHref && (
              <>
                <ExternalLink kind="outline" href={adminHref} data-open-admin="">
                  Open Admin
                </ExternalLink>
                <CopyButton value={adminHref} label="Admin address" />
              </>
            )}
          </Row>
          <Row label="Cloud dashboard" desc="Billing, backups and project settings.">
            <ExternalLink kind="outline" href={cloudUrl} data-open-cloud="">
              Open Cloud
            </ExternalLink>
          </Row>
          <Row label="Delivery API" desc="Published content, as this site's code reads it.">
            <CopyValue value={o.deliveryUrl} label="Delivery API address" />
          </Row>
          {!isSecondarySite && (
            <Row label="This address serves" desc={`${routeSummary(primaryRoute, clients, liveDeployed)}${locked && !o.domains.length ? " Only an organization owner or admin can change this." : ""}`} htmlFor="domain-primary-route" error={state.primary.error ?? undefined} id="primary-route">
              <Select<RouteTarget>
                id="domain-primary-route"
                look="inline"
                value={primaryRoute}
                options={routeOptions(clients, primaryRoute, liveDeployed, state.role)}
                onChange={(v) => v !== primaryRoute && actions.setPrimaryRoute(v, o.primaryDomainTargetClientId)}
                disabled={state.primary.busy || locked}
                data-primary-route=""
              />
            </Row>
          )}
          {!isSecondarySite && clients.length > 1 && primaryRoute !== "admin" && (
            <Row label="Which site" desc="The deployed site this address serves." htmlFor="domain-primary-client">
              <Select<string>
                id="domain-primary-client"
                look="inline"
                value={o.primaryDomainTargetClientId || defaultClientId(clients)}
                options={clientOptions(clients)}
                onChange={(id) => id !== o.primaryDomainTargetClientId && actions.setPrimaryRoute(primaryRoute, id)}
                disabled={state.primary.busy || !canChangeAddress(state.role, primaryRoute)}
                data-primary-client=""
              />
            </Row>
          )}
        </div>
      </Section>
      <Section
        title="Custom domains"
        id="custom"
        meta={o.customDomainsAllowed && o.maxCustomDomains > 0 ? <span className="num" data-domains-count="">{`${o.domains.length} of ${o.maxCustomDomains}`}</span> : undefined}
        actions={
          !limit && (
            <Button kind="outline" icon="plus" onClick={actions.askAdd} data-domain-add="">
              Add domain
            </Button>
          )
        }
      >
        {limit && (
          <p className="notice domain-plan" data-domain-plan={limit.kind}>
            <Icon name="lock" size={14} />
            <span>{limit.text}</span>
            <ExternalLink kind="outline" href={billing} data-domain-billing="">
              {limit.action}
            </ExternalLink>
          </p>
        )}
        {locked && o.domains.length > 0 && (
          <p className="muted set-empty" data-domains-locked="">
            Only an organization owner or admin can change what an address serves, or remove one that serves Admin.
          </p>
        )}
        {o.domains.length === 0 ? (
          !limit && (
            <p className="muted set-empty" data-domains-empty="">
              No custom domains yet. Add one you own, such as example.com.
            </p>
          )
        ) : (
          <ul className="domain-list" data-domains={o.domains.length}>
            {o.domains.map((d) => (
              <DomainItem key={d.id} d={d} clients={clients} hasPublishedSite={liveDeployed} role={state.role} row={state.rows[d.id]} actions={actions} />
            ))}
          </ul>
        )}
      </Section>
      {setup && (
        <Modal
          title={`DNS setup for ${setup.hostname}`}
          onClose={() => actions.toggleDns(setup.id)}
          width={640}
          footer={
            <>
              <Button kind="ghost" onClick={() => actions.toggleDns(setup.id)}>
                Close
              </Button>
              {needsDns(setup) && (
                <Button kind="outline" icon="refresh" disabled={Boolean(state.rows[setup.id]?.busy)} onClick={() => actions.verify(setup.id)} data-dns-verify="">
                  {state.rows[setup.id]?.busy === "verify" ? "Checking…" : "Verify DNS"}
                </Button>
              )}
            </>
          }
        >
          <DnsSetup d={setup} dns={state.dns[setup.id]} row={state.rows[setup.id]} />
        </Modal>
      )}
    </>
  );
}

/** Add a custom domain: the hostname and what it serves (the site with Admin at /admin, unless changed; for a member, the site alone). */
export function AddDomainDialog({ clients, hasPublishedSite, role, onAdd, onClose }: { clients: CloudProjectClientSummary[]; hasPublishedSite: boolean; role?: string; onAdd: (hostname: string, route: RouteTarget, clientId?: string) => Promise<void>; onClose: () => void }) {
  const [hostname, setHostname] = useState("");
  // The role may be learned with the dialog open: only what the person chose is kept.
  const [chosen, setRoute] = useState<RouteTarget | null>(null);
  const route = chosen ?? defaultRoute(role);
  const [clientId, setClientId] = useState(defaultClientId(clients));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    if (busy || !hostname.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await onAdd(hostname, route, clients.length > 1 ? clientId : undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };
  return (
    <Modal
      title="Add a custom domain"
      onClose={onClose}
      width={480}
      footer={
        <>
          <Button kind="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button kind="primary" type="submit" form="domain-add-form" disabled={busy || !hostname.trim()} data-domain-add-save="">
            {busy ? "Adding…" : "Add domain"}
          </Button>
        </>
      }
    >
      <form id="domain-add-form" className="set-form" onSubmit={(e) => void submit(e)} data-domain-dialog="">
        <FieldShell label="Domain" htmlFor="domain-host" error={error ?? undefined} help="A domain you own. To use both example.com and www.example.com, add each.">
          <input
            id="domain-host"
            className="input mono"
            value={hostname}
            placeholder="www.example.com"
            autoFocus
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            inputMode="url"
            maxLength={253}
            onChange={(e) => {
              setHostname(e.target.value);
              setError(null);
            }}
            data-domain-host=""
          />
        </FieldShell>
        <FieldShell label="Serves" htmlFor="domain-route">
          <Select<RouteTarget> id="domain-route" value={route} options={routeOptions(clients, route, hasPublishedSite, role)} onChange={setRoute} data-domain-add-route="" />
          <p className="set-hint">{routeSummary(route, clients, hasPublishedSite)}</p>
        </FieldShell>
        {clients.length > 1 && route !== "admin" && (
          <FieldShell label="Site" htmlFor="domain-client">
            <Select<string> id="domain-client" value={clientId} options={clientOptions(clients)} onChange={setClientId} data-domain-add-client="" />
          </FieldShell>
        )}
      </form>
    </Modal>
  );
}

/** One project's domains: the controller, its dialogs, and the view. */
function ProjectDomains({
  projectId,
  orgId,
  appUrl,
  siteSlug,
  siteBaseUrl,
  api,
  onAccountMismatch,
}: {
  projectId: string;
  orgId?: string;
  appUrl: string;
  siteSlug?: string;
  siteBaseUrl?: string;
  api?: DomainsApi;
  onAccountMismatch?: () => void;
}) {
  const c = useMemo(() => new DomainsController(projectId, siteSlug, api, orgId), [projectId, siteSlug, api, orgId]);
  const state = useSyncExternalStore(c.subscribe, () => c.state);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<CloudCustomDomain | null>(null);
  useEffect(() => {
    void c.load();
    void c.loadRole();
  }, [c]);
  useEffect(() => {
    if (state.accountMismatch) onAccountMismatch?.();
  }, [state.accountMismatch, onAccountMismatch]);
  const actions: DomainsActions = {
    setPrimaryRoute: (target, clientId) => {
      void c.setPrimaryRoute(target, clientId).then((ok) => ok && store.toast("Address updated.", "success"));
    },
    setDomainRoute: (id, target, clientId) => {
      void c.setDomainRoute(id, target, clientId).then((ok) => ok && store.toast("Address updated.", "success"));
    },
    toggleDns: (id) => c.toggleDns(id),
    verify: (id) => void c.verify(id),
    reload: () => void c.load(),
    askAdd: () => setAdding(true),
    askRemove: setRemoving,
  };
  return (
    <div className="domains" data-domains-page={projectId}>
      <DomainsView state={state} appUrl={appUrl} orgId={orgId} siteSlug={siteSlug} siteBaseUrl={siteBaseUrl} actions={actions} />
      {adding && (
        <AddDomainDialog
          clients={state.overview?.clients ?? []}
          hasPublishedSite={Boolean(state.overview && hasLiveSiteDeployment(state.overview))}
          role={state.role}
          onClose={() => setAdding(false)}
          onAdd={async (hostname, route, clientId) => {
            const d = await c.add(hostname, route, clientId);
            setAdding(false);
            store.toast(`${d.hostname} added. Add its DNS records next.`, "success");
            requestAnimationFrame(() => document.querySelector(`[data-domain="${CSS.escape(d.hostname)}"]`)?.scrollIntoView({ block: "nearest", behavior: "smooth" }));
          }}
        />
      )}
      {removing && (
        <Confirm
          title={`Remove ${removing.hostname}?`}
          action="Remove domain"
          onClose={() => setRemoving(null)}
          onConfirm={async () => {
            const d = removing;
            const ok = await c.remove(d.id);
            setRemoving(null);
            if (ok) store.toast(`${d.hostname} removed.`, "success");
          }}
        >
          Visitors to this address stop reaching the site. Its DNS records can be deleted afterwards.
        </Confirm>
      )}
    </div>
  );
}

/** Interactive local UI preview of Cloud Domains when running with `STUDIO_DEMO=on`. */
export function DemoProjectDomains() {
  const siteName = store.site?.name || "My Site";
  const slug = (store.site?.slug && store.site.slug !== "default" ? store.site.slug : siteName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")) || "ledger";
  const now = new Date().toISOString();
  const [state, setState] = useState<DomainsState>(() => ({
    role: "owner",
    error: null,
    overview: {
      projectId: "local-preview",
      primaryDomain: `${slug}.overtcms.app`,
      primaryDomainTarget: "client_with_admin",
      primaryDomainTargetClientId: "client-1",
      adminUrl: `https://${slug}.overtcms.app/admin`,
      deliveryUrl: `https://${slug}.overtcms.app/delivery/v1`,
      liveSiteUrl: store.site?.baseUrl || `https://${slug}.overtcms.app`,
      customDomainsAllowed: true,
      maxCustomDomains: 5,
      clients: [{ id: "client-1", name: siteName, status: "running", publicUrl: store.site?.baseUrl || `https://${slug}.overtcms.app` }],
      domains: [
        {
          id: "demo-dom-1",
          projectId: "local-preview",
          orgId: "local-org",
          hostname: `www.${slug}.example`,
          status: "pending_verification",
          target: "client_with_admin",
          targetClientId: "client-1",
          verificationToken: "overtcms-verify-demo9a8b7c",
          txtRecordName: `_overtcms-verify.www.${slug}.example`,
          cnameTarget: "cname.overtcms.app",
          createdAt: now,
          updatedAt: now,
        },
      ],
    },
    primary: { busy: false, error: null },
    rows: {},
    open: [],
    dns: {},
  }));
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<CloudCustomDomain | null>(null);

  const actions: DomainsActions = {
    setPrimaryRoute: (target, clientId) => {
      setState((prev) => {
        if (!prev.overview) return prev;
        const primaryDomain = prev.overview.primaryDomain;
        const adminUrl = target === "admin" ? `https://${primaryDomain}` : `https://${primaryDomain}/admin`;
        return {
          ...prev,
          primary: { busy: false, error: null },
          overview: { ...prev.overview, primaryDomainTarget: target, primaryDomainTargetClientId: clientId, adminUrl },
        };
      });
      store.toast("Address updated (local preview).", "success");
    },
    setDomainRoute: (id, target, clientId) => {
      setState((prev) => {
        if (!prev.overview) return prev;
        return {
          ...prev,
          overview: {
            ...prev.overview,
            domains: prev.overview.domains.map((d) => (d.id === id ? { ...d, target, targetClientId: clientId } : d)),
          },
        };
      });
      store.toast("Address updated (local preview).", "success");
    },
    toggleDns: (id) => {
      setState((prev) => {
        if (prev.open.includes(id)) return { ...prev, open: prev.open.filter((x) => x !== id) };
        const d = prev.overview?.domains.find((x) => x.id === id);
        return {
          ...prev,
          open: [...prev.open, id],
          dns: {
            ...prev.dns,
            [id]: {
              loading: false,
              error: null,
              setup: {
                hostname: d?.hostname ?? "",
                provider: "cloudflare",
                providerLabel: "Cloudflare",
                nameservers: ["aria.ns.cloudflare.com", "noah.ns.cloudflare.com"],
              },
            },
          },
        };
      });
    },
    verify: (id) => {
      setState((prev) => {
        if (!prev.overview) return prev;
        const nextDomains = prev.overview.domains.map((d) => (d.id === id ? { ...d, status: "active", verifiedAt: new Date().toISOString() } : d));
        const active = nextDomains.find((d) => d.id === id);
        return {
          ...prev,
          open: prev.open.filter((x) => x !== id),
          rows: { ...prev.rows, [id]: { ok: "Verified" } },
          overview: {
            ...prev.overview,
            liveSiteUrl: active ? `https://${active.hostname}` : prev.overview.liveSiteUrl,
            domains: nextDomains,
          },
        };
      });
      store.toast("Domain verified (local preview).", "success");
    },
    reload: () => undefined,
    askAdd: () => setAdding(true),
    askRemove: setRemoving,
  };

  return (
    <div className="domains" data-domains-page="local-preview">
      <p className="notice">
        <Icon name="globe" size={14} />
        <span>Local preview of Cloud Domains. Changes stay in this browser.</span>
      </p>
      <DomainsView state={state} appUrl="https://app.overtcms.com" orgId="local-org" actions={actions} />
      {adding && (
        <AddDomainDialog
          clients={state.overview?.clients ?? []}
          hasPublishedSite={Boolean(state.overview && hasLiveSiteDeployment(state.overview))}
          role={state.role}
          onClose={() => setAdding(false)}
          onAdd={async (hostname, route, clientId) => {
            const clean = hostname.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
            const id = `demo-${Date.now().toString(36)}`;
            const created: CloudCustomDomain = {
              id,
              projectId: "local-preview",
              orgId: "local-org",
              hostname: clean,
              status: "pending_verification",
              target: route,
              targetClientId: clientId,
              verificationToken: `overtcms-verify-${id}`,
              txtRecordName: `_overtcms-verify.${clean}`,
              cnameTarget: "cname.overtcms.app",
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            };
            setState((prev) => ({
              ...prev,
              overview: prev.overview ? { ...prev.overview, domains: [...prev.overview.domains, created] } : prev.overview,
              open: [...prev.open, id],
              dns: { ...prev.dns, [id]: { loading: false, error: null, setup: { hostname: clean, provider: "cloudflare", providerLabel: "Cloudflare" } } },
            }));
            setAdding(false);
            store.toast(`${clean} added (local preview).`, "success");
          }}
        />
      )}
      {removing && (
        <Confirm
          title={`Remove ${removing.hostname}?`}
          action="Remove domain"
          onClose={() => setRemoving(null)}
          onConfirm={() => {
            const id = removing.id;
            setState((prev) => ({
              ...prev,
              overview: prev.overview ? { ...prev.overview, domains: prev.overview.domains.filter((d) => d.id !== id) } : prev.overview,
            }));
            setRemoving(null);
            store.toast(`${removing.hostname} removed (local preview).`, "success");
          }}
        >
          Visitors to this address stop reaching the site. Its DNS records can be deleted afterwards.
        </Confirm>
      )}
    </div>
  );
}

function LocalSiteDomains() {
  const sync = useSyncStatus();
  const linkedUser = useCloudLinkUser();
  const [checked, setChecked] = useState(false);
  const [mismatchFromApi, setMismatchFromApi] = useState(false);
  const [unlinking, setUnlinking] = useState(false);
  const activeSite = useSyncExternalStore(
    (fn) => store.subscribe(fn),
    () => store.site,
  );

  useEffect(() => {
    setMismatchFromApi(false);
  }, [linkedUser?.id, sync.link?.projectId, sync.link?.siteSlug]);

  useEffect(() => {
    let live = true;
    void cloudLink
      .session()
      .catch(() => null)
      .finally(() => {
        if (live) setChecked(true);
      });
    return () => {
      live = false;
    };
  }, []);

  if (!sync.link) {
    return (
      <section className="set-section" data-set-section="domains-local">
        <div className="notice" data-domains-unpublished="">
          <Icon name="link" size={14} />
          <span>Publish this site first to get a live address and connect a custom domain.</span>
          <Button kind="primary" icon="upload" onClick={() => store.setUi({ cloudSyncOpen: true })} data-domains-publish="">
            Publish
          </Button>
        </div>
      </section>
    );
  }

  if (!linkedUser) {
    if (!checked) return <Loading />;
    return (
      <section className="set-section" data-set-section="domains-signin">
        <div className="notice" data-domains-signin="">
          <Icon name="user" size={14} />
          <span>Sign in to manage domains and DNS for {sync.link.siteName}.</span>
          <Button kind="primary" onClick={() => store.setUi({ signInOpen: true })}>
            Sign in
          </Button>
        </div>
      </section>
    );
  }

  const wrongAccount = mismatchFromApi || sync.phase === "wrong-account" || isAccountMismatch(sync.link, linkedUser);
  if (wrongAccount) {
    const link = sync.link;
    return (
      <section className="set-section" data-set-section="domains-wrong-account">
        <Empty
          icon="user"
          title="Published under another account"
          action={
            <div className="row-actions">
              <Button kind="primary" onClick={() => void switchCloudAccount()} data-domains-switch-account="">
                Switch account
              </Button>
              <Button kind="outline" onClick={() => setUnlinking(true)} data-domains-unlink="">
                Unlink from Cloud
              </Button>
            </div>
          }
        >
          {accountMismatchText(link, linkedUser.email)}
        </Empty>
        {unlinking && (
          <Confirm
            title={`Unlink ${link.siteName} from Cloud?`}
            action="Unlink"
            onClose={() => setUnlinking(false)}
            onConfirm={async () => {
              await unlinkSite();
              setUnlinking(false);
              store.toast("This site is no longer linked to Cloud. Nothing on Cloud was changed.", "success");
            }}
          >
            Your local site stays untouched, and the live site on Cloud is not deleted.
          </Confirm>
        )}
      </section>
    );
  }

  return (
    <ProjectDomains
      key={`${sync.link.projectId}:${sync.link.siteSlug}:${linkedUser.id}`}
      projectId={sync.link.projectId}
      orgId={sync.link.orgId}
      appUrl={cloudLinkAppUrl()}
      siteSlug={sync.link.siteSlug}
      siteBaseUrl={activeSite?.baseUrl || sync.link.liveUrl}
      api={cloudLink}
      onAccountMismatch={() => setMismatchFromApi(true)}
    />
  );
}

/** Site settings → Domains. */
export function DomainsSettings() {
  const cloud = useCloud();
  const activeSite = useSyncExternalStore(
    (fn) => store.subscribe(fn),
    () => store.site,
  );
  if (!isCloudMode()) {
    if (isLocalCore() || cloudLinkAvailable()) return <LocalSiteDomains />;
    if (store.config.demo) return <DemoProjectDomains />;
    return <DomainsLocalNote />;
  }
  const project = cloud.activeProject;
  if (!project)
    return (
      <section className="set-section">
        <p className="muted set-empty" data-domains-no-project="">
          Open a Cloud site to manage its domains.
        </p>
      </section>
    );
  const siteSlug = activeSite?.slug || "default";
  return <ProjectDomains key={`${project.id}:${siteSlug}`} projectId={project.id} orgId={project.orgId} appUrl={cloud.appUrl} siteSlug={siteSlug} siteBaseUrl={activeSite?.baseUrl} />;
}
