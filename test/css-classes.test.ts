/** One class name, one component: a class two stylesheets define is two components sharing a name by accident. */
import { describe, expect, it } from "vitest";
// @ts-expect-error: a zero-dependency .mjs script without type declarations.
import { collisions, definedBy, selectorsOf } from "../scripts/css-classes.mjs";

describe("class names across stylesheets", () => {
  it("reads a rule as defining a class only when it styles that class on its own", () => {
    expect(definedBy(".site-item")).toBe("site-item");
    expect(definedBy("button.site-row:hover")).toBe("site-row");
    expect(definedBy(".msg-actions:not(.latest)")).toBe("msg-actions");
    expect(definedBy(".menu .site-row")).toBeNull();
    expect(definedBy(".btn.on")).toBeNull();
    expect(selectorsOf("@media (max-width: 9px) { .a, .b:hover { x: 1 } } @keyframes k { from { y: 0 } }")).toEqual([".a", ".b:hover"]);
  });

  it("no class is defined by two stylesheets (run scripts/css-classes.mjs to see where)", () => {
    expect(collisions()).toEqual([]);
  });
});
