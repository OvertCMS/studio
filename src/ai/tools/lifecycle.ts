/**
 * An entry's life after drafting, as Core's state machine allows it (domain/entry_state.go):
 * what is in the trash and the archive, what is scheduled, bringing an entry back, archiving,
 * deleting for good, and cancelling a schedule.
 */
import { allows } from "../../lib/permissions";
import type { AdminEntry, User } from "../../lib/types";
import {
  adminLabel,
  by,
  call,
  canEditSome,
  collections,
  entry,
  obj,
  roleIn,
  scoped,
  snapOf,
  sameSnap,
  str,
  tabFor,
  text,
  ToolError,
  whenText,
  type Scope,
  type Snap,
  type ToolDef,
  type ToolEnv,
} from "./kit";

/** "a post", "an entry": one entry of a model, for a running step's words. */
const one = (env: ToolEnv, postType: unknown) => {
  const noun = (env.store.postType(text(postType))?.singularName ?? "entry").toLowerCase();
  return `${/^[aeiou]/.test(noun) ? "an" : "a"} ${noun}`;
};

/** An entry by model and id from Core, for entries the store does not hold (trashed, archived). */
async function fromCore(env: ToolEnv, postType: unknown, id: unknown): Promise<AdminEntry> {
  const pt = env.store.postType(text(postType));
  if (!pt) throw new ToolError(`No model "${text(postType)}". Models: ${env.store.schema.postTypes.map((p) => p.slug).join(", ")}.`);
  return call(env.api.content.get(pt.slug, text(id)));
}

export const listTrash: ToolDef = {
  name: "list_trash",
  tier: "read",
  description: "Lists entries in the trash and in the archive (taken down, kept), for one collection model or all of them: id, model, title, state, when. restore_entry brings one back as a draft.",
  input_schema: obj({ postType: str("Only this collection model.") }),
  allowed: by("entries.read"),
  describe: () => "Listed the trash",
  run: async (env, i) => {
    const list = collections(env, i.postType);
    const found = (await Promise.all(list.map((pt) => call(env.store.trashed(pt.slug)).then((items) => items.map((x) => ({ ...x, postType: pt.slug })))))).flat();
    found.sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""));
    const trashed = found.filter((x) => x.state === "trashed").length;
    return {
      output: { total: found.length, entries: found.slice(0, 100).map((x) => ({ id: x.id, postType: x.postType, title: x.label, state: x.state, at: x.at ?? null })) },
      summary: `Listed the trash · ${trashed} trashed, ${found.length - trashed} archived`,
    };
  },
};

export const listScheduled: ToolDef = {
  name: "list_scheduled",
  tier: "read",
  description: "What will change on the live site by itself: entries scheduled to go live (and when they come down), and live entries with a take-down time. Soonest first.",
  input_schema: obj({ postType: str("Only this collection model.") }),
  allowed: by("entries.read"),
  describe: () => "Listed scheduled entries",
  run: async (env, i) => {
    const s = env.store;
    const list = collections(env, i.postType);
    const pages = await Promise.all(list.map((pt) => call(env.api.content.page(pt.slug, { status: "scheduled", limit: 100 }))));
    const scheduled = pages
      .flatMap((p) => p.items)
      .filter((a) => a.status === "scheduled")
      .map((a) => ({ id: a.id, postType: a.postTypeSlug, title: s.get(a.id) ? s.label(s.get(a.id)!) : adminLabel(env, a), goesLive: a.scheduledAt ?? null, comesDown: a.unpublishAt ?? null }))
      .sort((a, b) => (a.goesLive ?? "").localeCompare(b.goesLive ?? ""));
    const only = new Set(list.map((p) => p.slug));
    const takeDowns = [...s.entries.values()]
      .filter((e) => !e.removed && e.status === "published" && e.unpublishAt && (i.postType === undefined || only.has(e.postType)))
      .map((e) => ({ id: e.id, postType: e.postType, title: s.label(e), comesDown: e.unpublishAt! }))
      .sort((a, b) => a.comesDown.localeCompare(b.comesDown));
    return { output: { scheduled, takeDowns }, summary: `Listed scheduled entries · ${scheduled.length} going live, ${takeDowns.length} coming down` };
  },
};

