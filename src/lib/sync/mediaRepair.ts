/**
 * Media whose record is in a Core but whose file is not: it could not be fetched when the content
 * that uses it came. Core knows a file by its hash and answers an upload of the same bytes with the
 * record it has, so the file cannot simply be sent again. The record first gives its hash up
 * (`markMissing`), the file then gets a record of its own, and what used the old one moves to it.
 *
 * Broken off anywhere, the next try takes it up: a marked record still counts as the same file
 * (see `parsePortableNDJSON`), so nothing looks edited meanwhile.
 */
import { buildPortablePatch, parsePortableNDJSON, translateIds, type PortableMediaRecord } from "./contentPlan";

/** One site of a Core, here or on Cloud. */
export interface MediaSide {
  export(): Promise<string>;
  /** Fails when Core does not take it. */
  import(ndjson: Blob): Promise<void>;
  upload(bytes: Blob, media: PortableMediaRecord): Promise<{ id: string; sha256?: string }>;
  remove(id: string): Promise<void>;
}

const archive = (ndjson: string) => new Blob([ndjson], { type: "application/x-ndjson" });

/** Gives the records in `files` (by id) their file back. Answers with how many could not be. */
export async function repairMedia(side: MediaSide, files: Map<string, Blob>): Promise<number> {
  const before = parsePortableNDJSON(await side.export());
  const broken = [...files.keys()].flatMap((id) => before.mediaById[id] ?? []);
  const unmarked = broken.filter((m) => !m.missing).map((m) => m.id);
  if (unmarked.length) await side.import(archive(buildPortablePatch(before, [], { media: unmarked, missing: new Set(unmarked) }).ndjson));

  const moved: Record<string, string> = {};
  for (const m of broken) {
    const made = await side.upload(files.get(m.id)!, m).catch(() => null);
    if (made && made.id !== m.id && made.sha256 === m.sha256) moved[m.id] = made.id;
  }
  if (Object.keys(moved).length) {
    // Read again: what is written back is what the site has now.
    const now = parsePortableNDJSON(await side.export());
    const users = Object.values(now.records).filter((r) => r.mediaIds.some((id) => moved[id]));
    if (users.length) await side.import(archive(translateIds(buildPortablePatch(now, users.map((r) => r.key), { target: now }).ndjson, moved)));
    // Refused while something still uses it: then it stays, and is tried again.
    for (const id of Object.keys(moved)) await side.remove(id).catch(() => undefined);
  }
  return files.size - Object.keys(moved).length;
}
