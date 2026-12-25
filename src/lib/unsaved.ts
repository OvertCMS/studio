/**
 * What a person typed in Settings and has not saved. Each form says whether it holds any
 * (`useUnsaved`), and Settings asks before Esc, ×, a click outside, another tab or Back drops it
 * (pages/SettingsPage.tsx, with the router's leave guard).
 */
import { useEffect, useId } from "react";
import { setLeaveGuard } from "../router";

const dirty = new Set<string>();

export function setUnsaved(id: string, on: boolean) {
  if (on) dirty.add(id);
  else dirty.delete(id);
}
export const hasUnsaved = () => dirty.size > 0;
/** The edits no longer matter (their site was moved to Trash). */
export const dropUnsaved = () => dirty.clear();

/** This form has (or no longer has) unsaved edits. */
export function useUnsaved(on: boolean) {
  const id = useId();
  useEffect(() => {
    setUnsaved(id, on);
    return () => setUnsaved(id, false);
  }, [id, on]);
}

/** While the caller is mounted, leaving with unsaved edits calls `ask` with what to do if they agree. */
export function useLeaveGuard(ask: (proceed: () => void) => void) {
  // Set on every render: agreeing to leave one tab must not leave the next one unguarded.
  useEffect(() => {
    setLeaveGuard((proceed) => {
      if (!hasUnsaved()) return true;
      ask(() => {
        dropUnsaved();
        proceed();
      });
      return false;
    });
  });
  useEffect(() => () => setLeaveGuard(null), []);
}

/**
 * A form over a record that can change under it: fields the person has not touched follow the
 * record, and what they typed stays.
 */
export function rebaseDraft<T extends object>(draft: T, was: T, now: T): T {
  const out = { ...draft };
  for (const k of Object.keys(now) as (keyof T)[]) if (JSON.stringify(draft[k]) === JSON.stringify(was[k])) out[k] = now[k];
  return out;
}
