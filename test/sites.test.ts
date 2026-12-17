import { describe, expect, it } from "vitest";
import { SLUG_RULE, slugFromName } from "../src/shell/NewSite";
import { cloudCard, updatedText } from "../src/pages/SitesPage";
import type { CloudProject } from "../src/lib/cloud";

describe("New site", () => {
  it("makes the slug Cloud would make from a name", () => {
    expect(slugFromName("Acme Studio")).toBe("acme-studio");
    expect(slugFromName("  Café — Paris!  ")).toBe("caf-paris");
    expect(slugFromName("A")).toBe("site");
    expect(slugFromName("x".repeat(60))).toHaveLength(48);
    expect(slugFromName(`${"a".repeat(47)} b`)).toBe("a".repeat(47));
  });

  it("checks a custom slug as Cloud does", () => {
    for (const ok of ["abc", "my-site", "a1b2", "a".repeat(48)]) expect(SLUG_RULE.test(ok), ok).toBe(true);
    for (const bad of ["ab", "-abc", "abc-", "My-site", "my_site", "a".repeat(49)]) expect(SLUG_RULE.test(bad), bad).toBe(false);
  });
});

describe("All sites", () => {
  const now = Date.parse("2026-12-16T15:00:00Z");
  it("says when a site last changed in plain words", () => {
    expect(updatedText(undefined, now)).toBeNull();
    expect(updatedText("not a date", now)).toBeNull();
    expect(updatedText("2026-12-16T14:59:40Z", now)).toBe("Updated just now");
    expect(updatedText("2026-12-16T14:55:00Z", now)).toBe("Updated 5 min ago");
    expect(updatedText("2026-12-16T12:00:00Z", now)).toBe("Updated 3 h ago");
    expect(updatedText("2026-11-02T12:00:00Z", now)).toMatch(/^Updated (Nov 2|2 Nov)$/);
    expect(updatedText("2025-11-02T12:00:00Z", now)).toMatch(/2025/);
  });

  it("shows a Cloud site at its live address: a custom domain once it serves the site", () => {
    const p: CloudProject = {
      id: "p1", orgId: "o1", orgName: "Org", planTier: "starter", name: "Field Notes", slug: "field-notes", status: "running",
      primaryDomain: "field-notes.overtcms.app", adminUrl: "https://field-notes.overtcms.app/admin", deliveryUrl: "https://field-notes.overtcms.app/delivery/v1",
      retention: { planTier: "starter", retentionDays: 30, maxThreads: 50 },
    };
    expect(cloudCard(p, null)).toMatchObject({ host: "field-notes.overtcms.app", liveUrl: "https://field-notes.overtcms.app" });
    expect(cloudCard({ ...p, liveSiteUrl: "https://www.example.com" }, null)).toMatchObject({ host: "www.example.com", liveUrl: "https://www.example.com" });
  });
});
