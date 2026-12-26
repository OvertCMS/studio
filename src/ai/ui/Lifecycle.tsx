/**
 * The browser's Changes tab, past the drafts: History (the open page's saved versions, what each
 * changed, and Restore, which makes an old version the draft again), Scheduled (what Core will
 * publish later, with Cancel) and Trash (Restore, and Delete forever for owners and admins). All
 * of it is Core's own record, read when the list opens, in the same quiet rows as the drafts.
 */
import { useEffect, useState } from "react";
import { ApiError, content, noneIfRefused } from "../../lib/api";
import { store, useStore } from "../../lib/store";
import { humanize } from "../../lib/diff";
import { isObject } from "../../lib/patch";
import type { AdminEntry, EntryVersion, FieldDiff } from "../../lib/types";
import { Avatar } from "../../ui/Avatar";
import { Confirm } from "../../pages/settings/kit";
import { Button, Empty, Skeleton } from "../../ui/controls";
import { Icon } from "../../ui/Icon";
import { BackToList, ChangeDetail, ChangeRow, RowAction, UnifiedDiff, type FieldLine } from "./Changes";

const when = (iso: string | undefined) => {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const today = d.toDateString() === new Date().toDateString();
  return today ? d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }) : d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
};
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const quiet = (err: unknown) => err instanceof ApiError && err.cancelled;
const STATUS: Record<string, string> = { published: "Published", draft: "Draft", scheduled: "Scheduled", archived: "Archived", trashed: "Trashed" };

/** A short, readable value for a diff cell. */
function show(v: unknown): string {
  if (v === undefined || v === null || v === "") return "—";
  if (typeof v === "string") return v.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 240) || "—";
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return `${v.length} ${v.length === 1 ? "item" : "items"}`;
  return "…";
}

const QUIET = /^(?:_?id|_key|type|_type|variant|createdAt|updatedAt)$/;

/** Every text leaf of a value, keyed by where it is, named in words ("Hero · Heading"). */
function leaves(v: unknown, key: string, name: string, out: Map<string, { name: string; text: string }>) {
  if (v === undefined || v === null || v === "") return;
  if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
    out.set(key, { name, text: show(v) });
    return;
  }
  if (Array.isArray(v)) {
    v.forEach((x, i) => {
      const kind = isObject(x) && typeof x.type === "string" ? humanize(x.type) : null;
      leaves(x, `${key}.${i}`, [name, kind ? `${kind} ${i + 1}` : `${i + 1}`].filter(Boolean).join(" · "), out);
    });
    return;
  }
  if (isObject(v)) for (const [k, x] of Object.entries(v)) if (!QUIET.test(k)) leaves(x, `${key}.${k}`, [name, humanize(k)].filter(Boolean).join(" · "), out);
}

/** A field that holds items (blocks, a list): the texts in them that changed, each as its own line. */
function deepLines(label: string, key: string, a: unknown, b: unknown, max = 12): FieldLine[] {
  const A = new Map<string, { name: string; text: string }>();
  const B = new Map<string, { name: string; text: string }>();
  leaves(a, key, "", A);
  leaves(b, key, "", B);
  const out: FieldLine[] = [];
  for (const k of new Set([...A.keys(), ...B.keys()])) {
    const x = A.get(k);
    const y = B.get(k);
    if (x?.text === y?.text) continue;
    out.push({ key: k, label: `${label} · ${(y ?? x)!.name}`, before: x?.text, after: y?.text, words: Boolean(x && y) });
  }
  if (out.length > max) return [...out.slice(0, max), { key: `${key}.more`, label: `${label} · and ${out.length - max} more` }];
  return out;
}

