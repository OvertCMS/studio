/** The logic behind Studio's own pickers: lists (ui/listbox.ts), dates (ui/dates.ts), languages (ui/languages.ts). */
import { describe, expect, it } from "vitest";
import { addDays, addMonths, compareDays, dateTimeLabel, firstDayOfWeek, hm, inAnHourIn, instantOf, monthGrid, parseDay, parseTime, timeLabel, timeZones, timesOfDay, wallOf, ymd, zoneOffset } from "../src/ui/calendar";
import { canonicalTag, endonym, languageName, languageOption, languageOptions, offerableTag } from "../src/ui/languages";
import { edge, filterItems, fold, optionsOf, step, typeAhead, type SelectItem } from "../src/ui/listbox";
import { inADay } from "../src/pages/PublishQueue";

const o = (label: string, extra: Partial<{ disabled: boolean; group: string; meta: string; keywords: string }> = {}) => ({ value: label.toLowerCase(), label, ...extra });

describe("Select lists", () => {
  const rows: SelectItem[] = [o("Africa/Lagos", { group: "Africa", meta: "GMT+1" }), o("Europe/London", { group: "Europe" }), "-", o("Français", { keywords: "French fr" }), o("New York", { disabled: true }), o("Newcastle")];

  it("searches label, meta, keywords and value, without accents or case, every word", () => {
    expect(optionsOf(filterItems(rows, "francais")).map((x) => x.label)).toEqual(["Français"]);
    expect(optionsOf(filterItems(rows, "french")).map((x) => x.label)).toEqual(["Français"]);
    expect(optionsOf(filterItems(rows, "gmt+1")).map((x) => x.label)).toEqual(["Africa/Lagos"]);
    expect(optionsOf(filterItems(rows, "new york")).map((x) => x.label)).toEqual(["New York"]);
    expect(filterItems(rows, "")).toHaveLength(rows.length);
    expect(filterItems(rows, "e").includes("-")).toBe(false);
    expect(fold("Ça Été")).toBe("ca ete");
  });

  it("moves over disabled rows and stops at the ends", () => {
    const list = optionsOf(rows);
    expect(step(list, 2, 1)).toBe(4);
    expect(step(list, 4, -1)).toBe(2);
    expect(step(list, 4, 1)).toBe(4);
    expect(step(list, 0, -1)).toBe(0);
    expect(step(list, -1, 1)).toBe(0);
    expect(step(list, 0, 9)).toBe(4);
    expect(edge(list, 1)).toBe(0);
    expect(edge([o("A", { disabled: true }), o("B"), o("C", { disabled: true })], -1)).toBe(1);
    expect(step([], 0, 1)).toBe(-1);
  });

  it("type-ahead jumps by prefix, cycles on a repeated letter and skips disabled rows", () => {
    const list = optionsOf(rows);
    expect(typeAhead(list, -1, "n")).toBe(4);
    expect(typeAhead(list, 0, "e")).toBe(1);
    expect(typeAhead(list, 1, "eu")).toBe(1);
    expect(typeAhead(list, 0, "fr")).toBe(2);
    expect(typeAhead(list, 0, "zz")).toBe(-1);
    const twins = [o("Alpha"), o("Apple"), o("Avocado")];
    expect(typeAhead(twins, 0, "a")).toBe(1);
    expect(typeAhead(twins, 1, "aa")).toBe(2);
    expect(typeAhead(twins, 2, "aaa")).toBe(0);
  });
});

