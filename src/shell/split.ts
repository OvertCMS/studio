/**
 * Whether the chat and the Canvas stand side by side now: ChatPane.tsx's split says so while it
 * shows with the Canvas open. The shell (App.tsx) folds the sidebar away while that split shares a
 * window too tight for three panes.
 */
import { useSyncExternalStore } from "react";

let open = false;
const listeners = new Set<() => void>();

export function setSplitOpen(next: boolean) {
  if (next === open) return;
  open = next;
  for (const fn of listeners) fn();
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};

export const useSplitOpen = () => useSyncExternalStore(subscribe, () => open, () => false);
