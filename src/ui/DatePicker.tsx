/**
 * Studio's own date and time pickers, never the browser's: a field showing the value as people
 * read it ("Tue 17 Dec, 09:00"), opening a calendar in a Popover (a month grid, ‹ › and Today,
 * days outside min and max greyed, arrow keys across days). DateTimePicker adds the time from a
 * 15-minute list (a Select) and works on the wall clock of a named time zone, the site's. Logic:
 * ui/dates.ts. Styles: styles/shell.css.
 */
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Button, Popover, cx } from "./controls";
import { Icon } from "./Icon";
import { Select, dataOf, type DataProps, type SelectItem } from "./Select";
import {
  addDays,
  addMonths,
  compareDays,
  dateTimeLabel,
  dayLabel,
  dayName,
  firstDayOfWeek,
  hm,
  instantOf,
  localZone,
  monthGrid,
  monthLabel,
  parseDay,
  parseInstant,
  timeLabel,
  timesOfDay,
  validZone,
  wallOf,
  weekdayNames,
  ymd,
  zoneOffset,
  zoneOffsetLabel,
  type Day,
} from "./calendar";

const same = (a: Day | null | undefined, b: Day | null | undefined) => Boolean(a && b && compareDays(a, b) === 0);

function clampDay(d: Day, min?: Day | null, max?: Day | null): Day {
  if (min && compareDays(d, min) < 0) return min;
  if (max && compareDays(d, max) > 0) return max;
  return d;
}

/** Tab and Shift+Tab stay inside a panel over the page. */
function cycleTab(e: KeyboardEvent<HTMLElement>) {
  if (e.key !== "Tab" || e.defaultPrevented) return;
  const items = [...e.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled):not([tabindex="-1"]), input:not(:disabled), [tabindex="0"]')].filter((el) => el.getClientRects().length > 0);
  if (!items.length) return;
  const first = items[0]!;
  const last = items[items.length - 1]!;
  if (e.shiftKey && document.activeElement === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault();
    first.focus();
  }
}

/**
 * A month of days to pick from. ← → move a day, ↑ ↓ a week, Home and End to the week's ends,
 * PageUp and PageDown a month (with Shift, a year); Enter or Space picks.
 */
