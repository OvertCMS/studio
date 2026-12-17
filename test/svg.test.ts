import { describe, expect, it } from "vitest";
import { sanitizeSvg } from "../src/lib/svg";

describe("site icons", () => {
  it("keeps drawing elements and presentation attributes", () => {
    const out = sanitizeSvg('<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M3 3h18"/><circle cx="12" cy="12" r="3"/></svg>');
    expect(out).toContain("<path");
    expect(out).toContain('d="M3 3h18"');
    expect(out).toContain('aria-hidden="true"');
  });
  it("drops scripts, handlers, links and foreign content", () => {
    const out = sanitizeSvg('<svg onload="alert(1)"><script>alert(1)</script><a href="javascript:x"><path d="M0 0"/></a><foreignObject><img src=x onerror=alert(1)></foreignObject><path style="background:url(x)" d="M1 1"/></svg>');
    expect(out).not.toMatch(/script|onload|onerror|javascript|foreignObject|<img|url\(/i);
  });
  it("refuses what is not an svg", () => {
    expect(sanitizeSvg("<img src=x>")).toBe("");
    expect(sanitizeSvg("just text")).toBe("");
  });
});
