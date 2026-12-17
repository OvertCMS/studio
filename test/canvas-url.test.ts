import { describe, expect, it } from "vitest";
import { canvasMissing, canvasUrlOf } from "../src/canvas/link";
import type { Store } from "../src/lib/store";
import { siteHref } from "../src/lib/routes";

const store = (canvasUrl: string | undefined, baseUrl: string | undefined) => ({ config: { canvasUrl }, site: baseUrl === undefined ? null : { baseUrl } }) as unknown as Store;

describe("finding the canvas", () => {
  it("uses <site address>/studio-canvas", () => {
    expect(canvasUrlOf(store(undefined, "https://example.com/"))).toBe("https://example.com/studio-canvas");
    expect(canvasUrlOf(store("", "http://localhost:4321"))).toBe("http://localhost:4321/studio-canvas");
  });
  it("prefers STUDIO_CANVAS_URL, and `off` means forms mode", () => {
    expect(canvasUrlOf(store("https://preview.example.com/studio-canvas", "https://example.com"))).toBe("https://preview.example.com/studio-canvas");
    for (const off of ["off", "none", "FALSE"]) expect(canvasUrlOf(store(off, "https://example.com"))).toBeNull();
  });
  it("has no canvas without an http(s) site address", () => {
    expect(canvasUrlOf(store(undefined, undefined))).toBeNull();
    expect(canvasUrlOf(store(undefined, "example.com"))).toBeNull();
    expect(canvasUrlOf(store(undefined, "javascript:alert(1)"))).toBeNull();
  });
  it("remembers nothing without storage", () => {
    expect(canvasMissing("https://example.com/studio-canvas")).toBe(false);
    expect(canvasMissing(null)).toBe(false);
  });
});

describe("site files", () => {
  it("resolves site paths against the site, never against Studio", () => {
    expect(siteHref(store(undefined, "https://example.com"), "/samples/a.webp")).toBe("https://example.com/samples/a.webp");
    expect(siteHref(store(undefined, undefined), "/samples/a.webp")).toBeUndefined();
    expect(siteHref(store(undefined, undefined), "//evil.example/a.png")).toBeUndefined();
    expect(siteHref(store(undefined, undefined), "https://cdn.example.com/a.png")).toBe("https://cdn.example.com/a.png");
  });
});
