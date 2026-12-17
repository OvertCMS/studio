/**
 * Collection order: dragging an item in a list rewrites its order field as 10, 20, 30… in the
 * list's new order, so the site (which sorts by that field) shows exactly the list. Only items
 * whose number actually changes are written.
 */
import { move } from "./patch";
import type { Data } from "./types";

export function orderUpdates<T extends { id: string; data: Data }>(items: T[], from: number, to: number, field = "order"): { id: string; data: Data }[] {
  if (!items[from] || from === to) return [];
  return move(items, from, Math.max(0, Math.min(to, items.length - 1))).flatMap((e, i) =>
    e.data[field] === (i + 1) * 10 ? [] : [{ id: e.id, data: { ...e.data, [field]: (i + 1) * 10 } }],
  );
}
