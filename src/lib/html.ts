/**
 * Rich text (rich_html fields) is shown in an editable area inside Studio's own page, so it is
 * rebuilt from an allowlist first: text-level formatting, headings, lists, quotes, code and links
 * to http(s), mailto, tel or site paths. Everything else is unwrapped to its text.
 */
const BLOCK = new Set(["P", "H2", "H3", "H4", "UL", "OL", "LI", "BLOCKQUOTE", "PRE", "HR", "BR"]);
const INLINE = new Set(["STRONG", "B", "EM", "I", "U", "S", "CODE", "A", "SUB", "SUP", "MARK"]);
const SAFE_HREF = /^(https?:|mailto:|tel:|\/|#)/i;

function rebuild(node: Node, doc: Document): Node[] {
  if (node.nodeType === 3) return [doc.createTextNode(node.textContent ?? "")];
  if (node.nodeType !== 1) return [];
  const el = node as Element;
  const children = [...el.childNodes].flatMap((c) => rebuild(c, doc));
  const tag = el.tagName.toUpperCase();
  if (!BLOCK.has(tag) && !INLINE.has(tag)) return children;
  const out = doc.createElement(tag === "B" ? "strong" : tag === "I" ? "em" : tag.toLowerCase());
  if (tag === "A") {
    const href = (el.getAttribute("href") ?? "").trim();
    if (!SAFE_HREF.test(href)) return children;
    out.setAttribute("href", href);
    if (/^https?:/i.test(href)) out.setAttribute("rel", "noopener noreferrer");
  }
  out.append(...children);
  return [out];
}

export function sanitizeRichHtml(html: string): string {
  if (typeof DOMParser === "undefined") return "";
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, "text/html");
  const target = document.implementation.createHTMLDocument("");
  const wrap = target.createElement("div");
  wrap.append(...[...doc.body.childNodes].flatMap((n) => rebuild(n, target)));
  return wrap.innerHTML;
}

/** Plain text of rich HTML, for counters and summaries. */
export function richText(html: string): string {
  return html.replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
}
