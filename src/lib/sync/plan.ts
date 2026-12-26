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

  const groupByLow = (keys: string[]) => {
    const map = new Map<string, string[]>();
    for (const p of keys.sort()) {
      const low = p.toLowerCase();
      const list = map.get(low);
      if (list) list.push(p);
      else map.set(low, [p]);
    }
    return map;
  };
  const hereByLow = groupByLow(Object.keys(here));
  const cloudByLow = groupByLow(Object.keys(cloud));
  const baseByLow = groupByLow(Object.keys(b));
  const lows = [...new Set([...hereByLow.keys(), ...cloudByLow.keys(), ...baseByLow.keys()])].sort();

  const goPush = (path: string, vsSha = b[path] ?? cloud[path]?.sha256) => {
    const f = here[path];
    const problem = pushProblem(f, path, opts);
    if (problem) plan.blocked.push({ path, to: "cloud", ...problem });
    else plan.push.push({ path, change: changeOf(f?.sha256, vsSha), bytes: f?.bytes ?? 0, binary: f?.binary ?? false });
  };
  const goPull = (path: string, vsSha = b[path] ?? here[path]?.sha256) => {
    const f = cloud[path];
    const problem = pullProblem(path);
    if (problem) plan.blocked.push({ path, to: "here", ...problem });
    else plan.pull.push({ path, change: changeOf(f?.sha256, vsSha), bytes: f?.bytes ?? 0, binary: f?.binary ?? false });
  };
  const pushPair = (hPath: string, cPath: string) => {
    const f = here[hPath];
    const problem = pushProblem(f, hPath, opts) ?? pushProblem(undefined, cPath, opts);
    if (problem) {
      plan.blocked.push({ path: hPath, to: "cloud", ...problem });
      plan.blocked.push({ path: cPath, to: "cloud", ...problem });
    } else {
      plan.push.push({ path: hPath, change: "added", bytes: f?.bytes ?? 0, binary: f?.binary ?? false });
      plan.push.push({ path: cPath, change: "removed", bytes: 0, binary: false });
    }
  };
  const pullPair = (cPath: string, hPath: string) => {
    const f = cloud[cPath];
    const problem = pullProblem(cPath) ?? pullProblem(hPath);
    if (problem) {
      plan.blocked.push({ path: cPath, to: "here", ...problem });
      plan.blocked.push({ path: hPath, to: "here", ...problem });
    } else {
      plan.pull.push({ path: cPath, change: "added", bytes: f?.bytes ?? 0, binary: f?.binary ?? false });
      plan.pull.push({ path: hPath, change: "removed", bytes: 0, binary: false });
    }
  };

  let hasCaseCollision = false;

  for (const low of lows) {
    const hList = hereByLow.get(low) ?? [];
    const cList = cloudByLow.get(low) ?? [];
    const bList = baseByLow.get(low) ?? [];

    // Intra-side collision: two+ paths on one side differ only in letter case.
    if (hList.length > 1 || cList.length > 1 || bList.length > 1) {
      if (hList.length <= 1 && cList.length <= 1 && hList[0] && hList[0] === cList[0] && here[hList[0]]?.sha256 === cloud[cList[0]]?.sha256) {
        plan.unchanged++;
        continue;
      }
      hasCaseCollision = true;
      const to: Side = cList.length > 1 ? "here" : "cloud";
      const reason =
        cList.length > 1
          ? "Two files on Cloud differ only in letter case; remove or rename one before syncing."
          : hList.length > 1
            ? "Two files here differ only in letter case; remove or rename one before syncing."
            : "The sync history has two files differing only in letter case.";
      for (const p of new Set([...hList, ...cList, ...bList])) {
        const w = pullProblem(p);
        plan.blocked.push(w ? { path: p, to, ...w } : { path: p, to, reason, config: false });
      }
      continue;
    }

    const hPath = hList[0];
    const cPath = cList[0];
    const bPath = bList[0];
    const distinct = new Set([hPath, cPath, bPath].filter((x): x is string => Boolean(x)));

    if (distinct.size <= 1) {
      const path = [...distinct][0]!;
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
      continue;
    }

    // Cross-side case difference across here / cloud / base.
    if (hPath && cPath && hPath === cPath) {
      const path = hPath;
      const h = here[path]!.sha256;
      const c = cloud[path]!.sha256;
      const bVal = bPath ? b[bPath] : undefined;
      if (h === c) {
        plan.unchanged++;
        continue;
      }
      if (firstSync || (opts.prefer && bVal === undefined)) {
        const side = opts.prefer;
        if (side === "here") goPush(path, bVal ?? c);
        else if (side === "cloud") goPull(path, bVal ?? h);
        else plan.conflicts.push({ path, here: "changed", cloud: "changed" });
        continue;
      }
      const hereMoved = h !== bVal;
      const cloudMoved = c !== bVal;
      if (hereMoved && !cloudMoved) goPush(path, bVal);
      else if (cloudMoved && !hereMoved) goPull(path, bVal);
      else plan.conflicts.push({ path, here: "changed", cloud: "changed" });
      continue;
    }

    if (hPath && cPath && hPath !== cPath) {
      const pH = pullProblem(hPath);
      const pC = pullProblem(cPath);
      if (pH || pC) {
        if (pH) plan.blocked.push({ path: hPath, to: "cloud", ...pH });
        if (pC) plan.blocked.push({ path: cPath, to: "here", ...pC });
        continue;
      }
      const h = here[hPath]!.sha256;
      const c = cloud[cPath]!.sha256;
      const bVal = bPath ? b[bPath] : undefined;
      if (!firstSync && bPath === hPath && h === bVal) {
        pullPair(cPath, hPath);
      } else if (!firstSync && bPath === cPath && c === bVal) {
        pushPair(hPath, cPath);
      } else if ((firstSync || bVal === undefined) && opts.prefer === "here") {
        pushPair(hPath, cPath);
      } else if ((firstSync || bVal === undefined) && opts.prefer === "cloud") {
        pullPair(cPath, hPath);
      } else {
        plan.conflicts.push(
          { path: hPath, here: bPath === hPath ? "changed" : "added", cloud: "removed" },
          { path: cPath, here: "removed", cloud: bPath === cPath ? "changed" : "added" },
        );
      }
      continue;
    }

    if (hPath && !cPath && bPath) {
      const h = here[hPath]!.sha256;
      const bVal = b[bPath];
      if (firstSync || (opts.prefer && bVal === undefined)) {
        if (opts.prefer === "here") goPush(hPath, undefined);
        else if (opts.prefer === "cloud") goPull(hPath, h);
        else plan.conflicts.push({ path: hPath, here: "added", cloud: "removed" });
      } else {
        plan.conflicts.push({ path: hPath, here: h === bVal ? "added" : "added", cloud: "removed" });
      }
      continue;
    }

    if (!hPath && cPath && bPath) {
      const c = cloud[cPath]!.sha256;
      const bVal = b[bPath];
      if (firstSync || (opts.prefer && bVal === undefined)) {
        if (opts.prefer === "here") goPush(cPath, c);
        else if (opts.prefer === "cloud") goPull(cPath, undefined);
        else plan.conflicts.push({ path: cPath, here: "removed", cloud: "added" });
      } else {
        plan.conflicts.push({ path: cPath, here: "removed", cloud: "added" });
      }
    }
  }

  if (hasCaseCollision) {
    plan.warnings.push("Some files differ only in letter case and were skipped so nothing is overwritten.");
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
  const byLow = new Map<string, Conflict[]>();
  for (const x of plan.conflicts) {
    const low = x.path.toLowerCase();
    const list = byLow.get(low);
    if (list) list.push(x);
    else byLow.set(low, [x]);
  }

  for (const [low, group] of byLow) {
    if (group.length === 2 && group[0]!.path !== group[1]!.path) {
      const picked = new Set(group.map((x) => choices[x.path]).filter((s): s is Side => Boolean(s)));
      if (picked.size !== 1) {
        // Neither chosen, or contradictory choices for the same case-folded path: keep unresolved.
        next.conflicts.push(...group);
        continue;
      }
      const side = [...picked][0]!;
      const hereItem = group.find((x) => x.here !== "removed");
      const cloudItem = group.find((x) => x.cloud !== "removed");
      if (hereItem && cloudItem) {
        if (side === "here") {
          const f = here[hereItem.path];
          const problem = pushProblem(f, hereItem.path, opts) ?? pushProblem(undefined, cloudItem.path, opts);
          if (problem) {
            next.blocked.push({ path: hereItem.path, to: "cloud", ...problem });
            next.blocked.push({ path: cloudItem.path, to: "cloud", ...problem });
          } else {
            next.push.push({ path: hereItem.path, change: hereItem.here, bytes: f?.bytes ?? 0, binary: f?.binary ?? false });
            next.push.push({ path: cloudItem.path, change: "removed", bytes: 0, binary: false });
          }
        } else {
          const f = cloud[cloudItem.path];
          next.pull.push({ path: cloudItem.path, change: cloudItem.cloud, bytes: f?.bytes ?? 0, binary: f?.binary ?? false });
          next.pull.push({ path: hereItem.path, change: "removed", bytes: 0, binary: false });
        }
        continue;
      }
    }

    for (const x of group) {
      const side = choices[x.path];
      if (!side) {
        next.conflicts.push(x);
        continue;
      }
      if (side === "here") {
        const f = here[x.path];
        const problem = pushProblem(f, x.path, opts);
        if (problem) next.blocked.push({ path: x.path, to: "cloud", ...problem });
        else {
          next.push.push({ path: x.path, change: x.here, bytes: f?.bytes ?? 0, binary: f?.binary ?? false });
          // Drop any opposite-casing pull that would collide on disk, and remove that casing on Cloud instead.
          const swapped: string[] = [];
          next.pull = next.pull.filter((item) => {
            if (item.path.toLowerCase() === low && item.path !== x.path && item.change !== "removed") {
              swapped.push(item.path);
              return false;
            }
            return true;
          });
          for (const p of swapped) {
            if (cloud[p] && !next.push.some((i) => i.path === p)) next.push.push({ path: p, change: "removed", bytes: 0, binary: false });
          }
        }
      } else {
        const f = cloud[x.path];
        next.pull.push({ path: x.path, change: x.cloud, bytes: f?.bytes ?? 0, binary: f?.binary ?? false });
        // If Cloud has an opposite-casing counterpart (not yet in pull), pull it alongside this removal so respell() runs.
        if (x.cloud === "removed" && here[x.path]) {
          const partner = Object.keys(cloud).find((p) => p.toLowerCase() === low && p !== x.path);
          if (partner && !next.pull.some((i) => i.path === partner)) {
            const pf = cloud[partner]!;
            const problem = pullProblem(partner);
            if (problem) next.blocked.push({ path: partner, to: "here", ...problem });
            else next.pull.push({ path: partner, change: "added", bytes: pf.bytes, binary: pf.binary });
          }
        }
      }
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
  const pushedSet = new Set(pushed);
  const pulledSet = new Set(pulled);
  const done = new Set([...pushed, ...pulled]);
  for (const path of new Set([...Object.keys(here), ...Object.keys(cloud), ...Object.keys(prev ?? {})])) {
    const h = here[path]?.sha256;
    const c = cloud[path]?.sha256;
    let agreed: string | undefined;
    if (pushedSet.has(path)) agreed = h;
    else if (pulledSet.has(path)) agreed = c;
    else if (h === c) agreed = h;
    else if (!done.has(path)) agreed = prev?.[path];
    if (agreed !== undefined) out[path] = agreed;
  }
  const byLow = new Map<string, string[]>();
  for (const p of Object.keys(out)) {
    const low = p.toLowerCase();
    const list = byLow.get(low);
    if (list) list.push(p);
    else byLow.set(low, [p]);
  }
  for (const paths of byLow.values()) {
    if (paths.length < 2) continue;
    const synced = paths.filter((p) => done.has(p));
    if (synced.length === 1) {
      for (const p of paths) if (p !== synced[0]) delete out[p];
    } else if (synced.length === 0) {
      const live = paths.filter((p) => p in here || p in cloud);
      if (live.length === 1) {
        for (const p of paths) if (p !== live[0]) delete out[p];
      }
    }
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