function VersionDiff({ postType, id, from, to }: { postType: string; id: string; from: number; to: number }) {
  const [fields, setFields] = useState<FieldDiff[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    content.diff(postType, id, from, to).then(
      (d) => setFields(d.fields ?? []),
      (err: unknown) => setError(errorText(err)),
    );
  }, [postType, id, from, to]);
  if (error) return <p className="field-error">{error}</p>;
  if (!fields) return <Skeleton rows={3} />;
  if (!fields.length) return <p className="chg-note change-note">Only its status or address changed.</p>;
  const lines = fields.flatMap((f, i): FieldLine[] => {
    const a = f.before ?? f.from;
    const b = f.after ?? f.to;
    const key = `${f.field ?? f.key ?? i}`;
    const label = f.label || f.field || f.key || "";
    const deep = (Array.isArray(a) || isObject(a)) && (Array.isArray(b) || isObject(b)) ? deepLines(label, key, a, b) : [];
    if (deep.length) return deep;
    return [{ key, label, before: f.change === "added" ? undefined : show(a), after: f.change === "removed" ? undefined : show(b), words: typeof a === "string" && typeof b === "string" }];
  });
  return <UnifiedDiff lines={lines} label={`Version ${to} against ${from}`} before="Before" after="After" data-version-diff={to} />;
}

