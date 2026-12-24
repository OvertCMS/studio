/** The chat's Markdown: React elements only, never raw HTML; links only to http(s) and mailto. */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown, safeHref, splitFrontmatter } from "../src/ai/ui/Markdown";
import { isMarkdownDocPath, resolveMarkdownPath } from "../src/ai/ui/PreviewBrowser";

const html = (text: string, headingOffset?: number) => renderToStaticMarkup(createElement(Markdown, { text, ...(headingOffset !== undefined ? { headingOffset } : {}) }));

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

  it("renders GFM tables, task lists, strikethrough, and headingOffset=0 safely for Canvas documents", () => {
    const md = [
      "# Q1 Content Calendar",
      "",
      "| Week | Topic | Status |",
      "| :--- | :---: | ---: |",
      "| W1 | **Launch post** | `ready` |",
      "| W2 | ~~Old draft~~ `<script>x</script>` | [Brief](https://example.com/brief) |",
      "",
      "- [x] Outline key topics",
      "- [ ] Draft hero copy",
    ].join("\n");
    const out = html(md, 0);
    expect(out).toContain("<h1>Q1 Content Calendar</h1>");
    expect(out).toContain('<div class="md-table-wrap"><table><thead><tr>');
    expect(out).toContain('style="text-align:center"');
    expect(out).toContain('style="text-align:right"');
    expect(out).toContain("<strong>Launch post</strong>");
    expect(out).toContain("<del>Old draft</del>");
    expect(out).toContain("&lt;script&gt;x&lt;/script&gt;");
    expect(out).not.toContain("<script>");
    expect(out).toContain('class="md-task-list"');
    expect(out).toContain('data-checked="true"');
    expect(out).toContain('data-checked="false"');
    expect(out).toContain('type="checkbox"');
  });

  it("splits YAML frontmatter cleanly without breaking body markdown", () => {
    const res = splitFrontmatter("---\ntitle: \"Q1 Calendar\"\nowner: Editorial\n---\n\n# Calendar\nBody");
    expect(res.meta).toEqual([
      ["title", "Q1 Calendar"],
      ["owner", "Editorial"],
    ]);
    expect(res.body).toBe("# Calendar\nBody");
    expect(splitFrontmatter("# Just a heading")).toEqual({ meta: [], body: "# Just a heading" });
  });

  it("resolves workspace Markdown paths for Canvas preview tabs", () => {
    const files = ["README.md", "src/docs/content-calendar.md", "src/pages/index.astro"];
    expect(isMarkdownDocPath("README.md")).toBe(true);
    expect(isMarkdownDocPath("https://example.com/doc.md")).toBe(false);
    expect(resolveMarkdownPath("README.md", files)).toBe("README.md");
    expect(resolveMarkdownPath("/content-calendar.md", files)).toBe("src/docs/content-calendar.md");
    // Wrong subfolder must NOT silently match an unrelated root file of the same basename.
    expect(resolveMarkdownPath("other/README.md", files)).toBe("other/README.md");
    expect(resolveMarkdownPath("docs/new-plan.md", files)).toBe("docs/new-plan.md");
    expect(resolveMarkdownPath("/about", files)).toBeNull();
  });

  it("handles nested lists, short table separators, and extreme blockquote nesting safely", () => {
    const nested = html("- Parent\n  - Child A\n  - Child B\n\n| A | B |\n| - | - |\n| 1 | 2 |", 0);
    expect(nested).toContain("<ul><li>Parent<ul><li>Child A</li><li>Child B</li></ul></li></ul>");
    expect(nested).toContain("<table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>");

    const deepQuotes = "> ".repeat(2000) + "deep";
    expect(() => html(deepQuotes, 0)).not.toThrow();
    expect(html(deepQuotes, 0)).toContain("deep");
  });
});
