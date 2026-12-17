/**
 * Settings → Audit & operations: Core's audit log, filtered by site, action, kind of record and
 * who did it, a page at a time, and exported as CSV, JSON or NDJSON with the same filters; and what a write
 * with a given idempotency key did (for checking a retried request).
 */
import { Fragment, useEffect, useState } from "react";
import { audit, saveFile, siteApi } from "../../lib/api";
import { store, useStore } from "../../lib/store";
import type { AuditLog, AuditQuery, Operation } from "../../lib/types";
import { CodeViewer } from "../../ui/CodeViewer";
import { auditFile, type AuditFormat } from "../../lib/auditExport";
import { Button, MenuButton, TextInput } from "../../ui/controls";
import { Select } from "../../ui/Select";
import { Facts, Loading, Section, Time, cancelled, errorText } from "./kit";

const RESOURCE_TYPES = ["entry", "post_type", "component", "media_asset", "site", "redirect", "webhook", "webhook_delivery", "api_key", "user", "user_invitation", "session", "webauthn_credential", "organization", "system"];

const PAGE = 50;

function AuditLogSection() {
  const s = useStore();
  const [filters, setFilters] = useState<AuditQuery>({});
  const [draft, setDraft] = useState<AuditQuery>({});
  const [logs, setLogs] = useState<AuditLog[] | null>(null);
  const [cursor, setCursor] = useState<string | undefined>();
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const clean = (q: AuditQuery): AuditQuery => Object.fromEntries(Object.entries(q).filter(([, v]) => typeof v === "string" && v.trim() !== "").map(([k, v]) => [k, String(v).trim()]));
  const load = async (q: AuditQuery, after?: string) => {
    setBusy(true);
    try {
      const page = await audit.list({ ...clean(q), limit: PAGE, ...(after ? { cursor: after } : {}) });
      setLogs((cur) => (after ? [...(cur ?? []), ...page.items] : page.items));
      setCursor(page.nextCursor);
      setMore(page.hasMore);
      setError(null);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    void load(filters);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filters]);
  const sites = s.sites;
  const exportLog = async (format: AuditFormat) => {
    try {
      const file = await audit.export(clean(filters));
      const out = auditFile(await file.blob.text(), format, file.filename.replace(/\.ndjson$/i, "") || "audit-log");
      saveFile({ blob: new Blob([out.text], { type: out.type }), filename: out.filename });
    } catch (err) {
      if (!cancelled(err)) store.toast(errorText(err), "error");
    }
  };
  const set = (k: keyof AuditQuery, v: string | undefined) => setDraft((d) => ({ ...d, [k]: v ?? "" }));
  return (
    <Section
      title="Audit log"
      id="audit"
      actions={
        <MenuButton
          kind="outline"
          icon="download"
          label="Export"
          title="Export the audit log (with these filters)"
          items={[
            { label: "CSV", onSelect: () => void exportLog("csv") },
            { label: "JSON", onSelect: () => void exportLog("json") },
            { label: "NDJSON", onSelect: () => void exportLog("ndjson") },
          ]}
        />
      }
    >
      <form
        className="filter-bar"
        onSubmit={(e) => {
          e.preventDefault();
          setFilters(draft);
        }}
        data-audit-filters
      >
        {sites.length > 1 && (
          <Select<string> label="Site" value={draft.siteId ?? ""} options={[{ value: "", label: "Every site" }, "-", ...sites.map((x) => ({ value: x.id ?? "", label: x.name }))]} onChange={(v) => set("siteId", v)} data-audit-site="" />
        )}
        <Select<string> label="Kind of record" value={draft.resourceType ?? ""} options={[{ value: "", label: "Every kind" }, "-", ...RESOURCE_TYPES.map((t) => ({ value: t, label: t[0]!.toUpperCase() + t.slice(1).replace(/_/g, " ") }))]} search={false} onChange={(v) => set("resourceType", v)} data-audit-type="" />
        <TextInput value={draft.action} onChange={(v) => set("action", v)} placeholder="Action, e.g. entry.published" />
        <TextInput value={draft.actorId} onChange={(v) => set("actorId", v)} placeholder="Actor id" />
        <Button type="submit" size="md" kind="outline" disabled={busy}>
          Filter
        </Button>
      </form>
      {error && <p className="field-error">{error}</p>}
      {logs === null ? (
        <Loading />
      ) : logs.length === 0 ? (
        <p className="muted set-empty">Nothing logged</p>
      ) : (
        <>
          <table className="htable audit-table" data-audit-log>
            <thead>
              <tr>
                <th scope="col">Time</th>
                <th scope="col">Action</th>
                <th scope="col" className="hide-narrow">
                  Record
                </th>
                <th scope="col">Who</th>
              </tr>
            </thead>
            <tbody>
              {logs.map((l) => (
                <Fragment key={l.id}>
                  <tr className="clickable" onClick={() => setOpen(open === l.id ? null : l.id)} aria-expanded={open === l.id} data-audit-row={l.action}>
                    <td className="nowrap">
                      <Time iso={l.createdAt} />
                    </td>
                    <td>{l.action}</td>
                    <td className="hide-narrow">
                      <span className="cell-2">
                        <span>{l.resourceType.replace(/_/g, " ")}</span>
                        {l.resourceId && <small className="mono muted ellipsis">{l.resourceId}</small>}
                      </span>
                    </td>
                    <td className="ellipsis">{l.actorName || l.actorKind}</td>
                  </tr>
                  {open === l.id && (
                    <tr className="detail-row">
                      <td colSpan={4}>
                        <CodeViewer label="Details" text={JSON.stringify({ resourceType: l.resourceType, resourceId: l.resourceId, siteId: l.siteId, actorId: l.actorId, ipAddress: l.ipAddress, idempotencyKey: l.idempotencyKey, diff: l.diffSummary }, null, 2)} maxHeight={220} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
          <div className="set-buttons start">
            <span className="muted num">{logs.length} shown</span>
            {more && (
              <Button size="sm" kind="outline" disabled={busy} onClick={() => void load(filters, cursor)} data-audit-more="">
                {busy ? "Loading…" : "Load more"}
              </Button>
            )}
          </div>
        </>
      )}
    </Section>
  );
}

function OperationSection() {
  const s = useStore();
  const [site, setSite] = useState(s.slug ?? s.defaultSite ?? s.sites[0]?.slug ?? "");
  const [key, setKey] = useState("");
  const [op, setOp] = useState<Operation | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const look = async () => {
    setBusy(true);
    setOp(null);
    setError(null);
    try {
      setOp(await siteApi(site).site.operation(key.trim()));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section title="Operation" id="operation">
      <form
        className="filter-bar"
        onSubmit={(e) => {
          e.preventDefault();
          if (key.trim() && site) void look();
        }}
        data-operation-form
      >
        {s.sites.length > 1 && (
          <Select<string> label="Site" value={site} options={s.sites.map((x) => ({ value: x.slug, label: x.name }))} onChange={setSite} data-operation-site="" />
        )}
        <TextInput value={key} onChange={(v) => setKey(v ?? "")} placeholder="Idempotency key" className="mono" />
        <Button type="submit" size="md" kind="outline" disabled={busy || !key.trim()}>
          Look up
        </Button>
      </form>
      {error && <p className="field-error">{error}</p>}
      {op && (
        <div className="op-result" data-operation={op.status}>
          <Facts
            rows={[
              ["Status", op.status],
              ["Request", <span className="mono">{`${op.method} ${op.path}`}</span>],
              ["Answer", <span className="num">{op.responseStatus}</span>],
              ["At", <Time iso={op.createdAt} />],
              ["Kept until", <Time iso={op.expiresAt} />],
            ]}
          />
          {op.responseBody !== undefined && <CodeViewer label="Response" text={JSON.stringify(op.responseBody, null, 2)} maxHeight={260} />}
        </div>
      )}
    </Section>
  );
}

export function AuditSettings() {
  const s = useStore();
  useEffect(() => {
    if (!s.sitesLoaded) void store.loadSites().catch(() => undefined);
  }, [s.sitesLoaded]);
  if (!s.sitesLoaded) return <Loading />;
  return (
    <>
      <AuditLogSection />
      {s.allows("operations.read") && <OperationSection />}
    </>
  );
}
