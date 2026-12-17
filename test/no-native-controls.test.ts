/**
 * Studio uses its own pickers everywhere (ui/Select.tsx, ui/DatePicker.tsx, ui/LanguageSelect.tsx):
 * never the browser's select, option or datalist, nor its date, time, month, week or colour inputs,
 * which look like the operating system and not like Studio. Tooltips are Studio's too (ui/Tooltip.tsx,
 * `data-tip`): never an element's own `title`, which the browser draws in the system's style.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "..");
const SRC = join(ROOT, "src");

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...sources(p));
    else if (/\.(tsx?|jsx?|mjs|html)$/.test(e.name)) out.push(p);
  }
  return out;
}

const NATIVE = "date|datetime-local|time|month|week|color";
/** What a native control looks like in source, and what to use instead. */
const RULES: [RegExp, string][] = [
  [/<select[\s>/]/, "a native <select>: use Select (ui/Select.tsx)"],
  [/<option[\s>/]/, "a native <option>: use Select's options"],
  [/<datalist[\s>/]/, "a native <datalist>: use Combobox (ui/Select.tsx)"],
  [new RegExp(`\\btype\\s*=\\s*\\{?\\s*["'\`](${NATIVE})["'\`]`), "a native date, time or colour input: use DatePicker or DateTimePicker (ui/DatePicker.tsx)"],
  [/createElement\(\s*["'`](select|option|datalist)["'`]/, "a native select made in code"],
  [/<(?!iframe\b)[a-z][a-z0-9]*\b[^<>]*\stitle=[{"']/, "a native tooltip (title): use data-tip, or data-tip-overflow for a truncated label"],
];

/** Every line of `text` that breaks a rule, as "file:line: why". */
function nativeControls(text: string, file = "source"): string[] {
  const found: string[] = [];
  text.split("\n").forEach((line, i) => {
    for (const [re, why] of RULES) if (re.test(line)) found.push(`${file}:${i + 1}: ${why}`);
  });
  return found;
}

describe("no native dropdowns, date inputs or tooltips", () => {
  it("recognises each kind of native control", () => {
    expect(nativeControls('<select id="x" value={v}>')).toHaveLength(1);
    expect(nativeControls("  <option value={1}>One</option>")).toHaveLength(1);
    expect(nativeControls("<datalist id={`${id}-models`}>")).toHaveLength(1);
    for (const t of ["date", "datetime-local", "time", "month", "week", "color"]) expect(nativeControls(`<input className="input" type="${t}" />`)).toHaveLength(1);
    expect(nativeControls('<input type={"date"} />')).toHaveLength(1);
    expect(nativeControls('input.type = "date";')).toHaveLength(1);
    expect(nativeControls('document.createElement("select")')).toHaveLength(1);
    expect(nativeControls('<button type="button" className="x" title={label} onClick={go}>')).toHaveLength(1);
    expect(nativeControls('<span className="media-name" title="Inspect">')).toHaveLength(1);
  });

  it("leaves Studio's own pickers and ordinary inputs alone", () => {
    expect(nativeControls('<Select<string> id="wh-preset" value={v} options={o} onChange={set} />')).toEqual([]);
    expect(nativeControls('<input type="text" /> <input type="number" /> <input type="checkbox" />')).toEqual([]);
    expect(nativeControls('{ type: "date", label: "Date", icon: "calendar" }')).toEqual([]);
    expect(nativeControls("e.currentTarget.select();")).toEqual([]);
    expect(nativeControls('<DateTimePicker value={at} data-schedule-at="" />')).toEqual([]);
    expect(nativeControls('<Modal title="New webhook" onClose={close}>')).toEqual([]);
    expect(nativeControls('<iframe title="Live preview of the site" src={src} />')).toEqual([]);
    expect(nativeControls('<span className="media-name" data-tip={a.filename} data-tip-overflow="">')).toEqual([]);
  });

  it("src/ has none", () => {
    const found = sources(SRC).flatMap((f) => nativeControls(readFileSync(f, "utf8"), relative(ROOT, f)));
    expect(found).toEqual([]);
  });
});
