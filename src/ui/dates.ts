/**
 * Dates and times on a named time zone's wall clock (the site's) and the instants they stand for,
 * with the label the Publish dialog shows: what the first load needs. The calendar's own helpers
 * (month grids, the time list, day and zone names) are in ui/calendar.ts, loaded with the pickers.
 * No browser needed, so both are tested directly.
 */

/** A calendar day. `m` is 1–12. */
export interface Day {
  y: number;
  m: number;
  d: number;
}

/** A wall-clock time in some zone. */
export interface Wall extends Day {
  h: number;
  mi: number;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** The interface's language (the browser's). */
export function uiLocale(): string {
  try {
    return new Intl.DateTimeFormat().resolvedOptions().locale;
  } catch {
    return "en";
  }
}

/** The browser's own time zone. */
export function localZone(): string {
  try {
    return new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/** Whether `zone` is a time zone this browser knows. */
export function validZone(zone: string | undefined | null): zone is string {
  if (!zone) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

const parts = new Map<string, Intl.DateTimeFormat>();
function partsIn(zone: string): Intl.DateTimeFormat {
  let f = parts.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    parts.set(zone, f);
  }
  return f;
}

/** The wall-clock time in `zone` at instant `t` (ms). */
export function wallOf(t: number, zone: string): Wall {
  const p: Record<string, number> = {};
  for (const x of partsIn(zone).formatToParts(new Date(t))) if (x.type !== "literal") p[x.type] = Number(x.value);
  return { y: p.year!, m: p.month!, d: p.day!, h: p.hour! % 24, mi: p.minute! };
}

/** How far `zone` is ahead of UTC at instant `t`, in minutes (Europe/Paris in July: 120). */
export function zoneOffset(t: number, zone: string): number {
  const s = Math.floor(t / 1000) * 1000;
  const p: Record<string, number> = {};
  for (const x of partsIn(zone).formatToParts(new Date(s))) if (x.type !== "literal") p[x.type] = Number(x.value);
  return Math.round((Date.UTC(p.year!, p.month! - 1, p.day!, p.hour! % 24, p.minute!, p.second!) - s) / 60000);
}

/**
 * The instant a wall-clock time in `zone` stands for. Asked again at the result, so a time across
 * a daylight-saving change lands right; a time the change skips moves forward with the clocks.
 */
export function instantOf(w: Wall, zone: string): number {
  const guess = Date.UTC(w.y, w.m - 1, w.d, w.h, w.mi);
  const first = guess - zoneOffset(guess, zone) * 60000;
  return guess - zoneOffset(first, zone) * 60000;
}

/** "2026-12-17". */
export function ymd(d: Day): string {
  return `${d.y}-${pad(d.m)}-${pad(d.d)}`;
}

/** "09:00". */
export function hm(w: { h: number; mi: number }): string {
  return `${pad(w.h)}:${pad(w.mi)}`;
}

/** A "YYYY-MM-DD" day, or null when the text is not a real date. */
export function parseDay(text: string | undefined | null): Day | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text ?? "");
  if (!m) return null;
  const d = { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) };
  const t = new Date(Date.UTC(d.y, d.m - 1, d.d));
  return t.getUTCFullYear() === d.y && t.getUTCMonth() === d.m - 1 && t.getUTCDate() === d.d ? d : null;
}

/** "HH:MM" as hours and minutes, or null. */
export function parseTime(text: string | undefined | null): { h: number; mi: number } | null {
  const m = /^(\d{2}):(\d{2})$/.exec(text ?? "");
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  return h < 24 && mi < 60 ? { h, mi } : null;
}

/** An instant from ISO text, or null. */
export function parseInstant(text: string | undefined | null): number | null {
  if (!text) return null;
  const t = Date.parse(text);
  return Number.isNaN(t) ? null : t;
}

/** Hours as `locale` writes them beside minutes: "09:00" on a 24-hour clock, "9:00 AM" on a 12-hour one. */
export function hourStyle(locale: string): "2-digit" | "numeric" {
  const cycle = new Intl.DateTimeFormat(locale, {
    hour: "numeric",
  }).resolvedOptions().hourCycle;
  return cycle === "h23" || cycle === "h24" ? "2-digit" : "numeric";
}

/** "Tue 17 Dec, 09:00": instant `t` on the wall clock of `zone`, as the interface writes it. */
export function dateTimeLabel(t: number, zone: string, locale = uiLocale(), now = Date.now()): string {
  const w = wallOf(t, zone);
  const year = w.y !== wallOf(now, zone).y;
  return new Intl.DateTimeFormat(locale, {
    weekday: "short",
    day: "numeric",
    month: "short",
    ...(year ? { year: "numeric" } : {}),
    hour: hourStyle(locale),
    minute: "2-digit",
    timeZone: zone,
  }).format(t);
}

/** The next whole hour at least an hour away, on the wall clock of `zone`, as ISO. */
export function inAnHourIn(zone: string, now = Date.now()): string {
  const t = now + 60 * 60 * 1000;
  const w = wallOf(t, zone);
  return new Date(instantOf({ ...w, mi: 0 }, zone) + (w.mi > 0 ? 60 * 60 * 1000 : 0)).toISOString();
}