/** The open page's versions, newest first: who, when, the note, what changed, and Restore. */
export function HistoryList({ entryId }: { entryId: string | null }) {
  const s = useStore();
  const e = entryId ? s.get(entryId) : undefined;
  const [list, setList] = useState<EntryVersion[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [viewing, setViewing] = useState<number | null>(null);
  const [tries, setTries] = useState(0);
  const [busy, setBusy] = useState<number | null>(null);
  const key = e ? `${e.postType}:${e.id}:${e.version}` : "";
  useEffect(() => {
    if (!e) {
      setList(null);
      setError(null);
      return;
    }
    let cancelled = false;
    setList(null);
    setError(null);
    content.versions(e.postType, e.id).then(
      (v) => {
        if (!cancelled) setList([...v].sort((a, b) => b.version - a.version));
      },
      (err: unknown) => {
        if (!cancelled) setError(errorText(err));
      },
    );
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, tries]);
  useEffect(() => setViewing(null), [entryId]);
  if (!e) return <Empty icon="history" title="Open a page to see its history" />;
  if (error) return <NotLoaded why={error} onRetry={() => setTries((n) => n + 1)} />;
  if (!list) return <Skeleton />;
  if (!list.length) return <Empty icon="history" title="No saved versions yet" />;
  const can = s.canEdit(e);
  const restore = async (v: EntryVersion) => {
    setBusy(v.version);
    try {
      await s.restoreVersion(e.id, v.version);
      s.toast(`Version ${v.version} is the draft again. Publish to put it live.`, "success");
    } catch (err) {
      if (!quiet(err)) s.toast(errorText(err), "error");
    } finally {
      setBusy(null);
    }
  };
  const partsOf = (v: EntryVersion) => {
    const who = v.actor?.displayName || v.actor?.name || v.actor?.email || (v.actor?.type === "api_key" ? "An API key" : v.actor?.type === "agent" ? "An agent" : "Someone");
    return {
      who,
      title: <span className="num">Version {v.version}</span>,
      meta: [who, when(v.createdAt)].filter(Boolean).join(", "),
      aside: <span className="chg-status">{STATUS[v.status] ?? v.status}</span>,
      restore:
        can && v !== list[0] ? <RowAction icon="undo" label={busy === v.version ? "Restoring…" : `Restore version ${v.version}`} disabled={busy !== null} onClick={() => void restore(v)} data-version-restore={v.version} /> : undefined,
    };
  };
  const at = list.findIndex((v) => v.version === viewing);
  const shown = list[at];
  const prev = list[at + 1];
  if (shown && prev) {
    const { title, meta, aside, restore: action } = partsOf(shown);
    const note = shown.commitMessage || shown.diffSummary;
    return (
      <>
        <BackToList label="All versions" onBack={() => setViewing(null)} />
        <ChangeDetail title={title} meta={meta} aside={aside} actions={action} data-version={shown.version}>
          {note && <p className="chg-note">{note}</p>}
          <VersionDiff postType={e.postType} id={e.id} from={prev.version} to={shown.version} />
        </ChangeDetail>
      </>
    );
  }
  return (
    <section className="chg-section" aria-labelledby="chg-history-head">
      <h3 className="chg-head" id="chg-history-head">
        <span>{`${list.length} ${list.length === 1 ? "version" : "versions"} of ${s.label(e)}`}</span>
      </h3>
      <ul className="chg-list version-list" data-history={e.id}>
        {list.map((v, i) => {
          const { who, title, meta, aside, restore: action } = partsOf(v);
          return (
            <ChangeRow
              key={v.id || v.version}
              className="version"
              icon={<Avatar name={who} size={18} />}
              title={title}
              meta={meta}
              aside={aside}
              onOpen={list[i + 1] ? () => setViewing(v.version) : undefined}
              openData={{ "data-version-diff-toggle": v.version }}
              actions={action}
              data-version={v.version}
            />
          );
        })}
      </ul>
    </section>
  );
}

type Row = { a: AdminEntry; label: string; type: string };
const labelOf = (a: AdminEntry) => {
  const e = store.get(a.id);
  if (e) return store.label(e);
  const d = a.draftData ?? a.publishedData ?? {};
  const t = store.model.collection(a.postTypeSlug).title;
  const v = t ? d[t] : undefined;
  return (typeof v === "string" && v) || a.displayLabel || a.slug;
};

/** Changes when an entry comes, goes or changes status (the assistant trashed or scheduled one): the lists load again. */
export const statuses = (s: Pick<typeof store, "entries">) => [...s.entries.values()].map((e) => `${e.id}:${e.status}`).join();

function NotLoaded({ why, onRetry }: { why: string; onRetry: () => void }) {
  return (
    <div data-list-error="">
      <Empty
        icon="warning"
        title="This list could not load"
        action={
          <Button kind="outline" icon="refresh" onClick={onRetry}>
            Try again
          </Button>
        }
      >
        {why}
      </Empty>
    </div>
  );
}

/** Entries Core will publish later, soonest first, with Cancel (back to a draft). */
export function ScheduledList() {
  const s = useStore();
  const [rows, setRows] = useState<Row[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const load = () =>
    Promise.all(
      s.schema.postTypes.map((p) =>
        content
          .page(p.slug, { status: "scheduled", limit: 100 })
          .then((r) => r.items.filter((a) => a.status === "scheduled").map((a) => ({ a, label: labelOf(a), type: p.singularName })))
          .catch(noneIfRefused),
      ),
    ).then(
      (all) => {
        setError(null);
        setRows(all.flat().sort((x, y) => (x.a.scheduledAt ?? "").localeCompare(y.a.scheduledAt ?? "")));
      },
      (err: unknown) => setError(errorText(err)),
    );
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.slug, s.schema, statuses(s)]);
  if (error) return <NotLoaded why={error} onRetry={() => void load()} />;
  if (!rows) return <Skeleton />;
  if (!rows.length) return <Empty icon="calendar" title="Nothing scheduled" />;
  const cancel = async (r: Row) => {
    setBusy(r.a.id);
    try {
      if (s.get(r.a.id)) await s.unpublish(r.a.id);
      else await content.unpublish(r.a.postTypeSlug, r.a.id, r.a.version);
      s.toast(`${r.label} is a draft again.`, "success");
      await load();
    } catch (err) {
      if (!quiet(err)) s.toast(errorText(err), "error");
    } finally {
      setBusy(null);
    }
  };
  return (
    <section className="chg-section" aria-labelledby="chg-scheduled-head">
      <h3 className="chg-head" id="chg-scheduled-head">
        <span>{`${rows.length} scheduled`}</span>
      </h3>
      <ul className="chg-list" data-scheduled={rows.length}>
        {rows.map((r) => (
          <ChangeRow
            key={r.a.id}
            icon={<Icon name="calendar" size={14} />}
            title={r.label}
            meta={r.type}
            aside={
              <span className="chg-status num">
                {when(r.a.scheduledAt)}
                {r.a.unpublishAt ? ` until ${when(r.a.unpublishAt)}` : ""}
              </span>
            }
            actions={
              s.allows("entries.publish", r.a.postTypeSlug) && (
                <RowAction icon="x" label={busy === r.a.id ? "Cancelling…" : `Cancel the schedule of ${r.label}`} disabled={busy !== null} onClick={() => void cancel(r)} data-schedule-cancel={r.a.id} />
              )
            }
            data-scheduled-entry={r.a.id}
          />
        ))}
      </ul>
    </section>
  );
}

