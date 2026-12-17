/** TimeZoneSelect: a time zone from the searchable list of every zone the browser knows (ui/Select.tsx). */
import { Select, dataOf, type DataProps, type SelectItem, type SelectOption } from "./Select";
import { timeZones, zoneOffsetLabel } from "./calendar";

let zoneRows: SelectItem[] | null = null;

/** Every time zone, under its region, with its offset now ("GMT+1"); UTC first. */
export function timeZoneOptions(): SelectItem[] {
  if (zoneRows) return zoneRows;
  const now = Date.now();
  const rows: SelectOption[] = [];
  for (const z of timeZones()) {
    if (z === "UTC") continue;
    const cut = z.indexOf("/");
    const region = cut > 0 ? z.slice(0, cut) : "Other";
    const place = (cut > 0 ? z.slice(cut + 1) : z).split("/").reverse().join(", ").replace(/_/g, " ");
    rows.push({ value: z, label: place, meta: zoneOffsetLabel(z, now), group: region, keywords: z.replace(/_/g, " ") });
  }
  rows.sort((a, b) => (a.group === b.group ? 0 : a.group === "Other" ? 1 : b.group === "Other" ? -1 : a.group! < b.group! ? -1 : 1));
  zoneRows = [{ value: "UTC", label: "UTC", meta: "GMT", keywords: "coordinated universal time" }, "-", ...rows];
  return zoneRows;
}

/** A time zone, from the searchable list of every zone the browser knows. */
export function TimeZoneSelect(props: { value: string; onChange: (zone: string) => void; look?: "field" | "inline"; id?: string; label?: string; disabled?: boolean; className?: string } & DataProps) {
  const { value, onChange, look = "field", id, label, disabled, className, ...rest } = props;
  const base = timeZoneOptions();
  const known = base.some((o) => o !== "-" && o.value === value);
  const options: SelectItem[] = known || !value ? base : [{ value, label: value.replace(/_/g, " ") }, "-", ...base];
  return (
    <Select<string>
      value={value}
      options={options}
      onChange={onChange}
      look={look}
      id={id}
      label={label}
      disabled={disabled}
      className={className}
      display={value ? value.replace(/_/g, " ") : undefined}
      placeholder="Choose a time zone"
      searchPlaceholder="Search time zones"
      panelWidth={280}
      {...dataOf(rest)}
    />
  );
}
