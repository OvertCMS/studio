import { afterEach, describe, expect, it, vi } from "vitest";
import { inspectReferenceTool, reviewIssues, reviewNotes } from "../src/ai/tools/browser";
import { writeFileTool } from "../src/ai/tools/workspace";
import { desktop } from "../src/desktop/desktop";

afterEach(() => vi.restoreAllMocks());

const good = {
  head: { title: "Home", h1Count: 1, hasDescription: true, canonical: "https://a.com/", ogImage: "https://a.com/o.png", jsonLdErrors: [] },
  images: { broken: [], missingAlt: [], missingDimensions: [], oversizedOver300KB: [] },
  accessibility: { unlabeledInputs: [], lowContrast: [], smallTargets: [] },
};

describe("review_page", () => {
  it("passes a clean page and never passes one whose checks did not run", () => {
    expect(reviewIssues("desktop", good)).toEqual([]);
    expect(reviewNotes(good, good)).toEqual([]);
    expect(reviewIssues("mobile", { error: "Error: page gone" })).toEqual([expect.stringContaining("could not run")]);
  });

  it("names a missing title and heavy images as issues, a missing canonical and small targets as notes", () => {
    const bad = { ...good, head: { ...good.head, title: " ", canonical: null }, images: { ...good.images, oversizedOver300KB: [{}] }, accessibility: { ...good.accessibility, smallTargets: [{}, {}] } };
    expect(reviewIssues("desktop", bad)).toEqual(["desktop: missing page title", "desktop: 1 image(s) over 300 KB"]);
    expect(reviewNotes(bad, bad)).toEqual([expect.stringContaining("No canonical"), expect.stringContaining("2 tap target(s)")]);
  });

  it("flags motion, craft, and SEO/AEO lint issues and notes without breaking minimal fixtures", () => {
    const richBad = {
      ...good,
      seo: {
        canonicalTrailingSlashMismatch: true,
        jsonLdPlaceholders: ["block 1"],
        ogMissing: ["og:title"],
        twitterMissing: ["twitter:card"],
      },
      images: {
        ...good.images,
        heroLazy: ["/hero.jpg"],
        heroMissingFetchPriority: ["/hero.jpg"],
        belowFoldNotLazy: ["/card.jpg"],
      },
      motion: {
        transitionAll: [".btn"],
        layoutAnimations: [{ selector: ".box", property: "width" }],
        scaleZeroHidden: [{ selector: ".hero", text: "Hi" }],
        missingReducedMotion: true,
        nestedReveals: [".inner"],
        scrolledPastInvisible: [{ selector: ".late", text: "Later" }],
        revealFatigue: { dominant: "up", count: 4, total: 5, ratio: 0.8 },
      },
      craft: {
        skippedHeadings: [{ from: 1, to: 3, selector: "h3", text: "Jump" }],
        brokenSvgs: [{ selector: "svg" }],
        failedFonts: ["Display Sans"],
        missingHoverFocusFeedback: [{ selector: "button", text: "Go", missing: "hover" }],
        badDataCount: [{ selector: "span", value: "2026", reason: "year" }],
      },
    };
    const issues = reviewIssues("desktop", richBad);
    expect(issues).toEqual([
      'desktop: canonical URL ends with trailing slash (violates trailingSlash: "never")',
      "desktop: placeholder domain or email in JSON-LD (block 1)",
      "desktop: missing Open Graph meta tag(s) (og:title)",
      "desktop: missing Twitter meta tag(s) (twitter:card)",
      'desktop: hero/LCP image uses loading="lazy" (should be eager)',
      'desktop: hero/LCP image missing fetchpriority="high"',
      "desktop: 1 selector(s) using transition: all",
      "desktop: 1 element(s) animating layout properties (width/height/top/left/margin)",
      "desktop: 1 content element(s) hidden with scale(0)",
      "desktop: animated page missing @media (prefers-reduced-motion) rule",
      "desktop: 1 nested [data-reveal] inside [data-reveal]",
      "desktop: 1 scrolled-past [data-reveal] element(s) stuck at opacity 0",
      "desktop: 1 skipped heading level(s)",
      "desktop: 1 broken inline SVG(s) with zero bounding box",
    ]);
    const notes = reviewNotes(richBad, good);
    expect(notes).toEqual([
      expect.stringContaining("Over 75% of content sections (4/5)"),
      expect.stringContaining("1 declared web font(s) failed to load: Display Sans"),
      expect.stringContaining("1 interactive button(s)/link(s) missing :hover or :focus"),
      expect.stringContaining("1 [data-count] element(s) used on a year or currency price"),
      expect.stringContaining('1 below-the-fold image(s) missing loading="lazy"'),
    ]);
  });
});

