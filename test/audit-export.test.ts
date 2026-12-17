import { describe, expect, it } from "vitest";
import { auditFile, parseNdjson, toCsv } from "../src/lib/auditExport";

const ndjson = [
  JSON.stringify({ id: "a1", action: "entry.published", createdAt: "2026-12-14T10:00:00Z", actorId: "u1", resourceType: "entry", resourceId: "e1", diffSummary: { title: ["Old", "New, better"] } }),
  "",
  JSON.stringify({ id: "a2", action: "site.updated", createdAt: "2026-12-14T11:00:00Z", actorId: "u2", ipAddress: "203.0.113.9", note: '=HYPERLINK("x")' }),
].join("\n");

describe("the audit log export", () => {
  it("reads Core's NDJSON, skipping blank lines", () => {
    expect(parseNdjson(ndjson).map((r) => r.id)).toEqual(["a1", "a2"]);
  });

  it("writes CSV with the usual columns first, objects as JSON, quoting and formulas defused", () => {
    const csv = toCsv(parseNdjson(ndjson));
    const [head, first, second] = csv.trim().split("\r\n");
    expect(head).toBe("createdAt,action,actorId,resourceType,resourceId,ipAddress,diffSummary,id,note");
    expect(first).toBe('2026-12-14T10:00:00Z,entry.published,u1,entry,e1,,"{""title"":[""Old"",""New, better""]}",a1,');
    expect(second).toContain(`"'=HYPERLINK(""x"")"`);
  });

  it("names each file by its format and keeps NDJSON as Core wrote it", () => {
    expect(auditFile(ndjson, "csv", "audit-log-2026-12-14")).toMatchObject({ type: "text/csv", filename: "audit-log-2026-12-14.csv" });
    const json = auditFile(ndjson, "json");
    expect(json.filename).toBe("audit-log.json");
    expect(JSON.parse(json.text)).toHaveLength(2);
    expect(auditFile(ndjson, "ndjson").text).toBe(ndjson);
  });
});
