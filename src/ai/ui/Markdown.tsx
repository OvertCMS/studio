/**
 * A small, safe Markdown renderer for the assistant's replies. It builds React elements, never
 * HTML strings: raw HTML in the text shows as text, and links open only for http(s) and mailto
 * addresses, in a new tab, with rel="noopener noreferrer". Covers what chat replies use:
 * paragraphs, headings, lists, quotes, fenced code, rules, inline code, bold, italic and links.
 */
import { createElement as h, Fragment, memo, useMemo, type ReactNode } from "react";

/** The address a link may open, or null: http(s) and mailto only, no control characters. */
export function safeHref(raw: string): string | null {
  const url = raw.trim();
  // Control characters and spaces can hide a scheme ("java\tscript:").
  if (!url || /[\u0000- \u007f-\u009f]/.test(url)) return null;
  if (/^https?:\/\/[^/]/i.test(url) || /^mailto:[^\s]+@/i.test(url)) return url;
  return null;
}

/** Inline Markdown: `code`, **bold**, *italic* / _italic_, [text](url) (a URL may hold one level of parentheses). */
export function inline(text: string, prefix = "i"): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(`+)([^`]+?)\1|\*\*([^*]+?)\*\*|__([^_]+?)__|\*([^*\s][^*]*?)\*|(?<![A-Za-z0-9])_([^_\s][^_]*?)_(?![A-Za-z0-9])|\[([^\]]+)\]\(((?:[^()\s]|\([^()\s]*\))+)(?:\s+"[^"]*")?\)/g;
  let last = 0;
  let idx = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const key = `${prefix}-${idx++}`;
    if (m[2] !== undefined) out.push(h("code", { key }, m[2]));
    else if (m[3] !== undefined || m[4] !== undefined) out.push(h("strong", { key }, ...inline(m[3] ?? m[4]!, `${key}b`)));
    else if (m[5] !== undefined || m[6] !== undefined) out.push(h("em", { key }, ...inline(m[5] ?? m[6]!, `${key}e`)));
    else if (m[7] !== undefined) {
      const href = safeHref(m[8]!);
      out.push(href ? h("a", { key, href, target: "_blank", rel: "noopener noreferrer" }, ...inline(m[7], `${key}a`)) : h(Fragment, { key }, ...inline(m[7], `${key}f`)));
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** Block Markdown to React elements with deterministic positional keys so streaming never remounts DOM nodes. */
export function renderMarkdown(source: string, prefix = "b"): ReactNode[] {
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
      const level = Math.min(6, heading[1]!.length + 2);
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
    if (/^\s*>/.test(line)) {
      flush();
      const qk = nextKey();
      const body: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i]!)) body.push(lines[i++]!.replace(/^\s*>\s?/, ""));
      out.push(h("blockquote", { key: qk }, ...renderMarkdown(body.join("\n"), `${qk}q`)));
      continue;
    }
    const bullet = /^\s*([-*+]|\d+[.)])\s+/.exec(line);
    if (bullet) {
      flush();
      const lk = nextKey();
      const ordered = /\d/.test(bullet[1]!);
      const items: string[][] = [];
      while (i < lines.length) {
        const l = lines[i]!;
        const b = /^\s*([-*+]|\d+[.)])\s+(.*)$/.exec(l);
        if (b && /\d/.test(b[1]!) === ordered) items.push([b[2]!]);
        else if (l.trim() && /^\s{2,}/.test(l) && items.length) items.at(-1)!.push(l.trim());
        else break;
        i++;
      }
      out.push(h(ordered ? "ol" : "ul", { key: lk }, ...items.map((it, idx) => h("li", { key: `${lk}-i${idx}` }, ...inline(it.join(" "), `${lk}-i${idx}`)))));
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

export const Markdown = memo(function Markdown({ text, className }: { text: string; className?: string }) {
  const nodes = useMemo(() => renderMarkdown(text), [text]);
  return h("div", { className: className ?? "ai-md" }, ...nodes);
});
