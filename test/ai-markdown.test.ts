/** The chat's Markdown: React elements only, never raw HTML; links only to http(s) and mailto. */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown, safeHref } from "../src/ai/ui/Markdown";

const html = (text: string) => renderToStaticMarkup(createElement(Markdown, { text }));

describe("safe Markdown", () => {
  it("shows raw HTML as text", () => {
    const out = html('<img src=x onerror="window.__pwned=1"> and <script>alert(1)</script>\n\n<iframe src="https://example.com"></iframe>');
    expect(out).not.toMatch(/<img|<script|<iframe/);
    expect(out).toContain("&lt;img src=x onerror=");
    expect(out).toContain("&lt;script&gt;");
  });

  it("links: http(s) and mailto open in a new tab without opener or referrer; anything else is plain text", () => {
    const out = html("[Docs](https://example.com/docs) · [Mail](mailto:hi@example.com) · [bad](javascript:alert(1)) · [data](data:text/html,hi) · [tab](java\tscript:x) · [rel](/admin)");
    expect(out).toContain('<a href="https://example.com/docs" target="_blank" rel="noopener noreferrer">Docs</a>');
    expect(out).toContain('<a href="mailto:hi@example.com" target="_blank" rel="noopener noreferrer">Mail</a>');
    expect(out).not.toMatch(/href="(javascript|data|\/admin)/i);
    expect(out).not.toContain("javascript:");
    expect(out).toContain("bad");
    // The link's own parentheses do not leak into the text.
    expect(out).not.toContain("bad)");
  });

  it("safeHref", () => {
    expect(safeHref("https://example.com/a_(b)")).toBe("https://example.com/a_(b)");
    expect(safeHref(" HTTP://example.com ")).toBe("HTTP://example.com");
    for (const bad of ["javascript:alert(1)", "JaVaScRiPt:alert(1)", "vbscript:x", "data:text/html,x", "//example.com", "/relative", "https:/x", "java\nscript:x", "mailto:nobody", "file:///etc/passwd"]) expect(safeHref(bad), bad).toBeNull();
  });

  it("renders what replies use: headings, lists, quotes, code, emphasis", () => {
    const out = html("## Done\n\n- **bold** and *italic*\n- `code`\n\n1. one\n2. two\n\n> quoted\n\n```js\nconst a = '<b>';\n```\n\n---");
    expect(out).toContain("<strong>bold</strong>");
    expect(out).toContain("<em>italic</em>");
    expect(out).toContain("<code>code</code>");
    expect(out).toMatch(/<ul>.*<li>/s);
    expect(out).toMatch(/<ol>.*<li>/s);
    expect(out).toContain("<blockquote>");
    expect(out).toContain("&lt;b&gt;");
    expect(out).toContain("<hr/>");
    expect(out).toMatch(/<h\d[^>]*>Done<\/h\d>/);
  });
});
