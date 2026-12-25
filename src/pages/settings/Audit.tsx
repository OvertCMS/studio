/**
 * Settings → Audit & operations: Core's audit log, filtered by site, kind of record, action and
 * who did it (each menu applies at once), a page at a time, in plain words ("Entry published", not
 * entry.published), and exported as CSV, JSON or NDJSON with the same filters; and what a write
 * with a given idempotency key did (for checking a retried request).
 */
import { Fragment, useEffect, useRef, useState } from "react";
import { actionLabel, AUDIT_ACTIONS, RECORD_TYPES, recordLabel } from "../../lib/actions";
import { audit, people, saveFile, siteApi } from "../../lib/api";
import { store, useStore } from "../../lib/store";
import type { AuditLog, AuditQuery, Operation, User } from "../../lib/types";
import { CodeViewer } from "../../ui/CodeViewer";
import { auditFile, type AuditFormat } from "../../lib/auditExport";
import { Button, MenuButton, TextInput } from "../../ui/controls";
import { Select } from "../../ui/Select";
import { Facts, Loading, Section, Time, cancelled, errorText } from "./kit";

const PAGE = 50;

function AuditLogSection() {
  const s = useStore();
  const [filters, setFilters] = useState<AuditQuery>({});
  const [team, setTeam] = useState<User[]>([]);
  const [logs, setLogs] = useState<AuditLog[] | null>(null);
  const [cursor, setCursor] = useState<string | undefined>();
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const clean = (q: AuditQuery): AuditQuery => Object.fromEntries(Object.entries(q).filter(([, v]) => typeof v === "string" && v.trim() !== "").map(([k, v]) => [k, String(v).trim()]));
  /** Only the newest request may answer: filters change faster than Core replies. */
  const turn = useRef(0);
  const load = async (q: AuditQuery, after?: string) => {
    const mine = ++turn.current;
    setBusy(true);
    try {
      const page = await audit.list({ ...clean(q), limit: PAGE, ...(after ? { cursor: after } : {}) });
      if (mine !== turn.current) return;
      setLogs((cur) => (after ? [...(cur ?? []), ...page.items] : page.items));
      setCursor(page.nextCursor);
      setMore(page.hasMore);
      setError(null);
    } catch (err) {
      if (mine === turn.current) setError(errorText(err));
    } finally {
      if (mine === turn.current) setBusy(false);
    }
  };
  useEffect(() => {
    void load(filters);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filters]);
  // Who did it, by name: the team, when this person may see it (else the menu is left out).
  useEffect(() => {
    people.list().then(
      (r) => setTeam(r.users),
      () => setTeam([]),
    );
  }, []);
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
  const set = (k: keyof AuditQuery, v: string | undefined) => setFilters((d) => ({ ...d, [k]: v ?? "" }));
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
      <div className="filter-bar audit-filters" data-audit-filters>
        {sites.length > 1 && (
          <Select<string> size="sm" label="Site" value={filters.siteId ?? ""} options={[{ value: "", label: "Every site" }, "-", ...sites.map((x) => ({ value: x.id ?? "", label: x.name }))]} onChange={(v) => set("siteId", v)} data-audit-site="" />
        )}
        <Select<string> size="sm" label="Kind of record" value={filters.resourceType ?? ""} options={[{ value: "", label: "Every kind of record" }, "-", ...RECORD_TYPES.map((t) => ({ value: t, label: recordLabel(t) }))]} search={false} onChange={(v) => set("resourceType", v)} data-audit-type="" />
        <Select<string> size="sm" label="Action" value={filters.action ?? ""} options={[{ value: "", label: "Every action" }, "-", ...AUDIT_ACTIONS.map((a) => ({ value: a, label: actionLabel(a) }))]} search searchPlaceholder="Find an action" onChange={(v) => set("action", v)} data-audit-action="" />
        {team.length > 0 && (
          <Select<string> size="sm" label="Who" value={filters.actorId ?? ""} options={[{ value: "", label: "Everyone" }, "-", ...team.map((u) => ({ value: u.id, label: u.displayName || u.email }))]} search={team.length > 8} onChange={(v) => set("actorId", v)} data-audit-actor="" />
        )}
      </div>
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
                <th scope="col" className="audit-time">
                  Time
                </th>
                <th scope="col">Action</th>
                <th scope="col" className="hide-narrow">
                  Record
                </th>
                <th scope="col" className="audit-who">
                  Who
                </th>
              </tr>
            </thead>
            <tbody>
              {logs.map((l) => (
                <Fragment key={l.id}>
                  <tr className="clickable" onClick={() => setOpen(open === l.id ? null : l.id)} aria-expanded={open === l.id} data-audit-row={l.action}>
                    <td className="nowrap audit-time">
                      <Time iso={l.createdAt} />
                    </td>
                    <td className="audit-action">{actionLabel(l.action)}</td>
                    <td className="hide-narrow audit-record">
                      <span>{recordLabel(l.resourceType)}</span>
                      {l.resourceId && (
                        <span className="mono muted" data-tip={l.resourceId}>
                          {l.resourceId.slice(0, 8)}
                        </span>
                      )}
                    </td>
                    <td className="ellipsis audit-who">{l.actorName || recordLabel(l.actorKind)}</td>
                  </tr>
                  {open === l.id && (
                    <tr className="detail-row">
                      <td colSpan={4}>
                        <CodeViewer label="Details" text={JSON.stringify({ action: l.action, resourceType: l.resourceType, resourceId: l.resourceId, siteId: l.siteId, actorId: l.actorId, ipAddress: l.ipAddress, idempotencyKey: l.idempotencyKey, diff: l.diffSummary }, null, 2)} maxHeight={220} />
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
