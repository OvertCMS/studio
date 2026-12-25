/**
 * Media whose record is in a Core but whose file is not: it could not be fetched when the content
 * that uses it came. Core knows a file by its hash and answers an upload of the same bytes with the
 * record it has, so the file cannot simply be sent again. The record first gives its hash up
 * (`markMissing`), the file then gets a record of its own, and what used the old one moves to it.
 *
 * Broken off anywhere, the next try takes it up from what the site has: a marked record still counts
 * as the same file (see `parsePortableNDJSON`), so nothing looks edited meanwhile, and one whose file
 * has a record of its own is only left to be moved from.
 */
import { buildPortablePatch, parsePortableNDJSON, replacedMedia, type PortableMediaRecord } from "./contentPlan";

/** One site of a Core, here or on Cloud. */
export interface MediaSide {
  export(): Promise<string>;
  /** Fails when Core does not take it. */
  import(ndjson: Blob): Promise<void>;
  upload(bytes: Blob, media: PortableMediaRecord): Promise<{ id: string; sha256?: string }>;
  remove(id: string): Promise<void>;
}

const archive = (ndjson: string) => new Blob([ndjson], { type: "application/x-ndjson" });

/**
 * Gives the records in `files` (by id) their file back, and finishes what an earlier repair of this
 * site left. Answers with how many of `files` could not be.
 */
export async function repairMedia(side: MediaSide, files: Map<string, Blob>): Promise<number> {
  if (files.size) {
    const before = parsePortableNDJSON(await side.export());
    const broken = [...files.keys()].flatMap((id) => before.mediaById[id] ?? []);
    const unmarked = broken.filter((m) => !m.missing).map((m) => m.id);
    if (unmarked.length) await side.import(archive(buildPortablePatch(before, [], { media: unmarked, missing: new Set(unmarked) }).ndjson));
    for (const m of broken) await side.upload(files.get(m.id)!, m).catch(() => undefined);
  }

  // Read again: what is written back is what the site has now.
  const now = parsePortableNDJSON(await side.export());
  const old = new Set(replacedMedia(now).map((m) => m.id));
  const users = Object.values(now.records).filter((r) => r.mediaIds.some((id) => old.has(id)));
  // They may use others whose file is still not there: those keep their mark.
  const missing = new Set(Object.values(now.mediaById).filter((m) => m.missing && !old.has(m.id)).map((m) => m.id));
  if (users.length) await side.import(archive(buildPortablePatch(now, users.map((r) => r.key), { target: now, missing }).ndjson));
  // Refused while something still uses it: then it stays, and is tried again.
  for (const id of old) await side.remove(id).catch(() => undefined);
  return [...files.keys()].filter((id) => !old.has(id)).length;
}