export const restoreEntry: ToolDef = {
  name: "restore_entry",
  tier: "draft",
  description: "Brings an entry back from the trash or the archive (list_trash) as a draft. Nothing goes live until it is published. Undo puts it back where it was.",
  input_schema: obj({ postType: str("The entry's collection model."), id: str("The entry id (list_trash).") }, ["postType", "id"]),
  // Core: trashed entries need delete rights to come back, archived ones publish rights.
  allowed: (u: User | null | undefined) => canEditSome(u) && (allows(u, "entries.delete") || allows(u, "entries.publish")),
  describe: (env, i) => `Restored ${one(env, i.postType)}`,
  run: async (env, i) => {
    const s = env.store;
    const a = await fromCore(env, i.postType, i.id);
    const name = adminLabel(env, a);
    if (a.status !== "trashed" && a.status !== "archived") throw new ToolError(`${name} is not in the trash or the archive (it is ${a.status}).`);
    const from = a.status === "trashed" ? "trash" : "archive";
    if (from === "trash" ? !s.can("entry:delete", a.postTypeSlug) : !s.can("entry:publish", a.postTypeSlug)) throw new ToolError(`This account may not bring entries back from the ${from}. Ask an editor.`);
    const e = await call(s.restoreTrashed(a));
    // Undo sends it back where it came from.
    env.compensate(`Restore of ${name}`, () => (from === "trash" ? s.trash(e.id) : s.archive(e.id)));
    return { output: { id: e.id, postType: e.postType, title: s.label(e), status: e.status, restoredFrom: from }, summary: `Restored ${s.label(e)} from the ${from}`, tab: tabFor(env, e) };
  },
};

export const archiveEntry: ToolDef = {
  name: "archive_entry",
  tier: "high",
  description: "Archives an entry: it comes off the live site if it is published and leaves the lists, but is kept (restore_entry brings it back). For a scheduled entry, cancel_schedule first. The person approves first.",
  input_schema: obj({ id: str("The entry id.") }, ["id"]),
  allowed: by("entries.publish"),
  describe: (env, i) => `Archived ${env.store.label(env.store.get(text(i.id))) || "an entry"}`,
  prepare: async (env, i) => {
    const s = env.store;
    const e = entry(env, i.id);
    if (e.singleton) throw new ToolError("A singleton cannot be archived.");
    if (e.status === "scheduled") throw new ToolError(`${s.label(e)} is scheduled to go live ${e.scheduledAt ? whenText(e.scheduledAt) : "later"}: cancel the schedule first (cancel_schedule), then archive it.`);
    if (e.status !== "draft" && e.status !== "published") throw new ToolError(`${s.label(e)} cannot be archived (it is ${e.status}).`);
    return {
      approval: { title: `Archive ${s.label(e)}`, rows: [{ label: s.label(e), mono: s.pathOf(e) ?? e.slug, tone: "danger", detail: e.published ? "Live now: it comes off the site" : "Draft" }], facts: [["Kept in", "Archive (restore_entry brings it back)"]], action: "Archive", danger: true },
      scope: { site: s.slug ?? "", entry: snapOf(e), status: e.status },
    };
  },
  run: async (env, _i, scope) => {
    const sc = scoped<Scope & { entry: Snap; status: string }>(env, scope);
    const e = entry(env, sc.entry.id);
    if (e.status !== sc.status || !sameSnap(e, sc.entry)) throw new ToolError(`${env.store.label(e)} changed after the approval card was shown, so it was not archived. Ask again.`);
    const label = env.store.label(e);
    await call(env.store.archive(e.id));
    return { output: { id: e.id, archived: true }, summary: `Archived ${label}` };
  },
};

