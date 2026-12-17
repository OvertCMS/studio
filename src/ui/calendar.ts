/**
 * The calendar's helpers, for Studio's own pickers (ui/DatePicker.tsx, ui/TimeZoneSelect.tsx):
 * month grids, the week's first day, the 15-minute time list, day, month and zone names, and the
 * zones this browser knows. Loaded with the pickers; it re-exports ui/dates.ts.
 */
import { hm, hourStyle, parseTime, uiLocale, type Day } from "./dates";

export * from "./dates";

/** The day `n` days after `d` (before, when negative). */
export function addDays(d: Day, n: number): Day {
  const t = new Date(Date.UTC(d.y, d.m - 1, d.d + n));
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}

/** The same day `n` months later, kept inside the month (31 Jan + 1 month → 28 Feb). */
export function addMonths(d: Day, n: number): Day {
  const first = new Date(Date.UTC(d.y, d.m - 1 + n, 1));
  const y = first.getUTCFullYear();
  const m = first.getUTCMonth() + 1;
  return { y, m, d: Math.min(d.d, daysIn(y, m)) };
}

export function daysIn(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** -1, 0 or 1 as `a` is before, on or after `b`. */
export function compareDays(a: Day, b: Day): number {
  return Math.sign(a.y - b.y || a.m - b.m || a.d - b.d);
}

/** 0 for Sunday … 6 for Saturday. */
export function weekday(d: Day): number {
  return new Date(Date.UTC(d.y, d.m - 1, d.d)).getUTCDay();
}

/** The first day of the week in `locale`: 1 for Monday … 7 for Sunday (ISO). */
export function firstDayOfWeek(locale = uiLocale()): number {
  try {
    const l = new Intl.Locale(locale) as Intl.Locale & {
      getWeekInfo?: () => { firstDay: number };
      weekInfo?: { firstDay: number };
    };
    return l.getWeekInfo?.().firstDay ?? l.weekInfo?.firstDay ?? 1;
  } catch {
    return 1;
  }
}

/** Six weeks of days covering month `m` of `y`, starting on the week's first day (ISO 1–7). */
export function monthGrid(y: number, m: number, firstDay = 1): Day[] {
  const lead = (weekday({ y, m, d: 1 }) - (firstDay % 7) + 7) % 7;
  return Array.from({ length: 42 }, (_, i) => addDays({ y, m, d: 1 }, i - lead));
}

/** Times of day every `step` minutes: "00:00", "00:15" … "23:45". */
export function timesOfDay(step = 15): string[] {
  const out: string[] = [];
  for (let t = 0; t < 24 * 60; t += step) out.push(hm({ h: Math.floor(t / 60), mi: t % 60 }));
  return out;
}

/** "09:00" as the interface writes it ("9:00 AM" in American English). */
export function timeLabel(time: string, locale = uiLocale()): string {
  const t = parseTime(time);
  if (!t) return time;
  return new Intl.DateTimeFormat(locale, {
    hour: hourStyle(locale),
    minute: "2-digit",
    timeZone: "UTC",
  }).format(Date.UTC(2000, 0, 1, t.h, t.mi));
}

/** "Tue 17 Dec" (with the year when it is not this year's), as the interface writes it. */
export function dayLabel(d: Day, locale = uiLocale(), now = Date.now()): string {
  const year = d.y !== new Date(now).getUTCFullYear();
  return new Intl.DateTimeFormat(locale, {
    weekday: "short",
    day: "numeric",
    month: "short",
    ...(year ? { year: "numeric" } : {}),
    timeZone: "UTC",
  }).format(Date.UTC(d.y, d.m - 1, d.d));
}

/** "Tuesday 17 December 2026", for a screen reader. */
export function dayName(d: Day, locale = uiLocale()): string {
  return new Intl.DateTimeFormat(locale, {
    dateStyle: "full",
    timeZone: "UTC",
  }).format(Date.UTC(d.y, d.m - 1, d.d));
}

/** "December 2026". */
export function monthLabel(y: number, m: number, locale = uiLocale()): string {
  return new Intl.DateTimeFormat(locale, {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(Date.UTC(y, m - 1, 1));
}

/** The week's day names, starting on `firstDay`: short ("Mon") and long ("Monday"). */
export function weekdayNames(firstDay = 1, locale = uiLocale()): { short: string; long: string }[] {
  const short = new Intl.DateTimeFormat(locale, {
    weekday: "short",
    timeZone: "UTC",
  });
  const long = new Intl.DateTimeFormat(locale, {
    weekday: "long",
    timeZone: "UTC",
  });
  // 4 January 1970 was a Sunday.
  return Array.from({ length: 7 }, (_, i) => {
    const t = Date.UTC(1970, 0, 4 + ((firstDay + i) % 7));
    return { short: short.format(t), long: long.format(t) };
  });
}

/** "GMT+1": the zone's offset at instant `t`, short. */
export function zoneOffsetLabel(zone: string, t = Date.now(), locale = uiLocale()): string {
  try {
    const p = new Intl.DateTimeFormat(locale, {
      timeZone: zone,
      timeZoneName: "shortOffset",
    }).formatToParts(t);
    return p.find((x) => x.type === "timeZoneName")?.value ?? zone;
  } catch {
    return zone;
  }
}

/** The time zones this browser knows ("UTC" included), sorted. */
export function timeZones(): string[] {
  let zones: string[] = [];
  try {
    zones = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.("timeZone") ?? [];
  } catch {
    zones = [];
  }
  return [...new Set([...zones, "UTC"])].sort();
}
