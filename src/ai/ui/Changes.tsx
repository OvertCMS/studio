/**
 * The browser's Changes tab, in the grammar of the chat's Edited card: every unpublished change as
 * one quiet row (its icon, its name, its address muted, the words it adds and removes in green and
 * red). A row opens its own view, in place of the list: a unified diff of its fields, a − line for
 * what is live, a + line for the draft, the words that changed marked inside them. History,
 * Scheduled and Trash are quiet sub-tabs over the same rows (Lifecycle.tsx).
 */
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { entryDiff } from "../../lib/diff";
import { isObject } from "../../lib/patch";
import { store, useStore, type Entry, type PublishItem, type View } from "../../lib/store";
import { isWorkspaceAvailable, isWorkspaceForSite, useWorkspacePreview, refreshPreview } from "../../lib/workspace";
import type { Data } from "../../lib/types";
import { openPublish } from "../../shell/openPublish";
import { viewOf } from "../../shell/site";
import { Confirm } from "../../pages/settings/kit";
import { Button, Empty, cx } from "../../ui/controls";
import { Icon } from "../../ui/Icon";
import { LocaleTag } from "../../shell/LocaleTag";
import type { ChatRuntime } from "../runtime";
import { entryWords, type Words } from "../steps";
import { HistoryList, ScheduledList, TrashList } from "./Lifecycle";

// Words -----------------------------------------------------------------------------------------------

type Seg = { t: "same" | "del" | "add"; s: string };

/**
 * A word-level diff of two texts (longest common subsequence over words and spaces), for short
 * texts. A change reads as one struck run then one inserted run: spaces between changed words
 * belong to the change.
 */
export function wordDiff(a: string, b: string): Seg[] {
  const A = a.split(/(\s+)/).filter(Boolean);
  const B = b.split(/(\s+)/).filter(Boolean);
  if (A.length * B.length > 160000)
    return [
      { t: "del", s: a },
      { t: "add", s: b },
    ];
  const L = Array.from({ length: A.length + 1 }, () => new Uint16Array(B.length + 1));
  for (let i = A.length - 1; i >= 0; i--) for (let j = B.length - 1; j >= 0; j--) L[i]![j] = A[i] === B[j] ? L[i + 1]![j + 1]! + 1 : Math.max(L[i + 1]![j]!, L[i]![j + 1]!);
  const raw: Seg[] = [];
  let i = 0;
  let j = 0;
  while (i < A.length && j < B.length) {
    if (A[i] === B[j]) {
      raw.push({ t: "same", s: A[i]! });
      i++;
      j++;
    } else if (L[i + 1]![j]! >= L[i]![j + 1]!) raw.push({ t: "del", s: A[i++]! });
    else raw.push({ t: "add", s: B[j++]! });
  }
  while (i < A.length) raw.push({ t: "del", s: A[i++]! });
  while (j < B.length) raw.push({ t: "add", s: B[j++]! });
  const out: Seg[] = [];
  let del = "";
  let add = "";
  const flush = () => {
    if (del) out.push({ t: "del", s: del });
    if (add) out.push({ t: "add", s: add });
    del = add = "";
  };
  raw.forEach((g, k) => {
    if (g.t === "del") del += g.s;
    else if (g.t === "add") add += g.s;
    else if ((del || add) && /^\s+$/.test(g.s) && raw[k + 1] && raw[k + 1]!.t !== "same") {
      del += g.s;
      add += g.s;
    } else {
      flush();
      const last = out.at(-1);
      if (last?.t === "same") last.s += g.s;
      else out.push({ ...g });
    }
  });
  flush();
  return out;
}

/** "+4 −1": words added in green, removed in red; a zero side is left out. */
export function Counts({ words }: { words: Words }) {
  if (!words.added && !words.removed) return null;
  return (
    <span className="diff-counts" data-word-counts={`+${words.added} -${words.removed}`}>
      {words.added > 0 && <span className="diff-add">+{words.added}</span>}
      {words.removed > 0 && <span className="diff-del">−{words.removed}</span>}
    </span>
  );
}

// The unified diff ------------------------------------------------------------------------------------

/** One field's change: its name, what is live (or was before) and what the draft has (or had after). */
export type FieldLine = { key: string; label: string; before?: string; after?: string; words?: boolean };

