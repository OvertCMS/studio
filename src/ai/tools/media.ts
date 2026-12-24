/**
 * Media beyond uploads: importing a file from a public address (Core fetches it and refuses
 * private networks), and deleting a file, which says where it is used before it may be forced.
 */
import { ApiError, mediaSrc } from "../../lib/api";
import { references } from "../../lib/refs";
import type { Store } from "../../lib/store";
import { fetchMediaAsToolImage } from "../providers/images";
import { by, call, coreError, focalPoint, obj, quote, roleIn, scoped, str, text, ToolError, type Scope, type ToolDef } from "./kit";

export const viewMedia: ToolDef = {
  name: "view_media",
  tier: "read",
  description:
    "View an image from the site's Media library so you can see its pixels directly — use this to write accurate alt text, choose focal points, verify hero crops, or match brand colors and mood from an uploaded screenshot or photo.",
  input_schema: obj({ assetId: str("The media id (from list_media or an attached media chip).") }, ["assetId"]),
  allowed: by("media.read"),
  describe: (env, i) => `Viewing ${env.store.assets.find((a) => a.id === text(i.assetId))?.filename ?? "an image"}`,
  run: async (env, i) => {
    const id = text(i.assetId).trim();
    const asset = env.store.assets.find((x) => x.id === id);
    if (!asset) throw new ToolError(`No media file "${id}". Use list_media to see available ids.`);
    if (asset.kind !== "image") throw new ToolError(`${asset.filename} is a ${asset.kind} (${asset.mimeType}), not an image.`);
    const img = await fetchMediaAsToolImage(asset.id, asset.url || mediaSrc(asset.id));
    if (!img) throw new ToolError(`Could not load pixels for ${asset.filename} (${asset.mimeType}).`);
    return {
      output: {
        id: asset.id,
        filename: asset.filename,
        mimeType: asset.mimeType,
        width: asset.width,
        height: asset.height,
        alt: asset.defaultAlt ?? "",
        url: asset.url || mediaSrc(asset.id),
        note: "The image is attached for visual inspection.",
      },
      summary: `Viewed ${asset.filename}`,
      images: [img],
    };
  },
};

