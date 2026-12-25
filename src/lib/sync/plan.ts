/**
 * Syncing a site on this computer with OvertCMS Cloud: what has to move, worked out as a three-way
 * comparison, as Git does. The files here, Cloud's files, and the base: what both had at the last
 * sync (kept in the link). A file changed only here goes to Cloud, one changed only on Cloud comes
 * here, one changed on both sides differently is the person's choice. With no base yet (the first
 * sync), `prefer` says which side wins: a site just made on Cloud from this computer prefers "here".
 * Without it, a file on one side only goes to the other, and one that differs is a conflict.
 *
 * Pure: no I/O. `engine.ts` gathers the manifests and carries the plan out.
 */
import { MAX_BINARY_UPLOAD_BYTES, MAX_FILE_BYTES, MAX_PUBLISHED_FILE_BYTES, MAX_WORKSPACE_BYTES, MAX_WORKSPACE_FILES, writableProblem } from "../workspaceRules";

export interface FileInfo {
  path: string;
  sha256: string;
  bytes: number;
  binary: boolean;
}
export type Manifest = Record<string, FileInfo>;
/** Path → SHA-256 of what both sides had at the last sync. */
export type Base = Record<string, string>;

export type Change = "added" | "changed" | "removed";
export type Side = "here" | "cloud";

export interface SyncItem {
  path: string;
  /** What happened to the file on the side it moves from. */
  change: Change;
  bytes: number;
  binary: boolean;
}

export interface Conflict {
  path: string;
  here: Change;
  cloud: Change;
}

export interface Blocked {
  path: string;
  /** The way it would have gone. */
  to: Side;
  reason: string;
  /** Configuration files: they stay as they are on each side, and that is expected. */
  config: boolean;
}

export interface SyncPlan {
  /** Here → Cloud. */
  push: SyncItem[];
  /** Cloud → here. */
  pull: SyncItem[];
  conflicts: Conflict[];
  blocked: Blocked[];
  unchanged: number;
  firstSync: boolean;
  /** Problems with the whole push (Cloud's file and size limits). */
  warnings: string[];
  /** Files here that Cloud refuses in a published site: publishing stops until they are smaller. */
  unpublishable: string[];
}

export interface PlanOptions {
  /** Which side wins where the two differ and never agreed. */
  prefer?: Side;
  /** Cloud takes images, fonts and other binary files from the app (its raw upload is on). */
  binaryUpload?: boolean;
}

const changeOf = (now: string | undefined, base: string | undefined): Change => (now === undefined ? "removed" : base === undefined ? "added" : "changed");

const isConfigPath = (path: string) => (!path.startsWith("src/") && !path.startsWith("public/")) || path === "public/_headers" || path === "public/_redirects";

const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

/** Why a file cannot go to Cloud, or null. */
function pushProblem(f: FileInfo | undefined, path: string, opts: PlanOptions): { reason: string; config: boolean } | null {
  const w = writableProblem(path);
  if (w) return { reason: w, config: isConfigPath(path) };
  if (!f) return null; // a removal
  if (f.binary && !opts.binaryUpload) return { reason: "Images, fonts and other binary files go to Cloud once it accepts them from the app.", config: false };
  if (f.binary && f.bytes > MAX_BINARY_UPLOAD_BYTES) return { reason: `${mb(f.bytes)}: larger than 4 MB, the limit for one file in Cloud's copy of the code.`, config: false };
  if (!f.binary && f.bytes > MAX_FILE_BYTES) return { reason: "Larger than 256 KB, Cloud's limit for a source file.", config: false };
  return null;
}

/** Why a file cannot come here from Cloud, or null. */
function pullProblem(path: string): { reason: string; config: boolean } | null {
  const w = writableProblem(path);
  return w ? { reason: w, config: isConfigPath(path) } : null;
}

