/**
 * A small, safe Markdown renderer for the assistant's replies and Canvas Markdown previews. It
 * builds React elements, never HTML strings: raw HTML in the text shows as text, and links open
 * only for http(s) and mailto addresses, in a new tab, with rel="noopener noreferrer". Covers
 * paragraphs, headings, lists (including GFM task checkboxes), tables, quotes, fenced code, rules,
 * inline code, bold, italic, strikethrough and links.
 */
import { createElement as h, Fragment, memo, useMemo, useState, type ReactNode } from "react";

/** The address a link may open, or null: http(s) and mailto only, no control characters. */
export function safeHref(raw: string): string | null {
  const url = raw.trim();
  // Control characters and spaces can hide a scheme ("java\tscript:").
  if (!url || /[\u0000- \u007f-\u009f]/.test(url)) return null;
  if (/^https?:\/\/[^/]/i.test(url) || /^mailto:[^\s]+@/i.test(url)) return url;
  return null;
}

/** Splits optional leading YAML frontmatter (`---\nkey: value\n---`) into display pairs and body. */
export function splitFrontmatter(source: string): { meta: [string, string][]; body: string } {
  const clean = source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  if (!clean.startsWith("---\n")) return { meta: [], body: source };
  const end = clean.indexOf("\n---", 4);
  if (end < 0) return { meta: [], body: source };
  const after = clean.slice(end + 4);
  if (after && !after.startsWith("\n")) return { meta: [], body: source };
  const meta: [string, string][] = [];
  for (const rawLine of clean.slice(4, end).split("\n")) {
    const m = /^\s*([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(rawLine);
    if (!m) continue;
    const val = m[2]!.trim().replace(/^(['"])(.*)\1$/, "$2");
    if (val) meta.push([m[1]!, val]);
  }
  return { meta, body: after.replace(/^\n+/, "") };
}

/** Inline Markdown: `code`, **bold**, *italic* / _italic_, ~~strike~~, [text](url) (a URL may hold one level of parentheses). */
export function inline(text: string, prefix = "i"): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(`+)([^`]+?)\1|\*\*([^*]+?)\*\*|__([^_]+?)__|~~([^~]+?)~~|\*([^*\s][^*]*?)\*|(?<![A-Za-z0-9])_([^_\s][^_]*?)_(?![A-Za-z0-9])|\[([^\]]+)\]\(((?:[^()\s]|\([^()\s]*\))+)(?:\s+"[^"]*")?\)/g;
  let last = 0;
  let idx = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const key = `${prefix}-${idx++}`;
    if (m[2] !== undefined) out.push(h("code", { key }, m[2]));
    else if (m[3] !== undefined || m[4] !== undefined) out.push(h("strong", { key }, ...inline(m[3] ?? m[4]!, `${key}b`)));
    else if (m[5] !== undefined) out.push(h("del", { key }, ...inline(m[5], `${key}d`)));
    else if (m[6] !== undefined || m[7] !== undefined) out.push(h("em", { key }, ...inline(m[6] ?? m[7]!, `${key}e`)));
    else if (m[8] !== undefined) {
      const href = safeHref(m[9]!);
      out.push(href ? h("a", { key, href, target: "_blank", rel: "noopener noreferrer" }, ...inline(m[8], `${key}a`)) : h(Fragment, { key }, ...inline(m[8], `${key}f`)));
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** Splits a GFM table row into cells, keeping pipes inside inline code or escaped as `\|`. */
function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells: string[] = [];
  let cur = "";
  let inCode = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === "\\" && trimmed[i + 1] === "|") {
      cur += "|";
      i++;
    } else if (ch === "`") {
      inCode = !inCode;
      cur += ch;
    } else if (ch === "|" && !inCode) {
      cells.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

const TABLE_SEP = /^\s*\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)*\|?\s*$/;

function parseAligns(sepLine: string): ("left" | "center" | "right" | undefined)[] {
  return splitTableRow(sepLine).map((cell) => {
    const c = cell.trim();
    const l = c.startsWith(":");
    const r = c.endsWith(":");
    if (l && r) return "center";
    if (r) return "right";
    if (l) return "left";
    return undefined;
  });
}

function csvEscape(cell: string): string {
  const s = cell.replace(/\r?\n/g, " ");
  return /[",]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function htmlEscape(cell: string): string {
  return cell.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function TableCopyBar({ headers, rows }: { headers: string[]; rows: string[][] }) {
  const [copied, setCopied] = useState<string | null>(null);
  const flash = (kind: string) => {
    setCopied(kind);
    setTimeout(() => setCopied(null), 1300);
  };
  const copyMd = () => {
    const sep = headers.map(() => "---");
    const lines = [
      `| ${headers.join(" | ")} |`,
      `| ${sep.join(" | ")} |`,
      ...rows.map((r) => `| ${headers.map((_, i) => r[i] ?? "").join(" | ")} |`),
    ].join("\n");
    void navigator.clipboard?.writeText(lines).then(() => flash("MD"), () => undefined);
  };
  const copyCsv = () => {
    const lines = [
      headers.map(csvEscape).join(","),
      ...rows.map((r) => headers.map((_, i) => csvEscape(r[i] ?? "")).join(",")),
    ].join("\n");
    void navigator.clipboard?.writeText(lines).then(() => flash("CSV"), () => undefined);
  };
  const copyHtml = () => {
    const tableHtml = `<table><thead><tr>${headers.map((c) => `<th>${htmlEscape(c)}</th>`).join("")}</tr></thead><tbody>${rows
      .map((r) => `<tr>${headers.map((_, i) => `<td>${htmlEscape(r[i] ?? "")}</td>`).join("")}</tr>`)
      .join("")}</tbody></table>`;
    const plain = [headers.join("\t"), ...rows.map((r) => headers.map((_, i) => r[i] ?? "").join("\t"))].join("\n");
    if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
      const item = new ClipboardItem({
        "text/html": new Blob([tableHtml], { type: "text/html" }),
        "text/plain": new Blob([plain], { type: "text/plain" }),
      });
      void navigator.clipboard.write([item]).then(() => flash("Table"), () => undefined);
    } else {
      void navigator.clipboard?.writeText(tableHtml).then(() => flash("Table"), () => undefined);
    }
  };
  return h(
    "div",
    { className: "md-table-tools", "aria-label": "Copy table" },
    copied
      ? h("span", { className: "md-table-copied" }, `Copied ${copied}`)
      : h(
          Fragment,
          null,
          h("button", { type: "button", className: "md-table-btn", onClick: copyHtml, "data-tip": "Copy formatted table" }, "Copy table"),
          h("button", { type: "button", className: "md-table-btn", onClick: copyCsv, "data-tip": "Copy as CSV" }, "CSV"),
          h("button", { type: "button", className: "md-table-btn", onClick: copyMd, "data-tip": "Copy as Markdown" }, "MD"),
        ),
  );
}

const MAX_QUOTE_DEPTH = 16;

/** Block Markdown to React elements with deterministic positional keys so streaming never remounts DOM nodes. */
export function renderMarkdown(source: string, prefix = "b", headingOffset = 2, depth = 0): ReactNode[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const out: ReactNode[] = [];
  let i = 0;
  let blockIdx = 0;
  const nextKey = () => `${prefix}-${blockIdx++}`;
  const para: string[] = [];
  const flush = () => {
    if (!para.length) return;
    const pk = nextKey();
    const parts: ReactNode[] = [];
    para.forEach((l, n) => {
      if (n) parts.push(h("br", { key: `${pk}-br${n}` }));
      parts.push(...inline(l, `${pk}-l${n}`));
    });
    out.push(h("p", { key: pk }, ...parts));
    para.length = 0;
  };
  while (i < lines.length) {
    const line = lines[i]!;
    const fence = /^\s*(```|~~~)\s*([\w+-]*)\s*$/.exec(line);
    if (fence) {
      flush();
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.trim().startsWith(fence[1]!)) body.push(lines[i++]!);
      i++;
      out.push(h("pre", { key: nextKey(), "data-lang": fence[2] || undefined }, h("code", null, body.join("\n"))));
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      const hk = nextKey();
      const level = Math.min(6, Math.max(1, heading[1]!.length + headingOffset));
      out.push(h(`h${level}`, { key: hk }, ...inline(heading[2]!.replace(/\s*#+\s*$/, ""), hk)));
      i++;
      continue;
    }
    if (/^\s*([-*_])\s*(\1\s*){2,}$/.test(line)) {
      flush();
      out.push(h("hr", { key: nextKey() }));
      i++;
      continue;
    }
    if (/^\s*>/.test(line) && depth < MAX_QUOTE_DEPTH) {
      flush();
      const qk = nextKey();
      const body: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i]!)) body.push(lines[i++]!.replace(/^\s*>\s?/, ""));
      out.push(h("blockquote", { key: qk }, ...renderMarkdown(body.join("\n"), `${qk}q`, headingOffset, depth + 1)));
      continue;
    }
    // GFM pipe table: header row containing `|` followed by a separator row (`| --- | --- |`).
    if (line.includes("|") && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]!)) {
      const headers = splitTableRow(line);
      const aligns = parseAligns(lines[i + 1]!);
      if (headers.length >= 2 || line.trim().startsWith("|")) {
        flush();
        const tk = nextKey();
        i += 2;
        const rows: string[][] = [];
        while (i < lines.length && lines[i]!.trim() && lines[i]!.includes("|")) {
          rows.push(splitTableRow(lines[i]!));
          i++;
        }
        const cols = Math.max(headers.length, aligns.length);
        const normHeaders = Array.from({ length: cols }, (_, ci) => headers[ci] ?? "");
        out.push(
          h(
            "div",
            { key: tk, className: "md-table-wrap" },
            h(
              "table",
              null,
              h(
                "thead",
                null,
                h(
                  "tr",
                  null,
                  Array.from({ length: cols }, (_, ci) =>
                    h("th", { key: `${tk}-h${ci}`, style: aligns[ci] ? { textAlign: aligns[ci] } : undefined }, ...inline(headers[ci] ?? "", `${tk}-h${ci}`)),
                  ),
                ),
              ),
              rows.length
                ? h(
                    "tbody",
                    null,
                    ...rows.map((row, ri) =>
                      h(
                        "tr",
                        { key: `${tk}-r${ri}` },
                        Array.from({ length: cols }, (_, ci) =>
                          h("td", { key: `${tk}-r${ri}c${ci}`, style: aligns[ci] ? { textAlign: aligns[ci] } : undefined }, ...inline(row[ci] ?? "", `${tk}-r${ri}c${ci}`)),
                        ),
                      ),
                    ),
                  )
                : null,
            ),
            h(TableCopyBar, { headers: normHeaders, rows }),
          ),
        );
        continue;
      }
    }
    const bullet = /^(\s*)([-*+]|\d+[.)])\s+/.exec(line);
    if (bullet) {
      flush();
      const lk = nextKey();
      const baseIndent = bullet[1]!.length;
      const ordered = /\d/.test(bullet[2]!);
      const startNum = ordered ? Number.parseInt(bullet[2]!, 10) : 1;
      const items: { text: string[]; children: string[] }[] = [];
      while (i < lines.length) {
        const l = lines[i]!;
        const b = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(l);
        if (b) {
          const indent = b[1]!.length;
          if (indent === baseIndent && /\d/.test(b[2]!) === ordered) {
            items.push({ text: [b[3]!], children: [] });
          } else if (indent > baseIndent && items.length) {
            items.at(-1)!.children.push(l.slice(Math.min(indent, baseIndent + 2)));
          } else {
            break;
          }
        } else if (l.trim() && /^\s{2,}/.test(l) && items.length) {
          const last = items.at(-1)!;
          if (last.children.length) last.children.push(l.slice(Math.min(l.search(/\S/), baseIndent + 2)));
          else last.text.push(l.trim());
        } else {
          break;
        }
        i++;
      }
      let hasTasks = false;
      const listChildren = items.map((it, idx) => {
        const text = it.text.join(" ");
        const sub = it.children.length && depth < MAX_QUOTE_DEPTH ? renderMarkdown(it.children.join("\n"), `${lk}-s${idx}`, headingOffset, depth + 1) : [];
        const task = !ordered ? /^\[([ xX])\]\s+(.*)$/.exec(text) : null;
        if (task) {
          hasTasks = true;
          const done = task[1]!.toLowerCase() === "x";
          return h(
            "li",
            { key: `${lk}-i${idx}`, className: "md-task-item", "data-checked": done ? "true" : "false" },
            h("input", { type: "checkbox", checked: done, readOnly: true, disabled: true, "aria-label": done ? "Completed task" : "Open task" }),
            h("span", null, ...inline(task[2]!, `${lk}-i${idx}`)),
            ...sub,
          );
        }
        return h("li", { key: `${lk}-i${idx}` }, ...inline(text, `${lk}-i${idx}`), ...sub);
      });
      const listProps: Record<string, unknown> = { key: lk, className: hasTasks ? "md-task-list" : undefined };
      if (ordered && startNum > 1) listProps.start = startNum;
      out.push(h(ordered ? "ol" : "ul", listProps, ...listChildren));
      continue;
    }
    if (!line.trim()) {
      flush();
      i++;
      continue;
    }
    para.push(line);
    i++;
  }
  flush();
  return out;
}

export const Markdown = memo(function Markdown({ text, className, headingOffset = 2 }: { text: string; className?: string; headingOffset?: number }) {
  const nodes = useMemo(() => renderMarkdown(text, "b", headingOffset), [text, headingOffset]);
  return h("div", { className: className ?? "ai-md" }, ...nodes);
});