export const purgeEntry: ToolDef = {
  name: "purge_entry",
  tier: "high",
  description: "Deletes an entry in the trash for good (list_trash). It cannot be undone, and Core refuses while other content still points at it. Owners and admins only; the person approves first.",
  input_schema: obj({ postType: str("The entry's collection model."), id: str("The entry id (list_trash).") }, ["postType", "id"]),
  allowed: (u: User | null | undefined) => by("entries.delete")(u) && roleIn("owner", "admin")(u),
  describe: () => "Deleted an entry for good",
  prepare: async (env, i) => {
    const a = await fromCore(env, i.postType, i.id);
    const name = adminLabel(env, a);
    if (a.status !== "trashed") throw new ToolError(`Only an entry in the trash can be deleted for good, and ${name} is ${a.status}. Move it to the trash first (trash_entry).`);
    return {
      approval: {
        title: `Delete ${name} for good`,
        rows: [{ label: name, mono: a.slug, tone: "danger", detail: "Cannot be undone" }],
        facts: [
          ["Model", env.store.postType(a.postTypeSlug)?.pluralName ?? a.postTypeSlug],
          ["In the trash since", a.trashedAt ? whenText(a.trashedAt) : "unknown"],
        ],
        action: "Delete for good",
        danger: true,
      },
      scope: { site: env.store.slug ?? "", postType: a.postTypeSlug, id: a.id, version: a.version, name },
    };
  },
  run: async (env, _i, scope) => {
    const sc = scoped<Scope & { postType: string; id: string; version: number; name: string }>(env, scope);
    const a = await call(env.api.content.get(sc.postType, sc.id));
    if (a.status !== "trashed" || a.version !== sc.version) throw new ToolError(`${sc.name} changed after the approval card was shown, so it was not deleted. Ask again.`);
    await call(env.store.purge(a));
    return { output: { id: sc.id, purged: true }, summary: `Deleted ${sc.name} for good` };
  },
};

export const cancelSchedule: ToolDef = {
  name: "cancel_schedule",
  tier: "high",
  description: "Cancels a scheduled entry's publishing: it goes back to being a draft and nothing goes live. The person approves first.",
  input_schema: obj({ id: str("The entry id (list_scheduled).") }, ["id"]),
  allowed: by("entries.publish"),
  describe: (env, i) => `Unscheduled ${env.store.label(env.store.get(text(i.id))) || "an entry"}`,
  prepare: async (env, i) => {
    const s = env.store;
    const e = entry(env, i.id);
    if (e.status !== "scheduled") throw new ToolError(`${s.label(e)} is not scheduled (it is ${e.status}).`);
    return {
      approval: {
        title: `Cancel the schedule of ${s.label(e)}`,
        rows: [{ label: s.label(e), mono: s.pathOf(e) ?? e.slug, tone: "danger", detail: "Goes back to draft" }],
        facts: [["Was going live", e.scheduledAt ? whenText(e.scheduledAt) : "unknown"], ...(e.unpublishAt ? ([["Was coming down", whenText(e.unpublishAt)]] as [string, string][]) : [])],
        action: "Cancel schedule",
        danger: true,
      },
      scope: { site: s.slug ?? "", id: e.id, scheduledAt: e.scheduledAt ?? null },
    };
  },
  run: async (env, _i, scope) => {
    const sc = scoped<Scope & { id: string; scheduledAt: string | null }>(env, scope);
    const e = entry(env, sc.id);
    if (e.status !== "scheduled" || (e.scheduledAt ?? null) !== sc.scheduledAt) throw new ToolError(`${env.store.label(e)}'s schedule changed after the approval card was shown, so it was left alone. Ask again.`);
    await call(env.store.unpublish(e.id));
    return { output: { id: e.id, status: env.store.get(e.id)?.status ?? "draft" }, summary: `Unscheduled ${env.store.label(e)}` };
  },
};
