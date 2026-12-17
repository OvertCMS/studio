import { describe, expect, it } from "vitest";
import { segmentedAsSelect } from "../src/ui/controls";

const opts = (...labels: string[]) => labels.map((label) => ({ value: label.toLowerCase(), label }));

describe("Segmented falls back to a select", () => {
  it("keeps two or three short choices side by side", () => {
    expect(segmentedAsSelect(opts("Left", "Right"))).toBe(false);
    expect(segmentedAsSelect(opts("Small", "Medium", "Large"))).toBe(false);
    expect(segmentedAsSelect(opts("Write", "Split", "Preview"))).toBe(false);
  });

  it("uses a select for more than three choices", () => {
    expect(segmentedAsSelect(opts("All", "Images", "Videos", "Other"))).toBe(true);
    // Ledger's Rows block, "Right column": five choices, 41 characters.
    expect(segmentedAsSelect(opts("Year range", "Metric", "Month and year", "Meta text", "Nothing"))).toBe(true);
  });

  it("uses a select when the labels run past 26 characters together", () => {
    expect(segmentedAsSelect(opts("Year range", "Month and year"))).toBe(false); // 24
    expect(segmentedAsSelect(opts("Year range", "Month and year", "None"))).toBe(true); // 28
    expect(segmentedAsSelect(opts("Sixteen letters!", "Ten letter"))).toBe(false); // 26: still fits
    expect(segmentedAsSelect(opts("Seventeen letters", "Ten letter"))).toBe(true); // 27
  });

  it("counts an icon label as two characters", () => {
    const icon = { type: "svg" } as unknown as string;
    expect(segmentedAsSelect([{ label: icon, title: "Grid" }, { label: icon, title: "List" }])).toBe(false);
    expect(segmentedAsSelect([{ label: icon, title: "A" }, { label: "Twenty-four characters!!", title: "B" }, { label: icon }])).toBe(true);
  });
});
