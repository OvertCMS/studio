import { useSyncExternalStore } from "react";
import type { ChatRuntime } from "../runtime";

const none = () => () => undefined;
const zero = () => 0;

/** Re-renders with the runtime (none before a chat's first message). */
export function useRuntime(rt: ChatRuntime | null) {
  useSyncExternalStore(rt ? rt.subscribe : none, rt ? rt.getVersion : zero);
  return rt;
}