/** Core's trash (and what was taken down): Restore, and Delete forever for owners and admins. */
export function TrashList() {
  const s = useStore();
  const [rows, setRows] = useState<(Row & { at?: string; state: "trashed" | "archived" })[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [doomed, setDoomed] = useState<Row | null>(null);
  const admin = s.user?.role === "owner" || s.user?.role === "admin";
  const load = () =>
    Promise.all(
      s.schema.postTypes
        .filter((p) => p.kind === "collection")
        .map((p) =>
          s
            .trashed(p.slug)
            .then((list) => list.map((t) => ({ a: t.raw, label: t.label, type: p.singularName, at: t.at, state: t.state })))
            .catch(noneIfRefused),
        ),
    ).then(
      (all) => {
        setError(null);
        setRows(all.flat().sort((x, y) => (y.at ?? "").localeCompare(x.at ?? "")));
      },
      (err: unknown) => setError(errorText(err)),
    );
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.slug, s.schema, statuses(s)]);
  if (error) return <NotLoaded why={error} onRetry={() => void load()} />;
  if (!rows) return <Skeleton />;
  if (!rows.length) return <Empty icon="trash" title="Trash is empty" />;
  const restore = async (r: Row) => {
    setBusy(r.a.id);
    try {
      await s.restoreTrashed(r.a);
      s.toast(`${r.label} is back, as a draft.`, "success");
      await load();
    } catch (err) {
      if (!quiet(err)) s.toast(errorText(err), "error");
    } finally {
      setBusy(null);
    }
  };
  return (
    <>
      <section className="chg-section" aria-labelledby="chg-trash-head">
        <h3 className="chg-head" id="chg-trash-head">
          <span>{`${rows.length} in Trash or taken down`}</span>
        </h3>
        <ul className="chg-list" data-trash={rows.length}>
          {rows.map((r) => {
            const pt = s.postType(r.a.postTypeSlug);
            return (
              <ChangeRow
                key={r.a.id}
                icon={<Icon name={r.state === "trashed" ? "trash" : "eye-off"} size={14} />}
                title={r.label}
                meta={r.type}
                aside={<span className="chg-status">{`${r.state === "trashed" ? "Trashed" : "Taken down"} ${when(r.at)}`.trim()}</span>}
                actions={
                  <>
                    {s.allows("entries.create", r.a.postTypeSlug) && <RowAction icon="undo" label={`Restore ${r.label}`} disabled={busy !== null} onClick={() => void restore(r)} data-trash-restore={r.a.id} />}
                    {admin && r.state === "trashed" && pt?.capabilities?.delete !== false && <RowAction icon="trash" label={`Delete ${r.label} forever`} disabled={busy !== null} onClick={() => setDoomed(r)} data-trash-purge={r.a.id} />}
                  </>
                }
                data-trash-entry={r.a.id}
              />
            );
          })}
        </ul>
      </section>
      {doomed && (
        <Confirm
          title={`Delete ${doomed.label} forever?`}
          action="Delete forever"
          onClose={() => setDoomed(null)}
          onConfirm={async () => {
            setBusy(doomed.a.id);
            try {
              await s.purge(doomed.a);
              s.toast(`${doomed.label} is deleted.`, "success");
              setDoomed(null);
              await load();
            } catch (err) {
              if (!quiet(err)) s.toast(errorText(err), "error");
            } finally {
              setBusy(null);
            }
          }}
        >
          Its versions go too. This cannot be undone.
        </Confirm>
      )}
    </>
  );
}