export const importMediaFromUrl: ToolDef = {
  name: "import_media_from_url",
  tier: "draft",
  description:
    "Imports a file from a public http(s) address into Media (Core fetches it; private networks are refused) and returns its media id and URL. `alt` is required: what the image shows. A file Media already has is returned as it is. Undo removes a newly imported file.",
  input_schema: obj(
    {
      url: str("The file's public address (http or https)."),
      alt: str("Alt text: what the image shows, in under 125 characters."),
      filename: str("A descriptive file name, e.g. harbour-at-dawn.jpg."),
      caption: str("An optional caption."),
      title: str("An optional title."),
      credit: str("Who made it, or the source to credit."),
      focalPoint: obj({ x: { type: "number", description: "0 (left) to 1 (right)." }, y: { type: "number", description: "0 (top) to 1 (bottom)." } }, ["x", "y"]),
    },
    ["url", "alt"],
  ),
  allowed: by("media.upload"),
  describe: (_env, i) => `Imported ${quote(text(i.filename) || "a file", 48)}`,
  run: async (env, i) => {
    const s = env.store;
    let url: URL;
    try {
      url = new URL(text(i.url));
    } catch {
      throw new ToolError("url must be a full http or https address.");
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new ToolError("url must be a full http or https address.");
    const alt = text(i.alt).trim();
    if (!alt) throw new ToolError("alt is required: say what the image shows.");
    const meta = {
      alt,
      ...(text(i.filename).trim() ? { filename: text(i.filename).trim() } : {}),
      ...(text(i.caption).trim() ? { caption: text(i.caption).trim() } : {}),
      ...(text(i.title).trim() ? { title: text(i.title).trim() } : {}),
      ...(text(i.credit).trim() ? { credit: text(i.credit).trim() } : {}),
      ...(i.focalPoint !== undefined ? { focalPoint: focalPoint(i.focalPoint) } : {}),
    };
    const had = new Set(s.assets.map((a) => a.id));
    const asset = await call(s.importAsset(url.href, meta));
    const already = had.has(asset.id);
    // Undo takes a new file away again; a file Media already had stays.
    if (!already) env.compensate(`Import of ${asset.filename}`, () => s.removeAsset(asset.id));
    return {
      output: { id: asset.id, url: asset.url || mediaSrc(asset.id), filename: asset.filename, kind: asset.kind, width: asset.width, height: asset.height, alt: asset.defaultAlt ?? "", alreadyInMedia: already },
      summary: `Imported ${asset.filename}`,
    };
  },
};

/** Where a file is used: entries whose draft or live version points at it. */
function usesOf(store: Store, assetId: string): { id: string; label: string; live: boolean }[] {
  return [...store.entries.values()].flatMap((e) => {
    const live = Boolean(e.published && references(e.published, assetId));
    return !e.removed && (live || references(e.data, assetId)) ? [{ id: e.id, label: store.label(e), live }] : [];
  });
}

/** Files whose uses delete_media has already reported, per store: only those may be forced. */
const reported = new WeakMap<Store, Set<string>>();
const markReported = (store: Store, id: string) => {
  const set = reported.get(store) ?? new Set<string>();
  set.add(id);
  reported.set(store, set);
};

const where = (uses: { label: string; live: boolean }[]) => uses.map((u) => `${u.label}${u.live ? " (live)" : ""}`).join(", ");

export const deleteMedia: ToolDef = {
  name: "delete_media",
  tier: "high",
  description:
    "Deletes a file from Media. A file still in use is refused, and the reply says where it is used: tell the person, and only if they still want it gone, call again with force: true (owners and admins), which leaves those places without the file. The person approves first.",
  input_schema: obj({ assetId: str("The media id (list_media)."), force: { type: "boolean", description: "Delete even though it is used. Only after the uses were shown to the person." } }, ["assetId"]),
  allowed: by("media.delete"),
  describe: (env, i) => `Deleted ${env.store.assets.find((a) => a.id === text(i.assetId))?.filename ?? "a file"}`,
  prepare: async (env, i) => {
    const s = env.store;
    const a = s.assets.find((x) => x.id === text(i.assetId));
    if (!a) throw new ToolError(`No media file "${text(i.assetId)}". Use list_media.`);
    const uses = usesOf(s, a.id);
    const force = i.force === true;
    if (force && !reported.get(s)?.has(a.id)) throw new ToolError(`force is only for a file whose uses the person has seen. Call delete_media for ${a.filename} without force first.`);
    if (force && !roleIn("owner", "admin")(s.user)) throw new ToolError("Only owners and admins can delete a file that is still in use.");
    if (uses.length && !force) {
      markReported(s, a.id);
      throw new ToolError(`${a.filename} is used by ${where(uses)}. Nothing was deleted. Tell the person where it is used; delete it anyway only if they say so, with force: true.`);
    }
    return {
      approval: {
        title: `Delete ${a.filename}`,
        rows: [
          { label: a.filename, mono: a.mimeType, tone: "danger", detail: uses.length ? `Used in ${uses.length} ${uses.length === 1 ? "place" : "places"}` : "Unused · cannot be undone" },
          ...uses.map((u) => ({ label: u.label, detail: u.live ? "Live" : "Draft", tone: "danger" as const })),
        ],
        action: force ? "Delete anyway" : "Delete file",
        danger: true,
      },
      scope: { site: s.slug ?? "", assetId: a.id, filename: a.filename, force },
    };
  },
  run: async (env, _i, scope) => {
    const sc = scoped<Scope & { assetId: string; filename: string; force: boolean }>(env, scope);
    const s = env.store;
    try {
      await s.removeAsset(sc.assetId, sc.force);
    } catch (err) {
      // Core knows uses Studio does not hold (other locales, entries not loaded): say where.
      if (err instanceof ApiError && err.code === "media_in_use") {
        markReported(s, sc.assetId);
        const refs = Array.isArray(err.details?.referencedBy) ? (err.details.referencedBy as { entryId?: string; field?: string }[]) : [];
        const names = [...new Set(refs.map((r) => (r.entryId && s.get(r.entryId) ? s.label(s.get(r.entryId)!) : "an entry Studio has not loaded")))];
        throw new ToolError(`Core says ${sc.filename} is still used by ${names.join(", ") || "other entries"}. Nothing was deleted. Tell the person; delete it anyway only if they say so, with force: true.`);
      }
      coreError(err);
    }
    reported.get(s)?.delete(sc.assetId);
    return { output: { deleted: sc.assetId }, summary: `Deleted ${sc.filename}` };
  },
};
