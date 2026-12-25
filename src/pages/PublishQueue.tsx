/**
 * The publish queue of the Publish dialog (shell/Publish.tsx): every staged change
 * (new, changed, deleted) with what changed in it, chosen one by one or all at once; checks
 * before publishing (images without alt text, errors Core reported); redirects offered for
 * addresses that move; now, or later for pages not yet live (Core schedules only those); a time
 * to take them down again; a change note kept with the version; and what happened afterwards.
 */
import { Suspense, lazy, useEffect, useMemo, useRef, useState } from "react";
import { isLocalCore } from "../desktop/desktop";
import { sites as sitesApi } from "../lib/api";
import { entryDiff } from "../lib/diff";
import { publishedPathOf } from "../lib/routes";
import { useStore, type Entry, type PublishItem, type PublishResult } from "../lib/store";
import { isWorkspaceAvailable, useWorkspacePreview, workspaceApi } from "../lib/workspace";
import { Badge, Button, MenuButton, cx } from "../ui/controls";
import { dateTimeLabel, inAnHourIn, localZone, parseInstant, validZone } from "../ui/dates";
import { Icon } from "../ui/Icon";
import { LocaleTag } from "../shell/LocaleTag";
import "../styles/pages.css";

export const KIND_LABEL = { new: "New", changed: "Changed", deleted: "Deleted" } as const;

// The calendar loads with the publish options, not with Studio.
const loadPicker = () => import("../ui/DatePicker");
const DateTimePicker = lazy(() => loadPicker().then((m) => ({ default: m.DateTimePicker })));

/** Uploaded images without alt text: Core refuses to publish them, so say so before trying. */
export function imagesWithoutAlt(value: unknown, isImage: (id: string) => boolean): number {
  if (Array.isArray(value)) return value.reduce<number>((n, v) => n + imagesWithoutAlt(v, isImage), 0);
  if (!value || typeof value !== "object") return 0;
  const v = value as Record<string, unknown>;
  if (typeof v.assetId === "string") return isImage(v.assetId) && !(typeof v.alt === "string" && v.alt.trim()) ? 1 : 0;
  return Object.values(v).reduce<number>((n, child) => n + imagesWithoutAlt(child, isImage), 0);
}

/** The site's time zone, which scheduled times are chosen in; else this computer's. */
export function siteZone(zone: string | undefined | null): string {
  return validZone(zone) ? zone : localZone();
}

/** "Later"'s first suggestion, as ISO: the next whole hour at least an hour away on the site's clock. */
export function inAnHour(zone = localZone()): string {
  return inAnHourIn(zone);
}

/** The take-down time's first suggestion, as ISO: a day after `from` (ISO), else after now, on a quarter hour. */
export function inADay(from?: string): string {
  const base = parseInstant(from) ?? Date.now();
  const quarter = 15 * 60 * 1000;
  return new Date(Math.ceil((base + 24 * 60 * 60 * 1000) / quarter) * quarter).toISOString();
}

export type QueueResult = PublishResult & { scheduled?: number; unpublished?: number; at?: string; codePublished?: boolean; codeError?: string };

/**
 * Chooses what is newly offered: a change starts chosen, a page that was taken down does not, also
 * when that happened while the queue is open. `seen` keeps what the person chose since.
 */
export function offer(chosen: ReadonlySet<string>, seen: Map<string, boolean>, items: readonly PublishItem[]): Set<string> {
  const next = new Set(chosen);
  // Gone from the list, it may be live again: taken down once more, it starts unticked.
  for (const [id, down] of seen) if (down && !items.some((i) => i.entry.id === id)) seen.delete(id);
  for (const { entry, takenDown = false } of items) {
    if (seen.get(entry.id) === takenDown) continue;
    seen.set(entry.id, takenDown);
    if (takenDown) next.delete(entry.id);
    else next.add(entry.id);
  }
  return next;
}

