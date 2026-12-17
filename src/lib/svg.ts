/**
 * Icons a site sends in its canvas manifest are SVG strings from another origin. Studio never puts
 * them into its page as they are: the markup is read tag by tag and written again from an
 * allowlist of shape elements and presentation attributes. Text, styles, scripts, links, event
 * handlers, `url(...)` references and anything unknown are dropped. The result can only draw.
 */

const ELEMENTS = new Set(["svg", "g", "path", "circle", "ellipse", "rect", "line", "polyline", "polygon"]);
const ATTRIBUTES = new Set([
  "viewbox",
  "width",
  "height",
  "fill",
  "stroke",
  "stroke-width",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-miterlimit",
  "stroke-dasharray",
  "fill-rule",
  "clip-rule",
  "d",
  "cx",
  "cy",
  "r",
  "rx",
  "ry",
  "x",
  "y",
  "x1",
  "y1",
  "x2",
  "y2",
  "points",
  "transform",
  "opacity",
  "fill-opacity",
  "stroke-opacity",
]);
const SAFE_VALUE = /^[#a-z0-9\s.,%()\-+]*$/i;

const escapeAttr = (v: string) => v.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The SVG rebuilt from safe parts, or "" when it is not a usable SVG. */
export function sanitizeSvg(input: string | undefined | null): string {
  if (!input || typeof input !== "string" || input.length > 20000) return "";
  const tag = /<\s*(\/?)\s*([a-zA-Z][\w:-]*)([^<>]*?)(\/?)\s*>/g;
  const attr = /([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  const out: string[] = [];
  const stack: string[] = [];
  let skipDepth = 0;
  let sawSvg = false;
  for (let m = tag.exec(input); m; m = tag.exec(input)) {
    const closing = m[1] === "/";
    const name = m[2]!.toLowerCase();
    const selfClosing = m[4] === "/";
    const allowed = ELEMENTS.has(name);
    if (closing) {
      if (skipDepth > 0) {
        if (!allowed) skipDepth--;
        continue;
      }
      if (allowed && stack.at(-1) === name) {
        stack.pop();
        out.push(`</${name}>`);
      }
      continue;
    }
    if (!allowed || skipDepth > 0) {
      // Unknown elements are dropped with everything inside them.
      if (!selfClosing && !allowed) skipDepth++;
      continue;
    }
    if (name === "svg") sawSvg = true;
    else if (!sawSvg) return "";
    const attrs: string[] = [];
    for (let a = attr.exec(m[3] ?? ""); a; a = attr.exec(m[3] ?? "")) {
      const key = a[1]!.toLowerCase();
      const value = (a[2] ?? a[3] ?? a[4] ?? "").trim();
      if (!ATTRIBUTES.has(key)) continue;
      if (!SAFE_VALUE.test(value) || /url\s*\(|expression|javascript/i.test(value)) continue;
      attrs.push(`${key === "viewbox" ? "viewBox" : key}="${escapeAttr(value)}"`);
    }
    attr.lastIndex = 0;
    if (name === "svg") attrs.push('aria-hidden="true"', 'focusable="false"');
    out.push(`<${name}${attrs.length ? ` ${attrs.join(" ")}` : ""}${selfClosing ? "/>" : ">"}`);
    if (!selfClosing) stack.push(name);
  }
  if (!sawSvg) return "";
  while (stack.length) out.push(`</${stack.pop()}>`);
  return out.join("");
}

const cache = new Map<string, string>();

/** Sanitised once per distinct string. */
export function safeSvg(input: string): string {
  let s = cache.get(input);
  if (s === undefined) {
    s = sanitizeSvg(input);
    if (cache.size > 500) cache.clear();
    cache.set(input, s);
  }
  return s;
}
