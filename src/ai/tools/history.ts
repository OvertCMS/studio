/**
 * History: an entry's earlier version back as its draft, a model's schema history, and the site's
 * recent activity (Core's audit log).
 */
import { audit } from "../../lib/api";
import { isObject } from "../../lib/patch";
import type { AuditLog, Field } from "../../lib/types";
import { by, call, canEditSome, compact, editable, entry, int, modelRef, obj, str, tabFor, text, ToolError, type ToolDef, type ToolEnv } from "./kit";

export const restoreVersion: ToolDef = {
  name: "restore_version",
  tier: "draft",
  description:
    "Makes an earlier saved version of an entry its draft again (version numbers from list_versions). It becomes a pending change: the live site changes only when it is published. Undo puts the draft back as it was.",
  input_schema: obj({ id: str("The entry id."), version: int("The version to bring back (list_versions).", 1) }, ["id", "version"]),
  allowed: canEditSome,
  describe: (env, i) => `Restored ${env.store.label(env.store.get(text(i.id))) || "an entry"} to ${typeof i.version === "number" ? `version ${i.version}` : "an earlier version"}`,
  run: async (env, i) => {
    const s = env.store;
    const e = editable(env, entry(env, i.id));
    const version = Number(i.version);
    if (version >= e.version) throw new ToolError(`${s.label(e)} is at version ${e.version}: give an earlier version (list_versions).`);
    // Core asks for publish rights to change the draft of what is live or scheduled.
    if ((e.status === "published" || e.status === "scheduled") && !s.can("entry:publish", e.postType)) throw new ToolError(`${s.label(e)} is ${e.status === "published" ? "live" : "scheduled"}, and this account may not publish, so its draft cannot be replaced. Ask an editor.`);
    await call(s.restoreVersion(e.id, version, `AI: restore ${s.label(e)} to version ${version}`));
    const now = s.get(e.id)!;
    return {
      output: { id: now.id, restoredFrom: version, version: now.version, status: now.status, pendingChange: s.pending.some((p) => p.entry.id === now.id) },
      summary: `Restored ${s.label(now)} to version ${version}`,
      tab: tabFor(env, now),
    };
  },
};

/** Top-level fields of a schema snapshot, by key. */
function snapshotFields(snapshot: unknown): Map<string, Field> {
  const pt = isObject(snapshot) && isObject(snapshot.postType) ? snapshot.postType : undefined;
  const list = pt && Array.isArray(pt.fields) ? (pt.fields as Field[]) : [];
  return new Map(list.filter((f) => isObject(f) && typeof f.key === "string").map((f) => [f.key, f]));
}

export const listSchemaVersions: ToolDef = {
  name: "list_schema_versions",
  tier: "read",
  description: "A model's schema history, newest first: each version's number and date, and which fields it added, removed or retyped.",
  input_schema: obj({ postType: str("The model's slug."), limit: int("At most this many versions (default 10).", 1) }, ["postType"]),
  allowed: by("schema.read"),
  describe: (env, i) => `Read the history of ${modelRef(env, i.postType)}`,
  run: async (env, i) => {
    const pt = env.store.postType(text(i.postType));
    if (!pt) throw new ToolError(`No model "${text(i.postType)}". Models: ${env.store.schema.postTypes.map((p) => p.slug).join(", ")}.`);
    const list = [...(await call(env.api.schema.schemaVersions(pt.slug)))].sort((a, b) => b.version - a.version);
    const limit = Math.min(typeof i.limit === "number" ? i.limit : 10, 50);
    const label = (f: Field) => f.label || f.key;
    const versions = list.slice(0, limit).map((v, n) => {
      const now = snapshotFields(v.snapshot);
      const older = list[n + 1];
      const before = older ? snapshotFields(older.snapshot) : undefined;
      return {
        version: v.version,
        at: v.createdAt,
        fields: now.size,
        ...(before
          ? {
              added: [...now.values()].filter((f) => !before.has(f.key)).map(label),
              removed: [...before.values()].filter((f) => !now.has(f.key)).map(label),
              retyped: [...now.values()].flatMap((f) => {
                const was = before.get(f.key);
                return was && was.type !== f.type ? [`${label(f)}: ${was.type} → ${f.type}`] : [];
              }),
            }
          : { oldest: true }),
      };
    });
    return { output: { model: pt.pluralName, current: list[0]?.version ?? null, total: list.length, versions }, summary: `Read the history of ${pt.pluralName} model` };
  },
};

/** What an audit line was about: an entry of the site by its title, else its kind. */
function resourceName(env: ToolEnv, log: AuditLog): string {
  const e = log.resourceId ? env.store.get(log.resourceId) : undefined;
  if (e) return env.store.label(e);
  return log.resourceType.replace(/_/g, " ");
}

export const recentActivity: ToolDef = {
  name: "recent_activity",
  tier: "read",
  description:
    "Who changed what on this site lately, newest first, from OvertCMS's audit log: people, API keys and agents. Narrow it to one entry (entryId) or one action (e.g. entry.published, entry.trashed, media.deleted, webhook.updated).",
  input_schema: obj({ entryId: str("Only this entry's activity."), action: str("Only this action, e.g. entry.published."), limit: int("At most this many (default 20, at most 100).", 1) }),
  allowed: by("audit.read"),
  describe: (env, i) => (i.entryId ? `Read the activity of ${env.store.label(env.store.get(text(i.entryId))) || "an entry"}` : "Read recent activity"),
  run: async (env, i) => {
    const siteId = env.store.site?.id;
    if (!siteId) throw new ToolError("Studio does not know this site's id yet, so its activity cannot be picked out. Try again in a moment.");
    const limit = Math.min(typeof i.limit === "number" ? i.limit : 20, 100);
    const page = await call(
      audit.list({
        siteId,
        limit,
        ...(text(i.entryId) ? { resourceType: "entry", resourceId: text(i.entryId) } : {}),
        ...(text(i.action).trim() ? { action: text(i.action).trim() } : {}),
      }),
    );
    const items = page.items.map((log) => ({
      at: log.createdAt,
      who: log.actorName || log.actorKind,
      by: log.actorKind,
      action: log.action,
      what: resourceName(env, log),
      ...(log.resourceId ? { id: log.resourceId } : {}),
      details: compact(log.diffSummary),
    }));
    const subject = text(i.entryId) ? env.store.label(env.store.get(text(i.entryId))) || "an entry" : "";
    return { output: { activity: items, more: page.hasMore }, summary: subject ? `Read the activity of ${subject}` : `Read recent activity · ${items.length} ${items.length === 1 ? "change" : "changes"}` };
  },
};