function Side({ segs, side }: { segs: Seg[]; side: "del" | "add" }) {
  return <>{segs.filter((g) => g.t === "same" || g.t === side).map((g, i) => (g.t === "same" ? <span key={i}>{g.s}</span> : side === "del" ? <del key={i}>{g.s}</del> : <ins key={i}>{g.s}</ins>))}</>;
}

/**
 * Field by field, as a unified diff: the field's name, then − what it was and + what it is, in
 * mono, on faint red and green lines; inside them, the words that changed are marked.
 */
export function UnifiedDiff({
  lines,
  label,
  before = "Live",
  after = "Draft",
  ...data
}: { lines: FieldLine[]; label: string; before?: string; after?: string } & Record<`data-${string}`, string | number | undefined>) {
  return (
    <div className="udiff" role="list" aria-label={label} {...data}>
      {lines.map((l) => {
        const segs = l.words && l.before !== undefined && l.after !== undefined ? wordDiff(l.before, l.after) : null;
        return (
          <div key={l.key} className="udiff-hunk" role="listitem" data-diff-field={l.key}>
            <div className="udiff-field diff-field">{l.label}</div>
            {l.before !== undefined && (
              <div className="udiff-line del">
                <span className="udiff-sign" aria-hidden="true">
                  −
                </span>
                <span className="udiff-text">
                  <span className="sr-only">{before}: </span>
                  {segs ? <Side segs={segs} side="del" /> : <del className="all">{l.before}</del>}
                </span>
              </div>
            )}
            {l.after !== undefined && (
              <div className="udiff-line add">
                <span className="udiff-sign" aria-hidden="true">
                  +
                </span>
                <span className="udiff-text">
                  <span className="sr-only">{after}: </span>
                  {segs ? <Side segs={segs} side="add" /> : <ins className="all">{l.after}</ins>}
                </span>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

// One row ---------------------------------------------------------------------------------------------

/**
 * A row: a button that opens its view (its icon, its name, its address and its counts, a chevron at
 * the end), with its quiet actions beside it, shown on hover and on focus.
 */
export function ChangeRow({
  icon,
  title,
  meta,
  aside,
  onOpen,
  openData,
  actions,
  className,
  ...data
}: {
  icon: ReactNode;
  title: ReactNode;
  meta?: ReactNode;
  aside?: ReactNode;
  onOpen?: () => void;
  /** data-* attributes for the button that opens the row. */
  openData?: Record<`data-${string}`, string | number | undefined>;
  actions?: ReactNode;
  className?: string;
} & Record<`data-${string}`, string | number | undefined>) {
  const inner = (
    <>
      <span className="chg-icon">{icon}</span>
      <span className="chg-title">{title}</span>
      {meta && <span className="chg-meta">{meta}</span>}
      <span className="chg-fill" />
      {aside}
    </>
  );
  return (
    <li className={cx("chg", className)} {...data}>
      <div className="chg-row">
        {onOpen ? (
          <button type="button" className="chg-open" onClick={onOpen} data-change-toggle="" {...openData}>
            {inner}
            <Icon name="chevron-right" size={14} className="chg-chev" />
          </button>
        ) : (
          <div className="chg-open">
            {inner}
            <span className="chg-chev" aria-hidden="true" />
          </div>
        )}
        {/* Always there, so every row's counts and chevron line up whether it has actions or not. */}
        <span className="chg-actions">{actions}</span>
      </div>
    </li>
  );
}

/** What a row opened, in place of the list: its name and actions, then what changed. */
export function ChangeDetail({
  title,
  meta,
  aside,
  actions,
  children,
  ...data
}: { title: ReactNode; meta?: ReactNode; aside?: ReactNode; actions?: ReactNode; children: ReactNode } & Record<`data-${string}`, string | number | undefined>) {
  return (
    <section className="chg-detail" {...data}>
      <div className="chg-detail-head">
        <h3>{title}</h3>
        {meta && <span className="chg-meta">{meta}</span>}
        <span className="chg-fill" />
        {aside}
        {actions && <span className="chg-detail-actions">{actions}</span>}
      </div>
      {children}
    </section>
  );
}

/** Back from what a row opened to the list. It takes the focus the row had. */
export function BackToList({ label, onBack }: { label: string; onBack: () => void }) {
  return (
    <div>
      <button type="button" className="btn btn-ghost btn-md chg-back" onClick={onBack} autoFocus data-change-back="">
        <Icon name="chevron-left" size={16} />
        {label}
      </button>
    </div>
  );
}

/** A small quiet icon button for a row's action, named by its tooltip. */
export function RowAction({
  icon,
  label,
  onClick,
  disabled,
  ...data
}: { icon: string; label: string; onClick: () => void; disabled?: boolean } & Record<`data-${string}`, string | number | undefined>) {
  return (
    <button type="button" className="btn btn-quiet btn-sm btn-icon" aria-label={label} data-tip={label} onClick={onClick} disabled={disabled} {...data}>
      <Icon name={icon} size={14} />
    </button>
  );
}

// Drafts ----------------------------------------------------------------------------------------------

/** The raw value at a FieldChange key ("blocks.0.heading"), for a fuller diff than its summary. */
function at(data: Data | null | undefined, key: string): unknown {
  let v: unknown = data ?? undefined;
  for (const part of key.split(".")) {
    if (Array.isArray(v)) v = v[Number(part)];
    else if (isObject(v)) v = v[part];
    else return undefined;
  }
  return v;
}

const strip = (html: string) =>
  html
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
const plain = (v: unknown) => (typeof v === "string" ? strip(v.replace(/[*_`#>]/g, "")) : undefined);
const none = (v: string | undefined) => v === undefined || v === "" || v === "—";

function revert(e: Entry, kind: PublishItem["kind"]) {
  if (kind === "deleted") {
    store.restoreLocal(e.id);
  } else if (!e.published) {
    store.remove([e.id], `Remove ${store.label(e)}`);
  } else {
    store.edit(`Revert ${store.label(e)}`, [{ id: e.id, data: structuredClone(e.published), slug: e.publishedSlug ?? e.slug }]);
  }
  if (isWorkspaceAvailable()) {
    void store
      .flush()
      .catch(() => false)
      .finally(() => {
        void refreshPreview();
      });
  }
}

/** An entry's draft against what is live: field by field, words marked. */
function linesOf(e: Entry, kind: PublishItem["kind"]): FieldLine[] {
  return entryDiff(e).map((c) => {
    const before = c.key === "__slug" ? e.publishedSlug : plain(at(e.published, c.key));
    const after = c.key === "__slug" ? e.slug : plain(at(e.data, c.key));
    if (kind === "changed" && before !== undefined && after !== undefined) return { key: c.key, label: c.label, before, after, words: true };
    return { key: c.key, label: c.label, before: kind === "new" || none(c.before) ? undefined : c.before, after: none(c.after) ? undefined : c.after };
  });
}

const canvasView = (e: Entry): View | null => (store.pathOf(e) ? viewOf(store, e) : null);
const KIND: Record<"new" | "deleted", string> = { new: "New", deleted: "Deleted" };

/** A draft's address and how it stands: the same on its row and at the head of its view. */
function draftParts({ entry: e, kind, takenDown }: PublishItem) {
  const path = store.pathOf(e);
  return {
    title: (
      <>
        {store.label(e)}
        <LocaleTag entry={e} />
      </>
    ),
    meta: path ? <span className="mono">{path}</span> : store.postType(e.postType)?.singularName,
    status: kind === "changed" ? null : <span className="chg-status">{takenDown ? "Taken down" : KIND[kind]}</span>,
  };
}

function DraftActions({ item: { entry: e, kind }, onShow, onRevert }: { item: PublishItem; onShow: (v: View) => void; onRevert: () => void }) {
  const s = useStore();
  const name = s.label(e);
  const view = canvasView(e);
  return (
    <>
      {view && <RowAction icon="eye" label={`Show ${name} on the canvas`} onClick={() => onShow(view)} data-change-show={e.id} />}
      {s.canEdit(e) && <RowAction icon="undo" label={kind === "deleted" ? `Restore ${name}` : kind === "new" ? `Discard ${name}` : `Revert ${name} to what is live`} onClick={onRevert} data-revert={e.id} />}
    </>
  );
}

const wordsOf = ({ entry: e, kind }: PublishItem) => entryWords(kind === "new" ? null : { data: e.published ?? {} }, kind === "deleted" ? null : { data: e.data });

function DraftRow({ item, onOpen, ...rest }: { item: PublishItem; onOpen: () => void; onShow: (v: View) => void; onRevert: () => void }) {
  const { entry: e, kind } = item;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const words = useMemo(() => wordsOf(item), [e.data, e.published, kind]);
  const { title, meta, status } = draftParts(item);
  const page = e.postType === store.model.pages?.postType;
  return (
    <ChangeRow
      icon={<Icon name={kind === "deleted" ? "trash" : page ? "pages" : "file"} size={14} />}
      title={title}
      meta={meta}
      aside={
        <>
          {status}
          <Counts words={words} />
        </>
      }
      onOpen={onOpen}
      actions={<DraftActions item={item} {...rest} />}
      data-diff-entry={e.id}
      data-change-kind={kind}
    />
  );
}

function DraftDetail({ item, ...rest }: { item: PublishItem; onShow: (v: View) => void; onRevert: () => void }) {
  const { entry: e, kind } = item;
  const { title, meta, status } = draftParts(item);
  const lines = kind === "deleted" ? [] : linesOf(e, kind);
  return (
    <ChangeDetail title={title} meta={meta} aside={status} actions={<DraftActions item={item} {...rest} />} data-diff-entry={e.id} data-change-kind={kind}>
      {kind === "deleted" ? (
        <p className="chg-note change-note">Comes off the site when published.</p>
      ) : lines.length === 0 ? (
        <p className="chg-note change-note">Only its order or hidden details changed.</p>
      ) : (
        <UnifiedDiff lines={lines} label={`Changes to ${store.label(e)}`} />
      )}
    </ChangeDetail>
  );
}

/** The row of the site's own code, which has no entry. */
const SITE_CODE = "site-code";

type ChangesList = "drafts" | "history" | "scheduled" | "trash";

/** The entries the chat's View changes asked for, when it is what brought this tab up. */
function focusedIds(rt: ChatRuntime | null): string[] {
  const tab = rt?.focus ? rt.thread.tabs.find((t) => t.id === rt.focus!.id) : undefined;
  return tab?.kind === "diff" ? tab.entryIds : [];
}

/**
 * Drafts (every unpublished change against what is live), then History (the open page's
 * versions), Scheduled and Trash as quiet sub-tabs; Undo changes at the right.
 */
export function ChangesView({ rt, onShow, entryId }: { rt: ChatRuntime | null; onShow: (v: View) => void; entryId: string | null }) {
  const s = useStore();
  const wsPreview = useWorkspacePreview();
  const items = s.pending;
  const matchesSite = isWorkspaceForSite(wsPreview, s.slug);
  const hasCodeChanges = isWorkspaceAvailable() && matchesSite && wsPreview.hasUnpublishedCode;
  const totalDraftCount = items.length + (hasCodeChanges ? 1 : 0);
  const [list, setList] = useState<ChangesList>("drafts");
  // Opened in place of the list: a row, or every entry View changes pointed at.
  const [viewing, setViewing] = useState<string[]>(() => focusedIds(rt));
  const [reverting, setReverting] = useState<PublishItem | null>(null);
  const seq = rt?.focus?.seq ?? 0;
  useEffect(() => {
    const ids = focusedIds(rt);
    if (ids.length) {
      setList("drafts");
      setViewing(ids);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seq]);
  const e = entryId ? s.get(entryId) : undefined;
  const total = useMemo(
    () =>
      items.reduce<Words>(
        (n, i) => {
          const w = wordsOf(i);
          return { added: n.added + w.added, removed: n.removed + w.removed };
        },
        { added: 0, removed: 0 },
      ),
    [items],
  );
  const lists: { id: ChangesList; label: string; n?: number }[] = [
    { id: "drafts", label: "Drafts", n: totalDraftCount || undefined },
    { id: "history", label: e ? `History of ${s.label(e)}` : "History" },
    { id: "scheduled", label: "Scheduled" },
    { id: "trash", label: "Trash" },
  ];
  const shown = items.filter((i) => viewing.includes(i.entry.id));
  const codeShown = hasCodeChanges && viewing.includes(SITE_CODE);
  const back = () => {
    const from = viewing[0];
    setViewing([]);
    requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-changes] [data-diff-entry="${CSS.escape(from ?? "")}"] [data-change-toggle]`)?.focus());
  };
  // Restoring what was deleted loses nothing; the others drop work, so they ask.
  const askRevert = (i: PublishItem) => (i.kind === "deleted" ? revert(i.entry, i.kind) : setReverting(i));
  const codeActions = (
    <>
      <RowAction icon="eye" label="Show the site on the canvas" onClick={() => onShow({ kind: "route", path: "/" })} data-change-show={SITE_CODE} />
      {s.allows("entries.publish") && <RowAction icon="upload" label="Review and publish" onClick={openPublish} data-change-publish={SITE_CODE} />}
    </>
  );
  const files = wsPreview.changedFiles;
  const fileCount = files.length ? `${files.length} ${files.length === 1 ? "file" : "files"}` : undefined;
  return (
    <div className="browser-scroll" data-changes="" data-changes-list={list}>
      <div className="changes">
        <div className="changes-bar">
          <div className="changes-tabs" role="tablist" aria-label="Changes">
            {lists.map((l) => (
              <button key={l.id} type="button" role="tab" aria-selected={list === l.id} className={cx(list === l.id && "on")} onClick={() => {
                  setList(l.id);
                  setViewing([]);
                }} data-changes-tab={l.id}>
                {l.label}
                {l.n !== undefined && <span className="changes-tab-n num">{l.n}</span>}
              </button>
            ))}
          </div>
          <span className="fill" />
          {rt && list === "drafts" && (
            <Button kind="outline" icon="undo" disabled={!rt.canUndo} onClick={() => void rt.undoLastTurn()} data-tip="Undo every change of the last AI turn" data-changes-undo="">
              Undo changes
            </Button>
          )}
        </div>
        {list === "drafts" &&
          (totalDraftCount === 0 ? (
            <Empty icon="check" title="Everything is live" />
          ) : shown.length > 0 || codeShown ? (
            <>
              <BackToList label="All changes" onBack={back} />
              {codeShown && (
                <ChangeDetail title="Site design" meta={fileCount} actions={codeActions} data-diff-entry={SITE_CODE} data-change-kind="changed">
                  {files.length > 0 ? (
                    <ul className="chg-files">
                      {files.map((path) => (
                        <li key={path} className="mono">
                          {path}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="chg-note change-note">The design changed since the site was last published.</p>
                  )}
                </ChangeDetail>
              )}
              {shown.map((i) => (
                <DraftDetail key={i.entry.id} item={i} onShow={onShow} onRevert={() => askRevert(i)} />
              ))}
            </>
          ) : (
            <section className="chg-section" aria-labelledby="chg-drafts-head">
              <h3 className="chg-head" id="chg-drafts-head">
                <span className="changes-count">{`${totalDraftCount} unpublished ${totalDraftCount === 1 ? "change" : "changes"}`}</span>
                <Counts words={total} />
              </h3>
              <ul className="chg-list">
                {hasCodeChanges && (
                  <ChangeRow icon={<Icon name="layers" size={14} />} title="Site design" meta={fileCount} onOpen={() => setViewing([SITE_CODE])} actions={codeActions} data-diff-entry={SITE_CODE} data-change-kind="changed" />
                )}
                {items.map((i) => (
                  <DraftRow key={i.entry.id} item={i} onOpen={() => setViewing([i.entry.id])} onShow={onShow} onRevert={() => askRevert(i)} />
                ))}
              </ul>
            </section>
          ))}
        {list === "history" && <HistoryList entryId={entryId} />}
        {list === "scheduled" && <ScheduledList />}
        {list === "trash" && <TrashList />}
      </div>
      {reverting && (
        <Confirm
          title={reverting.kind === "new" ? `Discard ${s.label(reverting.entry)}?` : `Revert ${s.label(reverting.entry)}?`}
          action={reverting.kind === "new" ? "Discard draft" : "Revert to live"}
          onClose={() => setReverting(null)}
          onConfirm={() => {
            revert(reverting.entry, reverting.kind);
            setReverting(null);
          }}
        >
          {reverting.kind === "new" ? "It was never published, so the whole draft is removed." : "Your unpublished changes to it are removed. What is live stays."}
        </Confirm>
      )}
    </div>
  );
}
