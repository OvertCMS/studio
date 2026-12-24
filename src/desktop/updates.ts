/**
 * Built-in desktop auto-updater client (`src-tauri/src/updates.rs`).
 *
 * Subscribes to `{"type": "update", ...}` events on Studio's SSE stream and drives
 * `GET/POST /desktop-api/v1/update/*` for the sidebar update pill and Account menu.
 */
import { useEffect, useSyncExternalStore } from "react";
import { onDesktopEvent } from "./browser";
import { call, DesktopError, isDesktop } from "./desktop";

export type UpdateStatus = "idle" | "checking" | "upToDate" | "available" | "downloading" | "ready" | "installing" | "error";

export interface AppUpdateState {
  status: UpdateStatus;
  currentVersion: string;
  version: string | null;
  notes: string | null;
  percent: number | null;
  message: string | null;
  releasesUrl: string;
}

const INITIAL: AppUpdateState = {
  status: "idle",
  currentVersion: "",
  version: null,
  notes: null,
  percent: null,
  message: null,
  releasesUrl: "https://github.com/OvertCMS/studio/releases",
};

let state: AppUpdateState = INITIAL;
let loaded = false;
let wired = false;
const subs = new Set<() => void>();

function emit(next: AppUpdateState) {
  state = next;
  for (const fn of subs) fn();
}

function wire() {
  if (wired || !isDesktop()) return;
  wired = true;
  onDesktopEvent((ev) => {
    if (ev.type === "update") {
      emit({
        status: ev.status,
        currentVersion: ev.currentVersion,
        version: ev.version ?? null,
        notes: ev.notes ?? null,
        percent: typeof ev.percent === "number" ? ev.percent : null,
        message: ev.message ?? null,
        releasesUrl: ev.releasesUrl || INITIAL.releasesUrl,
      });
    }
  });
}

export async function refreshUpdateState(): Promise<AppUpdateState> {
  if (!isDesktop()) return state;
  try {
    const res = await call<AppUpdateState>("/update");
    loaded = true;
    emit(res);
    return res;
  } catch {
    return state;
  }
}

export async function checkForUpdates(): Promise<AppUpdateState> {
  if (!isDesktop()) return state;
  const res = await call<AppUpdateState>("/update/check", { method: "POST" });
  loaded = true;
  emit(res);
  return res;
}

export async function downloadUpdate(): Promise<AppUpdateState> {
  if (!isDesktop()) return state;
  const res = await call<AppUpdateState>("/update/download", { method: "POST" });
  emit(res);
  return res;
}

export async function installUpdate(force = false): Promise<{ busy?: boolean; message?: string }> {
  if (!isDesktop()) return {};
  try {
    await call<AppUpdateState>("/update/install", {
      method: "POST",
      body: JSON.stringify({ force }),
    });
    return {};
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Could not install the update.";
    if (err instanceof DesktopError && err.code === "update_busy") {
      return { busy: true, message: msg };
    }
    throw err;
  }
}

export function useAppUpdate(): AppUpdateState {
  const snap = useSyncExternalStore(
    (fn) => {
      subs.add(fn);
      return () => subs.delete(fn);
    },
    () => state,
  );
  useEffect(() => {
    if (!isDesktop()) return;
    wire();
    if (!loaded) void refreshUpdateState();
  }, []);
  return snap;
}
