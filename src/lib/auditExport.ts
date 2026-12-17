/**
 * The audit log in the format a person asked for. Core exports NDJSON (one record a line, with the
 * same filters as the list); CSV and JSON are made from it here, in the browser.
 */

export type AuditFormat = "csv" | "json" | "ndjson";

/** Columns first, in this order; any others follow, sorted. */
const FIRST = ["createdAt", "action", "actorType", "actorId", "actorEmail", "resourceType", "resourceId", "siteId", "ipAddress", "requestId", "idempotencyKey"];

export function parseNdjson(text: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    const v: unknown = JSON.parse(t);
    if (v && typeof v === "object" && !Array.isArray(v)) out.push(v as Record<string, unknown>);
  }
  return out;
}

/** One CSV cell (RFC 4180), with formula-looking text defused for spreadsheets. */
function cell(v: unknown): string {
  if (v === undefined || v === null) return "";
  let s = typeof v === "object" ? JSON.stringify(v) : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(rows: Record<string, unknown>[]): string {
  const keys = new Set<string>();
  for (const r of rows) for (const k of Object.keys(r)) keys.add(k);
  const cols = [...FIRST.filter((k) => keys.has(k)), ...[...keys].filter((k) => !FIRST.includes(k)).sort()];
  return [cols.join(","), ...rows.map((r) => cols.map((c) => cell(r[c])).join(","))].join("\r\n") + "\r\n";
}

/** The file to save for `format`, from Core's NDJSON export. */
export function auditFile(ndjson: string, format: AuditFormat, base = "audit-log"): { text: string; type: string; filename: string } {
  if (format === "ndjson") return { text: ndjson, type: "application/x-ndjson", filename: `${base}.ndjson` };
  const rows = parseNdjson(ndjson);
  if (format === "json") return { text: `${JSON.stringify(rows, null, 2)}\n`, type: "application/json", filename: `${base}.json` };
  return { text: toCsv(rows), type: "text/csv", filename: `${base}.csv` };
}