export function planSync(here: Manifest, cloud: Manifest, base: Base | null, opts: PlanOptions = {}): SyncPlan {
  const firstSync = !base || Object.keys(base).length === 0;
  const b: Base = base ?? {};
  const plan: SyncPlan = { push: [], pull: [], conflicts: [], blocked: [], unchanged: 0, firstSync, warnings: [], unpublishable: [] };
  const paths = [...new Set([...Object.keys(here), ...Object.keys(cloud), ...Object.keys(b)])].sort();

  const goPush = (path: string) => {
    const f = here[path];
    const problem = pushProblem(f, path, opts);
    if (problem) plan.blocked.push({ path, to: "cloud", ...problem });
    else plan.push.push({ path, change: changeOf(f?.sha256, b[path] ?? cloud[path]?.sha256), bytes: f?.bytes ?? 0, binary: f?.binary ?? false });
  };
  const goPull = (path: string) => {
    const f = cloud[path];
    const problem = pullProblem(path);
    if (problem) plan.blocked.push({ path, to: "here", ...problem });
    else plan.pull.push({ path, change: changeOf(f?.sha256, b[path] ?? here[path]?.sha256), bytes: f?.bytes ?? 0, binary: f?.binary ?? false });
  };

  for (const path of paths) {
    const h = here[path]?.sha256;
    const c = cloud[path]?.sha256;
    if (h === c) {
      if (h !== undefined) plan.unchanged++;
      continue;
    }
    if (firstSync || (opts.prefer && b[path] === undefined)) {
      // No common past (also what a first sync that broke off had not reached yet): the preferred side wins everywhere the two differ.
      const side = opts.prefer ?? (c === undefined ? "here" : h === undefined ? "cloud" : undefined);
      if (side === "here") goPush(path);
      else if (side === "cloud") goPull(path);
      else plan.conflicts.push({ path, here: changeOf(h, c), cloud: changeOf(c, h) });
      continue;
    }
    const hereMoved = h !== b[path];
    const cloudMoved = c !== b[path];
    if (hereMoved && !cloudMoved) goPush(path);
    else if (cloudMoved && !hereMoved) goPull(path);
    else plan.conflicts.push({ path, here: changeOf(h, b[path]), cloud: changeOf(c, b[path]) });
  }

  // Configuration files that differ only clutter a conflict list: they never sync.
  plan.conflicts = plan.conflicts.filter((x) => {
    const p = pullProblem(x.path);
    if (!p) return true;
    plan.blocked.push({ path: x.path, to: "cloud", ...p });
    return false;
  });

  // Cloud's limits for the whole site, as it will be after the push.
  const after = new Map(Object.entries(cloud).map(([p, f]) => [p, f.bytes]));
  for (const i of plan.push) {
    if (i.change === "removed") after.delete(i.path);
    else after.set(i.path, i.bytes);
  }
  const total = [...after.values()].reduce((a, n) => a + n, 0);
  if (after.size > MAX_WORKSPACE_FILES) plan.warnings.push(`Cloud keeps up to ${MAX_WORKSPACE_FILES} files for a site; this would make ${after.size}.`);
  if (total > MAX_WORKSPACE_BYTES) plan.warnings.push(`Cloud keeps up to 10 MB of code for a site; this would make ${mb(total)}.`);
  for (const f of Object.values(here)) {
    if (!f.path.startsWith("public/") || f.bytes <= MAX_PUBLISHED_FILE_BYTES) continue;
    plan.unpublishable.push(f.path);
    plan.warnings.push(`${f.path} is ${mb(f.bytes)}. Cloud takes files up to 10 MB in a published site: make it smaller, or host it elsewhere, then publish.`);
  }
  return plan;
}

/** A conflict settled: the chosen side's version goes to the other. */
export function resolve(plan: SyncPlan, choices: Record<string, Side>, here: Manifest, cloud: Manifest, opts: PlanOptions = {}): SyncPlan {
  const next: SyncPlan = { ...plan, push: [...plan.push], pull: [...plan.pull], conflicts: [], blocked: [...plan.blocked] };
  for (const x of plan.conflicts) {
    const side = choices[x.path];
    if (!side) {
      next.conflicts.push(x);
      continue;
    }
    if (side === "here") {
      const f = here[x.path];
      const problem = pushProblem(f, x.path, opts);
      if (problem) next.blocked.push({ path: x.path, to: "cloud", ...problem });
      else next.push.push({ path: x.path, change: x.here, bytes: f?.bytes ?? 0, binary: f?.binary ?? false });
    } else {
      const f = cloud[x.path];
      next.pull.push({ path: x.path, change: x.cloud, bytes: f?.bytes ?? 0, binary: f?.binary ?? false });
    }
  }
  return next;
}

/**
 * The base after a sync: every path both sides now agree on. `pushed` and `pulled` are what went
 * through (a file that failed keeps its old base, so it shows up again next time).
 */
export function nextBase(prev: Base | null, here: Manifest, cloud: Manifest, pushed: string[], pulled: string[]): Base {
  const out: Base = {};
  const done = new Set([...pushed, ...pulled]);
  for (const path of new Set([...Object.keys(here), ...Object.keys(cloud), ...Object.keys(prev ?? {})])) {
    const h = here[path]?.sha256;
    const c = cloud[path]?.sha256;
    let agreed: string | undefined;
    if (pushed.includes(path)) agreed = h;
    else if (pulled.includes(path)) agreed = c;
    else if (h === c) agreed = h;
    else if (!done.has(path)) agreed = prev?.[path];
    if (agreed !== undefined) out[path] = agreed;
  }
  return out;
}

/** "3 files to send, 1 to bring here": for the status line. */
export function summarize(plan: SyncPlan): { toCloud: number; toHere: number; conflicts: number; state: "in-sync" | "ahead" | "behind" | "diverged" } {
  const toCloud = plan.push.length;
  const toHere = plan.pull.length;
  const conflicts = plan.conflicts.length;
  const state = conflicts || (toCloud && toHere) ? "diverged" : toCloud ? "ahead" : toHere ? "behind" : "in-sync";
  return { toCloud, toHere, conflicts, state };
}
