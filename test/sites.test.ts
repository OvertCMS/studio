import { describe, expect, it } from "vitest";
import { SLUG_RULE, slugFromName } from "../src/shell/NewSite";
import { cloudCard, cloudSiteCard, updatedText } from "../src/pages/SitesPage";
import { pickInitialCloudStudioSite, type CloudProject, type CloudStudioSite } from "../src/lib/cloud";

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
    expect(cloudCard(p, null)).toMatchObject({ host: "field-notes.overtcms.app", liveUrl: "https://field-notes.overtcms.app", state: "Not published yet" });
    expect(cloudCard({ ...p, liveSiteUrl: "https://www.example.com" }, null)).toMatchObject({ host: "www.example.com", liveUrl: "https://www.example.com", state: "Live" });
  });

  it("keeps pure headless projects hidden from Studio initial selection and builds pure Studio site cards", () => {
    const headlessProject: CloudProject = {
      id: "p_docs", orgId: "o1", orgName: "Org", planTier: "free", name: "Docs Headless", slug: "docs", status: "running",
      primaryDomain: "docs.example.com", adminUrl: "https://docs.example.com/admin", deliveryUrl: "https://docs.example.com/delivery/v1",
      retention: { planTier: "free", retentionDays: 30, maxThreads: 25 },
    };
    // 0 Studio sites returned even though a headless project is running -> Studio lands on /sites (null)
    expect(pickInitialCloudStudioSite([], [headlessProject])).toBeNull();

    const studioSite: CloudStudioSite = {
      key: "p_docs:marketing",
      projectId: "p_docs",
      projectName: "Docs Headless",
      projectSlug: "docs",
      siteSlug: "marketing",
      name: "Marketing Site",
      status: "running",
      primaryDomain: "docs.example.com",
      adminUrl: "https://docs.example.com/admin",
      deliveryUrl: "https://docs.example.com/delivery/v1",
      liveSiteUrl: "https://marketing.example.com",
      retention: { planTier: "free", retentionDays: 30, maxThreads: 25 },
    };
    const picked = pickInitialCloudStudioSite([studioSite], [headlessProject]);
    expect(picked?.project.id).toBe("p_docs");
    expect(picked?.siteSlug).toBe("marketing");
    expect(cloudSiteCard(studioSite, "p_docs", "marketing")).toMatchObject({
      key: "p_docs:marketing",
      name: "Marketing Site",
      host: "marketing.example.com",
      liveUrl: "https://marketing.example.com",
      state: "Live",
      active: true,
    });
    expect(cloudSiteCard({ ...studioSite, liveSiteUrl: "" }, "p_docs", "marketing")).toMatchObject({
      key: "p_docs:marketing",
      name: "Marketing Site",
      liveUrl: null,
      state: "Not published yet",
    });
    expect(cloudSiteCard({ ...studioSite, liveSiteUrl: undefined }, "p_docs", "marketing").liveUrl).toBeNull();
  });
});
