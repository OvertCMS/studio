/**
 * What visitors sent through one form (`/forms/:slug`): filtered by status and star, searched by
 * Core, a page at a time. The columns are the form's own fields and whatever else submissions
 * carry. A row opens beside the list and is marked read; ticked rows are moderated together, 200
 * to a request as Core takes them. Exports hold every match, not only what is loaded.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, forms as api, saveFile, siteApi } from "../../lib/api";
import { MAX_BULK, SUBMISSION_STATUSES, columnsOf, valueText } from "../../lib/forms";
import { store, useStore } from "../../lib/store";
import { allows } from "../../lib/permissions";
import type { Form, FormCounts, FormSubmission, SubmissionBulkAction, SubmissionExportFormat, SubmissionQuery, SubmissionStatus } from "../../lib/types";
import { follow, navigate } from "../../router";
import { Badge, Button, Empty, MenuButton, NoMatch, Popover, SearchBox, cx } from "../../ui/controls";
import { Icon } from "../../ui/Icon";
import { Confirm, Loading, Time, cancelled, errorText } from "../settings/kit";
import { EmbedDialog } from "./Embed";
import { FormEditor, StatusMark } from "./FormEditor";
import { SubmissionPanel } from "./SubmissionPanel";

const PAGE = 50;
/** Columns shown before anyone chooses. */
const SHOWN = 5;
const TONE: Record<SubmissionStatus, "info" | "neutral" | "danger"> = { new: "info", read: "neutral", spam: "danger", archived: "neutral" };
const NOUN = (n: number) => (n === 1 ? "1 submission" : `${n.toLocaleString()} submissions`);

interface Loaded {
  form: Form;
  rows: FormSubmission[];
  counts: FormCounts;
  keys: string[];
  cursor?: string;
}