export function Calendar({ value, onPick, min, max, today, autoFocus }: { value: Day | null; onPick: (d: Day) => void; min?: Day | null; max?: Day | null; today: Day; autoFocus?: boolean }) {
  const base = useId();
  const grid = useRef<HTMLTableElement>(null);
  const [focus, setFocus] = useState<Day>(() => clampDay(value ?? today, min, max));
  const moved = useRef(Boolean(autoFocus));
  const first = useMemo(() => firstDayOfWeek(), []);
  const names = useMemo(() => weekdayNames(first), [first]);
  const days = monthGrid(focus.y, focus.m, first);
  const out = (d: Day) => Boolean((min && compareDays(d, min) < 0) || (max && compareDays(d, max) > 0));
  const go = (d: Day) => {
    moved.current = true;
    setFocus(clampDay(d, min, max));
  };
  useEffect(() => {
    if (!moved.current) return;
    moved.current = false;
    grid.current?.querySelector<HTMLButtonElement>('button[tabindex="0"]')?.focus({ preventScroll: true });
  }, [focus]);
  const onKey = (e: KeyboardEvent) => {
    const wd = (weekday: number) => (weekday - (first % 7) + 7) % 7;
    const at = wd(new Date(Date.UTC(focus.y, focus.m - 1, focus.d)).getUTCDay());
    const next: Record<string, () => Day> = {
      ArrowLeft: () => addDays(focus, -1),
      ArrowRight: () => addDays(focus, 1),
      ArrowUp: () => addDays(focus, -7),
      ArrowDown: () => addDays(focus, 7),
      Home: () => addDays(focus, -at),
      End: () => addDays(focus, 6 - at),
      PageUp: () => addMonths(focus, e.shiftKey ? -12 : -1),
      PageDown: () => addMonths(focus, e.shiftKey ? 12 : 1),
    };
    const to = next[e.key];
    if (!to) return;
    e.preventDefault();
    go(to());
  };
  const pick = (d: Day) => {
    setFocus(d);
    onPick(d);
  };
  const month = (n: number) => {
    const d = clampDay(addMonths(focus, n), min, max);
    setFocus(d);
  };
  const prevOff = Boolean(min && compareDays(addMonths({ ...focus, d: 1 }, 0), { ...min, d: 1 }) <= 0);
  const nextOff = Boolean(max && compareDays({ ...focus, d: 1 }, { ...max, d: 1 }) >= 0);
  return (
    <div className="cal" data-calendar={ymd(focus).slice(0, 7)}>
      <div className="cal-head">
        <span className="cal-title" id={`${base}-title`} aria-live="polite">
          {monthLabel(focus.y, focus.m)}
        </span>
        <button type="button" className="cal-today" disabled={out(today)} onClick={() => pick(today)} data-cal-today="">
          Today
        </button>
        <button type="button" className="cal-nav" aria-label="Previous month" data-tip="Previous month" disabled={prevOff} onClick={() => month(-1)} data-cal-prev="">
          <Icon name="chevron-left" size={14} />
        </button>
        <button type="button" className="cal-nav" aria-label="Next month" data-tip="Next month" disabled={nextOff} onClick={() => month(1)} data-cal-next="">
          <Icon name="chevron-right" size={14} />
        </button>
      </div>
      <table ref={grid} className="cal-grid" role="grid" aria-labelledby={`${base}-title`} onKeyDown={onKey}>
        <thead>
          <tr>
            {names.map((n) => (
              <th key={n.long} scope="col" abbr={n.long}>
                {n.short}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {Array.from({ length: 6 }, (_, w) => (
            <tr key={w}>
              {days.slice(w * 7, w * 7 + 7).map((d) => {
                const chosen = same(d, value);
                return (
                  <td key={ymd(d)} role="gridcell" aria-selected={chosen}>
                    <button
                      type="button"
                      tabIndex={same(d, focus) ? 0 : -1}
                      className={cx("cal-day", d.m !== focus.m && "outside", same(d, today) && "today", chosen && "chosen")}
                      aria-label={dayName(d)}
                      aria-current={same(d, today) ? "date" : undefined}
                      disabled={out(d)}
                      onClick={() => pick(d)}
                      data-day={ymd(d)}
                    >
                      {d.d}
                    </button>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export interface DatePickerProps extends DataProps {
  /** "YYYY-MM-DD", or "" for none. */
  value: string;
  onChange: (value: string) => void;
  /** The first and last days that can be picked, "YYYY-MM-DD". */
  min?: string;
  max?: string;
  id?: string;
  label?: string;
  /** Shown while no day is set. Default "Choose a date". */
  placeholder?: string;
  /** A "Clear" button under the calendar, which sets "". */
  clearable?: boolean;
  disabled?: boolean;
  className?: string;
}

/** A day, from Studio's own calendar. */
export function DatePicker(props: DatePickerProps) {
  const { value, onChange, min, max, id, label, placeholder = "Choose a date", clearable, disabled, className, ...rest } = props;
  const trigger = useRef<HTMLButtonElement>(null);
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const day = parseDay(value);
  const today = wallOf(Date.now(), localZone());
  const close = (refocus = true) => {
    setAnchor(null);
    if (refocus) trigger.current?.focus({ preventScroll: true });
  };
  return (
    <>
      <button
        ref={trigger}
        type="button"
        id={id}
        className={cx("select-trigger", "select-field", "date-trigger", !day && "unset", className)}
        aria-haspopup="dialog"
        aria-expanded={anchor !== null}
        aria-label={label}
        disabled={disabled}
        onClick={() => (anchor ? close() : setAnchor(trigger.current!.getBoundingClientRect()))}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" && !anchor) {
            e.preventDefault();
            setAnchor(trigger.current!.getBoundingClientRect());
          }
        }}
        {...dataOf(rest)}
      >
        <Icon name="calendar" size={14} />
        <span className="select-value">{day ? dayLabel(day) : placeholder}</span>
      </button>
      {anchor && (
        <Popover anchor={{ x: anchor.left, y: anchor.top, w: anchor.width, h: anchor.height }} onClose={(why) => close(why !== "frame")} className="date-panel" label={label ?? "Choose a date"} within={trigger}>
          <div onKeyDown={cycleTab}>
            <Calendar
              value={day}
              today={today}
              min={parseDay(min)}
              max={parseDay(max)}
              autoFocus
              onPick={(d) => {
                onChange(ymd(d));
                close();
              }}
            />
            {clearable && value && (
              <div className="cal-foot">
                <Button
                  kind="outline"
                  size="sm"
                  onClick={() => {
                    onChange("");
                    close();
                  }}
                  data-cal-clear=""
                >
                  Clear
                </Button>
              </div>
            )}
          </div>
        </Popover>
      )}
    </>
  );
}

export interface DateTimePickerProps extends DataProps {
  /** An instant as ISO 8601 ("2026-12-17T08:00:00.000Z"), or "" for none. */
  value: string;
  /** Called with ISO 8601. */
  onChange: (value: string) => void;
  /** The zone whose wall clock the picker shows (the site's). Default: the browser's. */
  timeZone?: string;
  /** The earliest and latest instants, ISO 8601. */
  min?: string;
  max?: string;
  /** Minutes between the times offered. Default 15. */
  step?: number;
  id?: string;
  label?: string;
  /** Shown while nothing is set. Default "Choose a date and time". */
  placeholder?: string;
  disabled?: boolean;
  className?: string;
}

/** A day and a time on the wall clock of a time zone, from Studio's own calendar and time list. */
export function DateTimePicker(props: DateTimePickerProps) {
  const { value, onChange, timeZone, min, max, step = 15, id, label, placeholder = "Choose a date and time", disabled, className, ...rest } = props;
  const zone = validZone(timeZone) ? timeZone : localZone();
  const trigger = useRef<HTMLButtonElement>(null);
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const t = parseInstant(value);
  const wall = t === null ? null : wallOf(t, zone);
  const minT = parseInstant(min);
  const maxT = parseInstant(max);
  const minDay = minT === null ? null : wallOf(minT, zone);
  const maxDay = maxT === null ? null : wallOf(maxT, zone);
  const today = wallOf(Date.now(), zone);
  const times = timesOfDay(step);
  const time = wall ? hm(wall) : "09:00";
  const fits = (x: number) => (minT === null || x >= minT) && (maxT === null || x <= maxT);
  /** The instant of `day` at `at`, else the first time that day allowed. */
  const at = (day: Day, clock: string): number => {
    const [h, mi] = clock.split(":").map(Number) as [number, number];
    const x = instantOf({ ...day, h, mi }, zone);
    if (fits(x)) return x;
    for (const c of times) {
      const [ch, cm] = c.split(":").map(Number) as [number, number];
      const y = instantOf({ ...day, h: ch, mi: cm }, zone);
      if (fits(y)) return y;
    }
    return minT ?? x;
  };
  const set = (x: number) => onChange(new Date(x).toISOString());
  const day = wall ?? clampDay(today, minDay, maxDay);
  const options: SelectItem[] = [...new Set([...times, time])].sort().map((c) => {
    const [h, mi] = c.split(":").map(Number) as [number, number];
    return { value: c, label: timeLabel(c), disabled: !fits(instantOf({ ...day, h, mi }, zone)) };
  });
  const close = (refocus = true) => {
    setAnchor(null);
    if (refocus) trigger.current?.focus({ preventScroll: true });
  };
  const offset = zoneOffsetLabel(zone, t ?? Date.now());
  // The zone shows beside the time when this computer's clock differs from the site's.
  const foreign = zoneOffset(t ?? Date.now(), zone) !== zoneOffset(t ?? Date.now(), localZone());
  return (
    <>
      <button
        ref={trigger}
        type="button"
        id={id}
        className={cx("select-trigger", "select-field", "date-trigger", t === null && "unset", className)}
        aria-haspopup="dialog"
        aria-expanded={anchor !== null}
        aria-label={label}
        disabled={disabled}
        onClick={() => (anchor ? close() : setAnchor(trigger.current!.getBoundingClientRect()))}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" && !anchor) {
            e.preventDefault();
            setAnchor(trigger.current!.getBoundingClientRect());
          }
        }}
        data-value={value}
        {...dataOf(rest)}
      >
        <Icon name="calendar" size={14} />
        <span className="select-value">{t === null ? placeholder : dateTimeLabel(t, zone)}</span>
        {foreign && t !== null && <span className="select-meta">{offset}</span>}
      </button>
      {anchor && (
        <Popover anchor={{ x: anchor.left, y: anchor.top, w: anchor.width, h: anchor.height }} onClose={(why) => close(why !== "frame")} className="date-panel" label={label ?? "Choose a date and time"} within={trigger}>
          <div onKeyDown={cycleTab}>
            <Calendar value={wall} today={today} min={minDay} max={maxDay} autoFocus onPick={(d) => set(at(d, time))} />
            <div className="cal-foot">
              <span className="cal-foot-label">Time</span>
              <Select<string> size="sm" value={time} options={options} label="Time" search={false} onChange={(c) => set(at(day, c))} data-time-select="" />
              <span className="cal-zone" data-tip={`Times are in ${zone.replace(/_/g, " ")}`}>
                {offset}
              </span>
              <Button kind="primary" size="sm" onClick={() => close()} data-cal-done="">
                Done
              </Button>
            </div>
          </div>
        </Popover>
      )}
    </>
  );
}