describe("dates", () => {
  it("turns wall-clock times in a zone into instants and back, across daylight saving", () => {
    const summer = instantOf({ y: 2026, m: 7, d: 1, h: 9, mi: 0 }, "Europe/Paris");
    expect(new Date(summer).toISOString()).toBe("2026-07-01T07:00:00.000Z");
    const winter = instantOf({ y: 2026, m: 12, d: 17, h: 9, mi: 0 }, "Europe/Paris");
    expect(new Date(winter).toISOString()).toBe("2026-12-17T08:00:00.000Z");
    expect(wallOf(winter, "Europe/Paris")).toEqual({ y: 2026, m: 12, d: 17, h: 9, mi: 0 });
    expect(zoneOffset(winter, "Asia/Kolkata")).toBe(330);
    expect(new Date(instantOf({ y: 2026, m: 12, d: 17, h: 0, mi: 15 }, "Asia/Kathmandu")).toISOString()).toBe("2026-12-16T18:30:00.000Z");
    // 02:30 on the morning clocks go forward does not exist: it lands an hour on.
    const gap = instantOf({ y: 2026, m: 3, d: 29, h: 2, mi: 30 }, "Europe/Paris");
    expect(hm(wallOf(gap, "Europe/Paris"))).toBe("03:30");
  });

  it("reads and writes days and times", () => {
    expect(parseDay("2026-02-29")).toBeNull();
    expect(parseDay("2028-02-29")).toEqual({ y: 2028, m: 2, d: 29 });
    expect(parseDay("17/12/2026")).toBeNull();
    expect(parseTime("23:45")).toEqual({ h: 23, mi: 45 });
    expect(parseTime("24:00")).toBeNull();
    expect(ymd(addDays({ y: 2026, m: 12, d: 31 }, 1))).toBe("2027-01-01");
    expect(ymd(addMonths({ y: 2026, m: 1, d: 31 }, 1))).toBe("2026-02-28");
    expect(compareDays({ y: 2026, m: 12, d: 1 }, { y: 2026, m: 11, d: 30 })).toBe(1);
  });

  it("lays out six weeks from the week's first day", () => {
    const mon = monthGrid(2026, 12, 1);
    expect(mon).toHaveLength(42);
    expect(ymd(mon[0]!)).toBe("2026-11-30");
    const sun = monthGrid(2026, 12, 7);
    expect(ymd(sun[0]!)).toBe("2026-11-29");
    expect(firstDayOfWeek("en-GB")).toBe(1);
    expect(firstDayOfWeek("en-US")).toBe(7);
  });

  it("offers times every 15 minutes, written as the interface writes them", () => {
    const times = timesOfDay(15);
    expect(times).toHaveLength(96);
    expect(times[0]).toBe("00:00");
    expect(times.at(-1)).toBe("23:45");
    expect(timeLabel("09:00", "en-GB")).toBe("09:00");
    expect(timeLabel("13:30", "en-US")).toBe("1:30 PM");
  });

  it("labels an instant on the site's clock", () => {
    const t = Date.parse("2026-12-17T08:00:00Z");
    const now = Date.parse("2026-12-16T12:00:00Z");
    expect(dateTimeLabel(t, "Europe/Paris", "en-GB", now)).toBe("Thu 17 Dec, 09:00");
    expect(dateTimeLabel(t, "America/New_York", "en-GB", now)).toBe("Thu 17 Dec, 03:00");
    expect(dateTimeLabel(Date.parse("2027-01-04T08:00:00Z"), "Europe/Paris", "en-GB", now)).toContain("2027");
  });

  it("suggests the next whole hour an hour away, and a take-down a day later on a quarter hour", () => {
    const now = Date.parse("2026-12-16T10:20:00Z");
    expect(inAnHourIn("UTC", now)).toBe("2026-12-16T12:00:00.000Z");
    expect(inAnHourIn("Asia/Kolkata", now)).toBe("2026-12-16T11:30:00.000Z");
    expect(inADay("2026-12-16T12:00:00.000Z")).toBe("2026-12-17T12:00:00.000Z");
    expect(inADay("2026-12-16T12:07:00.000Z")).toBe("2026-12-17T12:15:00.000Z");
  });

  it("knows the time zones, UTC included", () => {
    const zones = timeZones();
    expect(zones).toContain("UTC");
    expect(zones).toContain("Europe/London");
  });
});

describe("languages", () => {
  it("canonicalises BCP 47 tags and refuses what is not one", () => {
    expect(canonicalTag("pt-br")).toBe("pt-BR");
    expect(canonicalTag("zh_hant")).toBe("zh-Hant");
    expect(canonicalTag("not a tag")).toBeNull();
    expect(canonicalTag("")).toBeNull();
  });

  it("offers typed tags whose language is known or a plain code, not words", () => {
    expect(offerableTag("fr-be")).toBe("fr-BE");
    expect(offerableTag("tlh")).toBe("tlh");
    expect(offerableTag("english")).toBeNull();
  });

  it("names a language in the interface's language and in its own", () => {
    expect(languageName("fr", "en")).toBe("French");
    expect(endonym("fr")).toBe("Français");
    const fr = languageOption("fr");
    expect(fr.value).toBe("fr");
    expect(fr.meta).toMatch(/Français · fr$/);
    expect(languageOption("en").meta).toMatch(/en$/);
  });

  it("puts the closest match first when searching, and keeps groups in order", () => {
    expect(optionsOf(filterItems(languageOptions(), "fran"))[0]!.value).toBe("fr");
    expect(optionsOf(filterItems(languageOptions(), "port"))[0]!.value).toBe("pt");
    expect(optionsOf(filterItems(languageOptions(), "pt-br"))[0]!.value).toBe("pt-BR");
    const grouped = optionsOf(filterItems([o("Zurich", { group: "Europe" }), o("Amsterdam", { group: "Europe" })], "r"));
    expect(grouped.map((x) => x.label)).toEqual(["Zurich", "Amsterdam"]);
  });

  it("lists the common languages once, sorted, with a current value kept", () => {
    const list = languageOptions(["fr", "x-custom"]);
    expect(new Set(list.map((l) => l.value)).size).toBe(list.length);
    expect(list.some((l) => l.value === "x-custom")).toBe(true);
    const labels = list.map((l) => l.label);
    expect([...labels].sort((a, b) => a.localeCompare(b))).toEqual(labels);
  });
});