export function Inbox({ slug, onUnsupported }: { slug: string; onUnsupported: (err: unknown) => boolean }) {
  const s = useStore();
  const canManage = allows(s.user, "forms.change");
  const canModerate = allows(s.user, "submissions.change");
  const [data, setData] = useState<Loaded | null>(null);
  const [error, setError] = useState<{ gone: boolean; text: string } | null>(null);
  const [status, setStatus] = useState<SubmissionStatus | null>(null);
  const [starred, setStarred] = useState(false);
  const [typed, setTyped] = useState("");
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const [dialog, setDialog] = useState<"edit" | "embed" | "delete" | null>(null);
  const [removing, setRemoving] = useState<string[] | null>(null);
  const [columnsAt, setColumnsAt] = useState<DOMRect | null>(null);
  const [chosen, setChosen] = useState<string[] | null>(null);
  /** Only the newest request may answer: filters change faster than Core replies. */
  const turn = useRef(0);

  useEffect(() => {
    const t = setTimeout(() => setQ(typed.trim()), 250);
    return () => clearTimeout(t);
  }, [typed]);

  const query = useMemo<SubmissionQuery>(() => ({ ...(status ? { status } : {}), ...(starred ? { starred: true } : {}), ...(q ? { q } : {}) }), [status, starred, q]);
  const filtered = Boolean(status || starred || q);

  const load = useCallback(
    async (cursor?: string) => {
      const mine = ++turn.current;
      setBusy(true);
      try {
        const r = await api.submissions(slug, { ...query, limit: PAGE, cursor });
        if (mine !== turn.current) return;
        const page = r.submissions ?? [];
        setData((cur) => ({ form: r.form, counts: r.counts, keys: r.discoveredKeys ?? [], cursor: r.hasMore ? r.nextCursor : undefined, rows: cursor && cur ? [...cur.rows, ...page.filter((x) => !cur.rows.some((y) => y.id === x.id))] : page }));
        if (!cursor) setTicked(new Set());
        setError(null);
      } catch (err) {
        if (mine !== turn.current || cancelled(err) || onUnsupported(err)) return;
        if (cursor) store.toast(errorText(err), "error");
        else setError({ gone: err instanceof ApiError && err.code === "form_not_found", text: errorText(err) });
      } finally {
        if (mine === turn.current) setBusy(false);
      }
    },
    [slug, query, onUnsupported],
  );
  useEffect(() => {
    void load();
    return () => void turn.current++;
  }, [load]);

  const columns = useMemo(() => (data ? columnsOf(data.form, data.keys) : []), [data]);
  const visible = columns.filter((c, i) => (chosen ? chosen.includes(c.key) : i < SHOWN));
  const rows = data?.rows ?? [];
  const at = rows.findIndex((r) => r.id === openId);
  const current = at >= 0 ? rows[at]! : null;

  /** One submission changed: the row and the counts follow, without losing the place in the list. */
  const replace = (before: FormSubmission, after: FormSubmission) =>
    setData((cur) => {
      if (!cur) return cur;
      const counts = { ...cur.counts };
      if (before.status !== after.status) {
        counts[before.status] = Math.max(0, counts[before.status] - 1);
        counts[after.status] += 1;
      }
      if (before.starred !== after.starred) counts.starred = Math.max(0, counts.starred + (after.starred ? 1 : -1));
      return { ...cur, counts, rows: cur.rows.map((r) => (r.id === after.id ? after : r)) };
    });
  // Notes typed are also saved as the panel closes: on their own site (another may be open by then), and not to what was deleted.
  const site = store.slug;
  const deleted = useRef<ReadonlySet<string>>(new Set());
  const update = async (sub: FormSubmission, input: { status?: SubmissionStatus; starred?: boolean; notes?: string }) => {
    if (deleted.current.has(sub.id)) return false;
    try {
      replace(sub, await (site ? siteApi(site).forms : api).updateSubmission(slug, sub.id, input));
      return true;
    } catch (err) {
      if (!cancelled(err)) store.toast(errorText(err), "error");
      return false;
    }
  };
  const open = (sub: FormSubmission) => {
    setOpenId(sub.id);
    if (sub.status === "new" && canModerate) void update(sub, { status: "read" });
  };
  const bulk = async (action: SubmissionBulkAction, ids: string[]) => {
    setBusy(true);
    try {
      let n = 0;
      for (let i = 0; i < ids.length; i += MAX_BULK) n += (await api.bulk(slug, action, ids.slice(i, i + MAX_BULK))).affected;
      if (action === "delete") {
        deleted.current = new Set([...deleted.current, ...ids]);
        if (openId && ids.includes(openId)) setOpenId(null);
        store.toast(`Deleted ${NOUN(n)}.`, "success");
      }
    } catch (err) {
      if (!cancelled(err)) store.toast(errorText(err), "error");
    }
    setRemoving(null);
    await load();
  };
  const exportAs = async (format: SubmissionExportFormat) => {
    try {
      saveFile(await api.export(slug, format, query));
    } catch (err) {
      if (!cancelled(err)) store.toast(errorText(err), "error");
    }
  };

  const back = (
    <a href="/forms" className="icon-btn" onClick={follow} aria-label="All forms" data-tip="All forms" data-forms-back="">
      <Icon name="chevron-left" size={16} />
    </a>
  );
  if (error && !data)
    return (
      <>
        <header className="page-bar fm-bar" data-tauri-drag-region="deep">
          {back}
          <h1>Forms</h1>
        </header>
        <div className="page-center">
          <Empty
            icon={error.gone ? "forms" : "warning"}
            title={error.gone ? "This form is gone" : "Could not load the form"}
            action={
              <Button kind="outline" onClick={() => (error.gone ? navigate("/forms") : void load())}>
                {error.gone ? "All forms" : "Try again"}
              </Button>
            }
          >
            {error.gone ? undefined : error.text}
          </Empty>
        </div>
      </>
    );
  if (!data)
    return (
      <>
        <header className="page-bar fm-bar" data-tauri-drag-region="deep">
          {back}
          <h1>Forms</h1>
        </header>
        <div className="fm-scroll">
          <Loading rows={6} />
        </div>
      </>
    );

  const { form, counts } = data;
  const all = rows.length > 0 && rows.every((r) => ticked.has(r.id));
  const tick = (id: string, on: boolean) => {
    const next = new Set(ticked);
    if (on) next.add(id);
    else next.delete(id);
    setTicked(next);
  };
  const ids = [...ticked];
  const clear = () => {
    setStatus(null);
    setStarred(false);
    setTyped("");
    setQ("");
  };
  /** Nothing was ever sent: there is nothing to search or filter. */
  const none = !filtered && rows.length === 0 && counts.total === 0 && !SUBMISSION_STATUSES.some((x) => counts[x.value] > 0);
  const filters: { value: SubmissionStatus | null; label: string; n: number }[] = [{ value: null, label: "All", n: counts.total }, ...SUBMISSION_STATUSES.map((x) => ({ value: x.value, label: x.label, n: counts[x.value] }))];

  return (
    <>
      <header className="page-bar fm-bar" data-tauri-drag-region="deep">
        {back}
        <h1 className="ellipsis" data-tip={form.name} data-tip-overflow="">
          {form.name}
        </h1>
        {form.status !== "active" && <StatusMark status={form.status} />}
        <span className="page-bar-fill" />
        <Button kind="outline" icon="code" onClick={() => setDialog("embed")} data-form-code="">
          Use on the site
        </Button>
        <MenuButton
          kind="outline"
          size="md"
          icon="download"
          title={filtered ? "Export what the filters show" : "Export every submission"}
          label="Export"
          items={[
            { label: "CSV, for spreadsheets", onSelect: () => void exportAs("csv") },
            { label: "JSON", onSelect: () => void exportAs("json") },
            { label: "JSON, one submission per line", onSelect: () => void exportAs("ndjson") },
          ]}
        />
        <MenuButton
          size="md"
          title="More"
          items={[
            { label: "Refresh", icon: "refresh", disabled: busy, onSelect: () => void load(), data: { "data-form-refresh": "" } },
            ...(canManage
              ? ([{ label: "Edit form", icon: "settings", onSelect: () => setDialog("edit") }, "-", { label: "Delete form", icon: "trash", danger: true, onSelect: () => setDialog("delete") }] as const)
              : []),
          ]}
        />
      </header>
      <div className={cx("fm-split", current && "open")}>
        <section className="fm-list" aria-label="Submissions">
          {ids.length > 0 ? (
            <div className="fm-tools" data-bulk={ids.length}>
              <span className="fm-ticked num">{ids.length} selected</span>
              <Button kind="outline" disabled={busy} onClick={() => void bulk("mark_read", ids)} data-bulk-read="">
                Mark read
              </Button>
              <Button kind="outline" disabled={busy} onClick={() => void bulk("archive", ids)} data-bulk-archive="">
                Archive
              </Button>
              <MenuButton
                title="More actions"
                size="md"
                items={[
                  { label: "Mark new", icon: "mail", onSelect: () => void bulk("mark_new", ids) },
                  { label: "Mark as spam", icon: "warning", disabled: busy, onSelect: () => void bulk("mark_spam", ids), data: { "data-bulk-spam": "" } },
                  { label: "Star", icon: "star-fill", onSelect: () => void bulk("star", ids) },
                  { label: "Unstar", icon: "star", onSelect: () => void bulk("unstar", ids) },
                  "-",
                  { label: "Delete", icon: "trash", danger: true, onSelect: () => setRemoving(ids) },
                ]}
              />
              <span className="modal-foot-fill" />
              <Button kind="quiet" icon="x" title="Clear selection" onClick={() => setTicked(new Set())} />
            </div>
          ) : none ? null : (
            <div className="fm-tools">
              <div className="fm-filters" role="radiogroup" aria-label="Status">
                {filters.map((f) => (
                  <button key={f.label} type="button" role="radio" aria-checked={status === f.value} className={cx("fm-filter", status === f.value && "on")} onClick={() => setStatus(f.value)} data-status-filter={f.value ?? "all"}>
                    {f.label}
                    {f.n > 0 && <span className="num">{f.n.toLocaleString()}</span>}
                  </button>
                ))}
                <button type="button" className={cx("fm-filter", starred && "on")} aria-pressed={starred} aria-label={`Starred, ${counts.starred}`} data-tip="Starred only" onClick={() => setStarred(!starred)} data-starred-filter="">
                  <Icon name={starred ? "star-fill" : "star"} size={14} />
                  {counts.starred > 0 && <span className="num">{counts.starred.toLocaleString()}</span>}
                </button>
              </div>
              {filtered && rows.length > 0 && (
                <Button kind="outline" onClick={clear} data-clear-filters="">
                  Clear filters
                </Button>
              )}
              <div className="fm-search">
                <SearchBox value={typed} onChange={setTyped} placeholder="Search submissions" />
                {columns.length > 1 && <Button kind="quiet" icon="table" title="Columns" aria-haspopup="dialog" aria-expanded={Boolean(columnsAt)} onClick={(e) => setColumnsAt(e.currentTarget.getBoundingClientRect())} data-form-columns="" />}
              </div>
            </div>
          )}
          <div className="fm-scroll">
            {rows.length === 0 ? (
              <div className="fm-empty">
                {filtered ? (
                  <NoMatch title="No submissions match" onClear={clear} />
                ) : (
                  <Empty
                    icon="forms"
                    title="No submissions yet"
                    action={
                      <Button kind="primary" icon="code" onClick={() => setDialog("embed")}>
                        Use on the site
                      </Button>
                    }
                  />
                )}
              </div>
            ) : (
              <>
                <table className="htable fm-table" aria-busy={busy}>
                  <thead>
                    <tr>
                      {canModerate && (
                        <th className="fm-tick">
                          <input type="checkbox" checked={all} aria-label="Select all shown" onChange={(e) => setTicked(new Set(e.target.checked ? rows.map((r) => r.id) : []))} data-tick-all="" />
                        </th>
                      )}
                      <th className="fm-star-cell">
                        <span className="sr-only">Star</span>
                      </th>
                      {visible.map((c) => (
                        <th key={c.key} className="fm-cell" data-column={c.key}>
                          <span data-tip={c.label} data-tip-overflow="">
                            {c.label}
                          </span>
                        </th>
                      ))}
                      <th>Status</th>
                      <th className="fm-when">Received</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((r) => (
                      <tr
                        key={r.id}
                        className={cx("clickable", r.status === "new" && "unread", r.id === openId && "on")}
                        tabIndex={0}
                        aria-selected={r.id === openId}
                        onClick={() => open(r)}
                        onKeyDown={(e) => {
                          if (e.key !== "Enter" || e.target !== e.currentTarget) return;
                          e.preventDefault();
                          open(r);
                        }}
                        data-submission={r.id}
                        data-status={r.status}
                      >
                        {canModerate && (
                          <td className="fm-tick" onClick={(e) => e.stopPropagation()}>
                            <input type="checkbox" checked={ticked.has(r.id)} aria-label="Select" onChange={(e) => tick(r.id, e.target.checked)} data-tick={r.id} />
                          </td>
                        )}
                        <td className="fm-star-cell" onClick={(e) => e.stopPropagation()}>
                          <button type="button" className={cx("fm-star", r.starred && "on")} disabled={!canModerate} aria-pressed={r.starred} aria-label={r.starred ? "Unstar" : "Star"} onClick={() => void update(r, { starred: !r.starred })}>
                            <Icon name={r.starred ? "star-fill" : "star"} size={14} />
                          </button>
                        </td>
                        {visible.map((c) => {
                          const text = valueText(r.data[c.key]);
                          return (
                            <td key={c.key} className="fm-cell">
                              {text ? (
                                <span data-tip={text.length > 300 ? `${text.slice(0, 300)}…` : text} data-tip-overflow="">
                                  {text}
                                </span>
                              ) : (
                                <span className="muted">—</span>
                              )}
                            </td>
                          );
                        })}
                        <td>
                          <Badge tone={TONE[r.status] ?? "neutral"}>{SUBMISSION_STATUSES.find((x) => x.value === r.status)?.label ?? r.status}</Badge>
                        </td>
                        <td className="fm-when">
                          <Time iso={r.createdAt} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {data.cursor && (
                  <div className="fm-more">
                    <Button kind="outline" disabled={busy} onClick={() => void load(data.cursor)} data-submissions-more="">
                      {busy ? "Loading…" : "Load more"}
                    </Button>
                  </div>
                )}
              </>
            )}
          </div>
        </section>
        {current && (
          <SubmissionPanel
            sub={current}
            columns={columns}
            editable={canModerate}
            onClose={() => setOpenId(null)}
            onStep={(by) => {
              const to = rows[at + by];
              return to ? () => open(to) : null;
            }}
            actions={{ update, remove: (sub) => setRemoving([sub.id]) }}
          />
        )}
      </div>
      {columnsAt && (
        <Popover anchor={{ x: columnsAt.left, y: columnsAt.top, w: columnsAt.width, h: columnsAt.height }} onClose={() => setColumnsAt(null)} placement="bottom-end" className="fm-columns" label="Columns">
          {columns.map((c) => {
            const on = visible.some((v) => v.key === c.key);
            return (
              <label key={c.key} className="opt">
                <input type="checkbox" checked={on} onChange={() => setChosen(on ? visible.filter((v) => v.key !== c.key).map((v) => v.key) : [...visible.map((v) => v.key), c.key])} data-column-toggle={c.key} />
                <span className="ellipsis">{c.label}</span>
              </label>
            );
          })}
        </Popover>
      )}
      {dialog === "embed" && <EmbedDialog form={form} onClose={() => setDialog(null)} />}
      {dialog === "edit" && (
        <FormEditor
          form={form}
          onClose={() => setDialog(null)}
          onSaved={(next) => {
            setDialog(null);
            store.toast("Saved.", "success");
            if (next.slug !== slug) navigate({ name: "forms", slug: next.slug }, { replace: true });
            else void load();
          }}
        />
      )}
      {dialog === "delete" && <DeleteForm form={form} onClose={() => setDialog(null)} onDeleted={() => {
            if (openId) deleted.current = new Set([openId]);
            navigate("/forms", { replace: true });
          }} />}
      {removing && (
        <Confirm title={removing.length === 1 ? "Delete this submission?" : `Delete ${NOUN(removing.length)}?`} action="Delete for good" onConfirm={() => bulk("delete", removing)} onClose={() => setRemoving(null)}>
          {removing.length === 1 ? "Its answers and notes are" : "Their answers and notes are"} lost. This cannot be undone.
        </Confirm>
      )}
    </>
  );
}

/** Deleting a form takes what was sent through it along, so it says how much that is. */
export function DeleteForm({ form, onClose, onDeleted }: { form: Form; onClose: () => void; onDeleted: () => void }) {
  const n = form.submissionCounts?.total ?? 0;
  return (
    <Confirm
      title={`Delete “${form.name}”?`}
      action="Delete for good"
      onClose={onClose}
      onConfirm={async () => {
        try {
          await api.remove(form.id);
          store.toast(`Deleted ${form.name}.`, "success");
          onDeleted();
        } catch (err) {
          if (!cancelled(err)) store.toast(errorText(err), "error");
        }
      }}
    >
      {n ? `Its ${NOUN(n)} ${n === 1 ? "is" : "are"} deleted too, and the` : "The"} form on your site stops working. This cannot be undone.
    </Confirm>
  );
}