/** The queue's state: what is chosen, when, the redirects offered, and publishing it. */
export function usePublishQueue(active: boolean) {
  const s = useStore();
  const wsPreview = useWorkspacePreview();
  const items = s.pending;
  const hasCodeChanges = isWorkspaceAvailable() && wsPreview.hasUnpublishedCode;
  const [includeCode, setIncludeCode] = useState(true);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<QueueResult | null>(null);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [when, setWhen] = useState<"now" | "later">("now");
  const zone = siteZone(s.site?.timezone);
  // When to publish and when to take down, as ISO instants (chosen on the site's clock).
  const [at, setAt] = useState(() => inAnHour(zone));
  // A time to take the pages down again ("" for never), and a note kept with each version.
  const [until, setUntil] = useState("");
  const [note, setNote] = useState("");
  const [redirects, setRedirects] = useState<Set<string>>(new Set());
  const ids = items.map((i) => `${i.entry.id}${i.takenDown ? " down" : ""}`).join(",");
  const ready = s.ready;
  // Changes already offered: new ones start chosen, ones you unticked stay unticked.
  const [seen] = useState(() => new Map<string, boolean>());
  const seeded = useRef(false);
  const moved = useMemo(
    () =>
      items.flatMap(({ entry, kind }) => {
        if (kind !== "changed") return [];
        const from = publishedPathOf(s, entry);
        const to = s.pathOf(entry);
        return from && to && from !== to && from !== "/" ? [{ id: entry.id, from, to }] : [];
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ids, s.getTick()],
  );
  // Every change but a page taken down starts chosen; redirects are offered for every moved address. Waits for the
  // site to load, so a queue opened on a fresh page does not start from an empty list.
  useEffect(() => {
    if (!active) {
      seeded.current = false;
      return;
    }
    if (!ready || seeded.current) return;
    seeded.current = true;
    // What the last run said belongs to it, also when it ended after the dialog closed.
    setResult(null);
    seen.clear();
    setChosen(offer(new Set(), seen, items));
    setIncludeCode(true);
    setRedirects(new Set(moved.map((m) => m.id)));
    setWhen("now");
    setAt(inAnHour(zone));
    setUntil("");
    setNote("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, ready]);
  // New changes while the page is open start chosen too. Nothing is dropped from the set when a
  // change leaves the list for a moment (a reload): `selected` only counts what is listed.
  useEffect(() => {
    if (!active || !ready || !seeded.current) return;
    const before = new Map(seen);
    setChosen((cur) => offer(cur, new Map(before), items));
    offer(new Set(), seen, items);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ids]);
  const isImage = (id: string) => Boolean(s.assets.find((a) => a.id === id)?.mimeType.startsWith("image/"));
  const selected = items.filter((i) => chosen.has(i.entry.id));
  // "All" is every change; a page that was taken down is chosen on its own.
  const changes = items.filter((i) => !i.takenDown);
  const all = changes.length > 0 || hasCodeChanges ? changes.every((i) => chosen.has(i.entry.id)) && (!hasCodeChanges || includeCode) : null;
  const toggle = (id: string) => {
    const next = new Set(chosen);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setChosen(next);
  };
  const toggleCode = () => setIncludeCode((v) => !v);
  const toggleAll = () => {
    setChosen(all ? new Set() : new Set([...chosen, ...changes.map((i) => i.entry.id)]));
    if (hasCodeChanges) setIncludeCode(!all);
  };
  const toggleRedirect = (id: string) => {
    const next = new Set(redirects);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setRedirects(next);
  };
  const problem = (item: PublishItem) => s.errors.get(item.entry.id)?.message ?? (item.kind !== "deleted" && imagesWithoutAlt(item.entry.data, isImage) > 0 ? "An image needs alt text" : null);
  // Core schedules drafts only: a page that is live publishes its changes now.
  const laterable = selected.filter((i) => i.kind !== "deleted" && i.entry.status !== "published");
  const schedulable = laterable.length > 0;
  const untilIso = (): string | null | undefined => {
    if (!until) return undefined;
    const t = parseInstant(until);
    return t === null ? null : new Date(t).toISOString();
  };
  const unpublishable = selected.filter((i) => i.kind === "changed" && s.can("entry:publish", i.entry.postType));

  const publish = async () => {
    setBusy(true);
    try {
      const down = untilIso();
      if (down === null || (down && new Date(down).getTime() < Date.now() + 30_000)) {
        s.toast("Choose a take-down time in the future.", "error");
        return;
      }
      if (when === "later" && schedulable) {
        const date = new Date(at);
        if (Number.isNaN(date.getTime()) || date.getTime() < Date.now() + 30_000) {
          s.toast("Choose a time in the future.", "error");
          return;
        }
        if (down && new Date(down) <= date) {
          s.toast("Take it down after it goes live.", "error");
          return;
        }
        const r = await s.schedule(
          laterable.map((i) => i.entry.id),
          date.toISOString(),
          down,
          note,
        );
        setResult({ published: [], deleted: [], failed: r.failed, scheduled: r.done.length, at: date.toISOString() });
        return;
      }
      let r: QueueResult = { published: [], deleted: [], failed: [] };
      if (selected.length > 0) {
        r = await s.publish(new Set(selected.map((i) => i.entry.id)), { unpublishAt: down, commitMessage: note });
        // Redirects for moved addresses, once the new address is live.
        const live = new Set(r.published.map((e) => e.id));
        for (const m of moved) {
          if (!redirects.has(m.id) || !live.has(m.id)) continue;
          try {
            await sitesApi.addRedirect({ fromPath: m.from, toPath: m.to, statusCode: 301 });
          } catch (err) {
            s.toast(`Redirect from ${m.from}: ${err instanceof Error ? err.message : "not created"}`, "error");
          }
        }
      }
      const shouldBuildLive = isWorkspaceAvailable() && r.failed.length === 0 && ((selected.length > 0) || (hasCodeChanges && includeCode));
      if (shouldBuildLive) {
        try {
          const buildRes = await workspaceApi.build("publish", { forceRebuild: selected.length > 0 });
          if (buildRes.ok) {
            r = { ...r, codePublished: hasCodeChanges && includeCode };
          } else {
            r = { ...r, codeError: buildRes.error || buildRes.output || "Could not build the live site." };
          }
        } catch (err) {
          r = { ...r, codeError: err instanceof Error ? err.message : "Could not build the live site." };
        }
      }
      setResult(r);
      if (r.failed.length === 0 && !r.codeError) {
        const liveUrl = wsPreview.liveUrl || s.site?.baseUrl;
        if (isLocalCore()) s.toast("Published on this computer. It is not online yet.", "success");
        else s.toast("Published.", "success", liveUrl ? { href: { label: "View site", url: liveUrl } } : {});
      } else if (r.codeError) {
        s.toast(r.codeError, "error");
      }
    } finally {
      setBusy(false);
    }
  };

  /** Takes the chosen published entries off the site; their drafts stay. */
  const unpublish = async () => {
    setBusy(true);
    const failed: PublishResult["failed"] = [];
    let done = 0;
    try {
      for (const i of unpublishable) {
        try {
          await s.unpublish(i.entry.id);
          done++;
        } catch (err) {
          failed.push({ entry: i.entry, message: err instanceof Error ? err.message : String(err) });
        }
      }
      setResult({ published: [], deleted: [], failed, unpublished: done });
      if (failed.length === 0 && done > 0 && isWorkspaceAvailable()) {
        void workspaceApi.build("publish", { forceRebuild: true }).catch(() => undefined);
      }
    } finally {
      setBusy(false);
    }
  };

  return { items, selected, chosen, all, toggle, toggleAll, hasCodeChanges, includeCode, toggleCode, when: schedulable ? when : "now", setWhen, zone, at, setAt, until, setUntil, note, setNote, moved, redirects, toggleRedirect, problem, schedulable, laterable, unpublishable, busy, result, setResult, publish, unpublish };
}
export type Queue = ReturnType<typeof usePublishQueue>;

// What changed in an entry: lib/diff.ts -------------------------------------------------------

export { entryDiff, type FieldChange } from "../lib/diff";

function Diff({ entry }: { entry: Entry }) {
  const changes = entryDiff(entry);
  if (changes.length === 0) return <p className="muted small diff-none">Only its order or hidden details changed.</p>;
  return (
    <table className="htable diff-table" data-diff={entry.id}>
      <tbody>
        {changes.map((c) => (
          <tr key={c.key}>
            <th scope="row">{c.label}</th>
            <td className="diff-before">{c.before}</td>
            <td className="diff-arrow" aria-hidden="true">
              <Icon name="chevron" size={12} />
            </td>
            <td className="diff-after">{c.after}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

// The list -------------------------------------------------------------------------------------

/**
 * The staged changes, with a checkbox each; `diff` lets each row open what changed (open from the
 * start when there are three or fewer); `onOpen` shows an entry.
 */
export function QueueList({ q, onOpen, diff = false }: { q: Queue; onOpen?: (e: Entry) => void; diff?: boolean }) {
  const s = useStore();
  const [open, setOpen] = useState<Set<string>>(() => new Set(diff && q.items.length <= 3 ? q.items.filter((i) => i.kind !== "deleted").map((i) => i.entry.id) : []));
  return (
    <ul className={cx("publish-list", diff && "with-diff")} data-publish-list>
      {q.items.map((item) => {
        const { entry, kind } = item;
        const fix = q.problem(item);
        const expanded = open.has(entry.id);
        return (
          <li key={entry.id} className={cx("publish-row", !q.chosen.has(entry.id) && "unchosen", expanded && "expanded")}>
            <div className="publish-line">
              <input type="checkbox" checked={q.chosen.has(entry.id)} onChange={() => q.toggle(entry.id)} aria-label={`Publish ${s.label(entry)}${item.takenDown ? " again" : ""}`} data-publish-pick={entry.id} />
              <Badge tone={kind === "deleted" ? "danger" : kind === "new" ? "draft" : "changed"}>{item.takenDown ? "Taken down" : KIND_LABEL[kind]}</Badge>
              {diff && kind !== "deleted" ? (
                <button
                  type="button"
                  className="publish-name publish-toggle"
                  aria-expanded={expanded}
                  onClick={() => {
                    const next = new Set(open);
                    if (expanded) next.delete(entry.id);
                    else next.add(entry.id);
                    setOpen(next);
                  }}
                  data-publish-diff={entry.id}
                >
                  <Icon name="chevron" size={12} className="publish-chevron" />
                  {s.label(entry)}<LocaleTag entry={entry} /> <small>{s.postType(entry.postType)?.singularName}</small>
                </button>
              ) : (
                <span className="publish-name">
                  {s.label(entry)}<LocaleTag entry={entry} /> <small>{s.postType(entry.postType)?.singularName}</small>
                </span>
              )}
              {fix && (
                <>
                  <span className="publish-msg">{fix}</span>
                  {onOpen && (
                    <Button size="sm" kind="outline" onClick={() => onOpen(entry)}>
                      Fix
                    </Button>
                  )}
                </>
              )}
              {kind === "changed" && s.can("entry:publish", entry.postType) && (
                <MenuButton
                  title="More"
                  items={[
                    ...(onOpen ? [{ label: "Open", icon: "external", onSelect: () => onOpen(entry) }] : []),
                    {
                      label: "Take it off the site",
                      icon: "eye-off",
                      danger: true,
                      onSelect: () =>
                        void s.unpublish(entry.id).then(
                          () => s.toast(`${s.label(entry)} is off the site. Its draft stays.`, "info"),
                          (err: unknown) => s.toast(err instanceof Error ? err.message : "Could not unpublish.", "error"),
                        ),
                    },
                  ]}
                />
              )}
            </div>
            {expanded && <Diff entry={entry} />}
          </li>
        );
      })}
    </ul>
  );
}

/** All or some; the redirects offered; now or later (`schedule`). */
export function QueueOptions({ q, select = true, schedule = true }: { q: Queue; select?: boolean; schedule?: boolean }) {
  // Core wants scheduled times at least 30 seconds ahead.
  const soon = new Date(Date.now() + 60_000).toISOString();
  useEffect(() => {
    if (schedule) void loadPicker();
  }, [schedule]);
  return (
    <>
      {select && q.all !== null && (
        <div className="publish-select">
          <label className="check-line">
            <input
              type="checkbox"
              checked={q.all}
              ref={(el) => {
                if (el) el.indeterminate = !q.all && q.selected.length > 0;
              }}
              onChange={q.toggleAll}
              data-publish-all
            />
            <span>{q.all ? "All changes" : `${q.selected.length} chosen`}</span>
          </label>
        </div>
      )}
      {q.moved.length > 0 && q.when === "now" && (
        <div className="publish-redirects">
          <p className="field-label">Addresses that change</p>
          {q.moved.map((m) => (
            <label key={m.id} className="check-line">
              <input type="checkbox" checked={q.redirects.has(m.id)} onChange={() => q.toggleRedirect(m.id)} data-redirect-offer={m.id} />
              <span>
                Send <code>{m.from}</code> on to <code>{m.to}</code>
              </span>
            </label>
          ))}
        </div>
      )}
      {schedule && (
        <div className="publish-options">
          <div className="publish-opt">
            <span className="publish-opt-label">When</span>
            <div className="publish-when" role="radiogroup" aria-label="When">
              <label className="check-line">
                <input type="radio" name="when" checked={q.when === "now"} onChange={() => q.setWhen("now")} />
                <span>Now</span>
              </label>
              <label className={cx("check-line", !q.schedulable && "disabled")} data-tip={q.schedulable ? undefined : "Live pages publish their changes now"}>
                <input type="radio" name="when" checked={q.when === "later"} disabled={!q.schedulable} onChange={() => q.setWhen("later")} data-schedule />
                <span>Later</span>
              </label>
              {q.when === "later" && (
                <Suspense fallback={<span className="select-trigger select-field date-trigger unset" />}>
                  <DateTimePicker value={q.at} onChange={q.setAt} timeZone={q.zone} min={soon} label="Publish at" data-schedule-at="" />
                </Suspense>
              )}
            </div>
          </div>
          <div className="publish-opt">
            <label className="check-line">
              <input type="checkbox" checked={Boolean(q.until)} onChange={(e) => q.setUntil(e.target.checked ? inADay(q.when === "later" ? q.at : undefined) : "")} data-takedown />
              <span>Take down at</span>
            </label>
            {q.until && (
              <Suspense fallback={<span className="select-trigger select-field date-trigger unset" />}>
                <DateTimePicker value={q.until} onChange={q.setUntil} timeZone={q.zone} min={q.when === "later" ? q.at : soon} label="Take down at" data-takedown-at="" />
              </Suspense>
            )}
          </div>
          <div className="publish-opt">
            <label className="publish-opt-label" htmlFor="publish-note">
              Note
            </label>
            <input id="publish-note" className="input" value={q.note} maxLength={500} placeholder="What changed, for the history (optional)" onChange={(e) => q.setNote(e.target.value)} data-publish-note />
          </div>
          {q.when === "later" && q.laterable.length < q.selected.length && (
            <p className="muted small" data-schedule-skip="">
              {q.selected.length - q.laterable.length} {q.selected.length - q.laterable.length === 1 ? "change is" : "changes are"} to live pages or deletions: those publish now only, so they wait here.
            </p>
          )}
        </div>
      )}
    </>
  );
}

export function publishLabel(q: Queue): string {
  if (q.busy) return q.when === "later" ? "Scheduling…" : "Publishing…";
  if (q.when === "later") return `Schedule ${q.laterable.length} ${q.laterable.length === 1 ? "change" : "changes"}`;
  const n = q.items.length;
  return `Publish ${q.all ? "" : `${q.selected.length} of `}${n} ${n === 1 ? "change" : "changes"}`;
}

/** What publishing did. */
export function QueueResultView({ result, onOpen }: { result: QueueResult; onOpen?: (e: Entry) => void }) {
  const s = useStore();
  const ok = result.failed.length === 0 && !result.codeError;
  const count = result.published.length + result.deleted.length;
  const building = s.canvas.capabilities.buildInfo;
  const here = isLocalCore();
  const done = [count > 0 && `${count} ${count === 1 ? "content change" : "content changes"}`, result.codePublished && "your site design changes"].filter(Boolean).join(" and ");
  const text =
    result.codeError
      ? `Site build failed: ${result.codeError}`
      : result.scheduled !== undefined
        ? `${result.scheduled} ${result.scheduled === 1 ? "change goes" : "changes go"} live on ${dateTimeLabel(Date.parse(result.at!), siteZone(s.site?.timezone))}.`
        : result.unpublished !== undefined
          ? `${result.unpublished} ${result.unpublished === 1 ? "entry is" : "entries are"} off the site. Their drafts stay.`
          : here
            ? `${done ? `Published on this computer: ${done}. ` : ""}Nothing went online. To update your live site, use Publish at the top of the window.`
          : count === 0 && result.codePublished
            ? "Site design changes are live."
            : result.codePublished
              ? `${count} ${count === 1 ? "content change" : "content changes"} and your site design changes are live.`
              : `${count} ${count === 1 ? "change is" : "changes are"} live in OvertCMS.${building ? "" : " The site shows them after its next build."}`;
  return (
    <>
      <div className="publish-done" data-publish-result={ok ? "ok" : "failed"}>
        <span className={ok ? "done-mark" : "done-mark warn"}>
          <Icon name={ok ? (result.scheduled !== undefined ? "clock" : "check") : "warning"} size={18} />
        </span>
        <p>{text}</p>
      </div>
      {result.failed.length > 0 && (
        <ul className="publish-list">
          {result.failed.map(({ entry, message, issues }) => (
            <li key={entry.id} className="publish-row failed">
              <div className="publish-line">
                <span className="publish-name">
                  {s.label(entry)}<LocaleTag entry={entry} /> <small>{s.postType(entry.postType)?.singularName}</small>
                </span>
                <span className="publish-msg">{issues?.length ? issues.map((i) => `${i.label ?? i.field}: ${i.message}`).join(" ") : message}</span>
                {onOpen && (
                  <Button size="sm" kind="outline" onClick={() => onOpen(entry)}>
                    Fix
                  </Button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
