import { describe, expect, it } from "vitest";
import { asThemePair, contrast, parseColor, themeStylesheet, themeVariables, type RGB } from "../src/lib/theme";

/** How far a colour is from grey: 0 for ink, larger for a saturated blue. */
const chroma = (c: RGB) => Math.max(c[0], c[1], c[2]) - Math.min(c[0], c[1], c[2]);

describe("theme", () => {
  it("parses colours", () => {
    expect(parseColor("#fff")).toEqual([255, 255, 255, 1]);
    expect(parseColor("rgb(10 20 30 / 0.5)")).toEqual([10, 20, 30, 0.5]);
    expect(parseColor("hsl(0 100% 50%)")?.slice(0, 3)).toEqual([255, 0, 0]);
    expect(parseColor("url(javascript:alert(1))")).toBeNull();
  });
  it("takes only the site's accent, as a fill its text reads on", () => {
    const v = themeVariables({ background: "#ffffff", text: "#111111", muted: "#eeeeee", accent: "#ffff00" }, false)!;
    // The focus ring, switches and surfaces are Studio's own: a site never colours them.
    expect(Object.keys(v).sort()).toEqual(["--accent", "--accent-fg", "--accent-soft"]);
    expect(contrast(parseColor(v["--accent-fg"]!)!, parseColor(v["--accent"]!)!)).toBeGreaterThanOrEqual(4.5);
    // The site's own text on its accent is kept, and the fill gives way until it reads.
    const dark = themeVariables({ background: "#121211", text: "#ededec", accent: "#3080ff", accentText: "#ffffff" }, true)!;
    expect(dark["--accent-fg"]).toBe("#ffffff");
    expect(contrast(parseColor(dark["--accent-fg"]!)!, parseColor(dark["--accent"]!)!)).toBeGreaterThanOrEqual(4.5);
    // No accent: Studio's ink.
    expect(themeVariables({ background: "#fff", text: "#222" }, false)!["--accent"]).toBe("#1a1a1a");
    expect(themeVariables({ background: "#000", text: "#eee" }, true)!["--accent"]).toBe("#f0f0f0");
  });
  it("keeps a saturated accent vivid, in both themes", () => {
    for (const [dark, accent] of [[false, "#2563eb"], [true, "#3080ff"], [false, "#1668ff"]] as const) {
      const v = themeVariables({ background: dark ? "#0a0a0a" : "#ffffff", text: dark ? "#fafafa" : "#0a0a0a", accent, accentText: "#ffffff" }, dark)!;
      const fill = parseColor(v["--accent"])!;
      expect(chroma(fill), accent).toBeGreaterThan(chroma(parseColor(accent)!) * 0.6);
      // Still the site's hue: blue stays the strongest channel.
      expect(Math.max(...fill.slice(0, 3)), accent).toBe(fill[2]);
    }
    // A readable accent is used exactly as the site gives it.
    expect(themeVariables({ background: "#ffffff", text: "#0a0a0a", accent: "#2563eb", accentText: "#ffffff" }, false)!["--accent"]).toBe("#2563eb");
  });
  it("refuses a palette with unreadable text", () => {
    expect(themeVariables({ background: "#ffffff", text: "#fefefe" }, false)).toBeNull();
  });
  it("only takes colours from a manifest", () => {
    expect(asThemePair({ light: { background: "#fff", text: "#000", accent: "red;}body{x:y" } })).toEqual({ light: { background: "#fff", text: "#000" }, dark: undefined });
    expect(asThemePair("nope")).toBeNull();
    const css = themeStylesheet({ light: { background: "#fff", text: "#000" } });
    expect(css).toContain("--accent:");
    // Studio's surfaces stay its own.
    expect(css).not.toMatch(/--(bg|fg|panel|muted|border)\b/);
    expect(css).not.toContain("}body{");
  });
});
