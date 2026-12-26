/**
 * Settings → Audit & operations: Core's audit log, filtered by site, kind of record, action and
 * who did it (each menu applies at once), a page at a time, in plain words ("Entry published", not
 * entry.published), and exported as CSV, JSON or NDJSON with the same filters; and what a write
 * with a given idempotency key did (for checking a retried request).
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { actionLabel, AUDIT_ACTIONS, RECORD_TYPES, recordLabel } from "../../lib/actions";
import { audit, people, saveFile, siteApi } from "../../lib/api";
import { store, useStore } from "../../lib/store";
import type { AuditLog, AuditQuery, Operation, User } from "../../lib/types";
import { CodeViewer } from "../../ui/CodeViewer";
import { auditFile, type AuditFormat } from "../../lib/auditExport";
import { Button, MenuButton, Modal, NoMatch, TextInput } from "../../ui/controls";
import { Select } from "../../ui/Select";
import { CopyValue, Facts, Loading, Section, Time, cancelled, errorText } from "./kit";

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
  const [open, setOpen] = useState<AuditLog | null>(null);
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
  const siteName = (id: string | undefined) => sites.find((x) => x.id === id)?.name;
  const who = team.find((u) => u.id === filters.actorId);
  const filtered = Object.keys(clean(filters)).length > 0;
  // Nothing logged at all: nothing to filter or export either.
  const bare = logs?.length === 0 && !filtered;
  return (
    <Section
      title="Audit log"
      id="audit"
      actions={
        !bare && (
          <MenuButton
            kind="outline"
            size="md"
            icon="download"
            label="Export"
            title={filtered ? "Export what the filters show" : "Export the audit log"}
            items={[
              { label: "CSV", onSelect: () => void exportLog("csv") },
              { label: "JSON", onSelect: () => void exportLog("json") },
              { label: "NDJSON", onSelect: () => void exportLog("ndjson") },
            ]}
          />
        )
      }
    >
      {!bare && (
        <div className="filter-bar audit-filters" data-audit-filters>
          {sites.length > 1 && (
            <Select<string> label="Site" display={filters.siteId ? `Site: ${siteName(filters.siteId) ?? "Unknown"}` : undefined} value={filters.siteId ?? ""} options={[{ value: "", label: "Every site" }, "-", ...sites.map((x) => ({ value: x.id ?? "", label: x.name }))]} onChange={(v) => set("siteId", v)} data-audit-site="" />
          )}
          <Select<string> label="Kind of record" display={filters.resourceType ? `Record: ${recordLabel(filters.resourceType)}` : undefined} value={filters.resourceType ?? ""} options={[{ value: "", label: "Every kind of record" }, "-", ...RECORD_TYPES.map((t) => ({ value: t, label: recordLabel(t) }))]} search={false} onChange={(v) => set("resourceType", v)} data-audit-type="" />
          <Select<string> label="Action" display={filters.action ? `Action: ${actionLabel(filters.action)}` : undefined} value={filters.action ?? ""} options={[{ value: "", label: "Every action" }, "-", ...AUDIT_ACTIONS.map((a) => ({ value: a, label: actionLabel(a) }))]} search searchPlaceholder="Find an action" onChange={(v) => set("action", v)} data-audit-action="" />
          {team.length > 0 && (
            <Select<string> label="Who" display={who ? `Who: ${who.displayName || who.email}` : undefined} value={filters.actorId ?? ""} options={[{ value: "", label: "Everyone" }, "-", ...team.map((u) => ({ value: u.id, label: u.displayName || u.email }))]} search={team.length > 8} onChange={(v) => set("actorId", v)} data-audit-actor="" />
          )}
          {filtered && Boolean(logs?.length) && (
            <Button kind="outline" onClick={() => setFilters({})} data-clear-filters="">
              Clear filters
            </Button>
          )}
        </div>
      )}
      {error && <p className="field-error">{error}</p>}
      {logs === null ? (
        !error && <Loading />
      ) : logs.length === 0 ? (
        filtered ? (
          <NoMatch title="Nothing logged matches" onClear={() => setFilters({})} />
        ) : (
          <p className="muted set-empty">Nothing logged yet</p>
        )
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
                <tr key={l.id} className="clickable" onClick={() => setOpen(l)} data-audit-row={l.action}>
                  <td className="nowrap audit-time">
                    <Time iso={l.createdAt} />
                  </td>
                  <td>
                    <button type="button" className="row-open" aria-haspopup="dialog">
                      {actionLabel(l.action)}
                    </button>
                  </td>
                  <td className="hide-narrow nowrap">{recordLabel(l.resourceType)}</td>
                  <td className="ellipsis audit-who">{l.actorName || recordLabel(l.actorKind)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {more && (
            <div className="set-buttons start">
              <Button kind="outline" disabled={busy} onClick={() => void load(filters, cursor)} data-audit-more="">
                {busy ? "Loading…" : "Load more"}
              </Button>
            </div>
          )}
        </>
      )}
      {open && (
        <Modal title={actionLabel(open.action)} onClose={() => setOpen(null)} width={560}>
          <div className="set-detail" data-audit-detail={open.id}>
            <Facts
              rows={[
                ["Time", <Time iso={open.createdAt} />],
                ["Who", open.actorName || recordLabel(open.actorKind)],
                ...(siteName(open.siteId) ? ([["Site", siteName(open.siteId)]] as [string, string | undefined][]) : []),
                ["Record", recordLabel(open.resourceType)],
                ...(open.resourceId ? ([["Record ID", <CopyValue value={open.resourceId} label="Record ID" />]] as [string, ReactNode][]) : []),
                ...(open.ipAddress ? ([["IP address", <span className="num">{open.ipAddress}</span>]] as [string, ReactNode][]) : []),
                ...(open.idempotencyKey ? ([["Idempotency key", <CopyValue value={open.idempotencyKey} label="Idempotency key" />]] as [string, ReactNode][]) : []),
              ]}
            />
            {open.diffSummary != null && <CodeViewer label="What changed" text={JSON.stringify(open.diffSummary, null, 2)} maxHeight={260} />}
          </div>
        </Modal>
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
    <Section title="Check a request" id="operation">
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
        <TextInput value={key} onChange={(v) => setKey(v ?? "")} placeholder="Its idempotency key" className="mono" />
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
