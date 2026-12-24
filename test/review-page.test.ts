import { describe, expect, it } from "vitest";
import { reviewIssues, reviewNotes } from "../src/ai/tools/browser";
import { writeFileTool } from "../src/ai/tools/workspace";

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
});

describe("write_file", () => {
  it("refuses a call with no content instead of emptying the file", async () => {
    await expect(Promise.resolve().then(() => writeFileTool.run({} as never, { path: "src/pages/index.astro" }))).rejects.toThrow(/content.*missing/);
  });
});