describe("inspect_reference", () => {
  it("exposes a closed read schema and rejects malformed or non-http(s) URLs", async () => {
    expect(inspectReferenceTool.name).toBe("inspect_reference");
    expect(inspectReferenceTool.tier).toBe("read");
    expect(inspectReferenceTool.input_schema.additionalProperties).toBe(false);
    for (const bad of ["not-a-url", "file:///etc/passwd", "javascript:alert(1)", "data:text/html,hi"]) {
      await expect(inspectReferenceTool.run({} as never, { url: bad }), bad).rejects.toThrow(/URL|http/i);
    }
  });

  it("forwards deduplicated viewports, returns computed tokens and JPEG screenshots, and surfaces backend errors", async () => {
    const spy = vi.spyOn(desktop, "inspectReference").mockResolvedValueOnce({
      ok: true,
      url: "https://ref.example",
      finalUrl: "https://ref.example/",
      title: "Ref Studio",
      tokens: { fonts: { families: ["Instrument Serif"] } },
      screenshots: [
        { viewport: "desktop", position: "top", mimeType: "image/jpeg", dataBase64: "ZGVza3RvcA==", width: 1280, height: 800 },
        { viewport: "mobile", position: "mid", mimeType: "image/jpeg", dataBase64: "bW9iaWxl", width: 390, height: 844 },
      ],
    });
    const out = await inspectReferenceTool.run({} as never, {
      url: "https://ref.example",
      viewports: ["desktop", "desktop", "mobile"],
    });
    expect(spy).toHaveBeenCalledWith({ url: "https://ref.example/", viewports: ["desktop", "mobile"] });
    expect(out.images).toEqual([
      { mediaType: "image/jpeg", data: "ZGVza3RvcA==" },
      { mediaType: "image/jpeg", data: "bW9iaWxl" },
    ]);
    expect(out.output).toMatchObject({
      url: "https://ref.example",
      finalUrl: "https://ref.example/",
      title: "Ref Studio",
      tokens: { fonts: { families: ["Instrument Serif"] } },
    });

    spy.mockResolvedValueOnce({ ok: false, url: "http://127.0.0.1:47821/", error: "Blocked local or non-public reference URL." });
    await expect(inspectReferenceTool.run({} as never, { url: "http://127.0.0.1:47821/" })).rejects.toThrow(/Blocked local/);
  });

  it("flags above-the-fold opacity: 0 and overflow issues in reviewIssues", () => {
    const stuck = {
      ...good,
      horizontalOverflow: true,
      invisibleAboveFold: [{ selector: ".hero" }],
    };
    expect(reviewIssues("mobile", stuck)).toEqual([
      "mobile: horizontal overflow detected",
      "mobile: 1 above-the-fold element(s) stuck at opacity 0",
    ]);
  });
});

describe("write_file", () => {
  it("refuses a call with no content instead of emptying the file", async () => {
    await expect(Promise.resolve().then(() => writeFileTool.run({} as never, { path: "src/pages/index.astro" }))).rejects.toThrow(/content.*missing/);
  });
});
