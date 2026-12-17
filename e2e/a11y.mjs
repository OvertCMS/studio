/**
 * Accessibility checks the e2e run makes on every screen it visits, with no extra dependencies:
 *  - contrast: the WCAG 2.2 ratio of every visible text node against its effective background
 *    (4.5:1, or 3:1 for large text), computed in the page;
 *  - names: controls (buttons, links, fields, tabs, menu items…) with no accessible name, read from
 *    Chrome's own accessibility tree;
 *  - focus: whether the focused element shows a visible focus indicator.
 * The site's own canvas (an iframe on another origin) is the site's design, not Studio's, and is
 * not scanned.
 */

/** Text nodes that fail their contrast minimum, as `{ text, ratio, need, fg, bg, where }`. */
export function contrastScan(page) {
  return page.evaluate(() => {
    const cv = document.createElement("canvas");
    cv.width = cv.height = 1;
    const g = cv.getContext("2d", { willReadFrequently: true });
    const parse = (c) => {
      let m = /^rgba?\(([^)]+)\)$/.exec(c);
      if (m) {
        const v = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
        return [v[0], v[1], v[2], v[3] ?? 1];
      }
      m = /^color\(srgb ([^)]+)\)$/.exec(c);
      if (m) {
        const v = m[1].split(/[\s/]+/).filter(Boolean).map(Number);
        return [v[0] * 255, v[1] * 255, v[2] * 255, v[3] ?? 1];
      }
      g.clearRect(0, 0, 1, 1);
      g.fillStyle = "#000";
      g.fillStyle = c;
      g.fillRect(0, 0, 1, 1);
      const d = g.getImageData(0, 0, 1, 1).data;
      return [d[0], d[1], d[2], d[3] / 255];
    };
    const over = (top, under) => {
      const a = top[3] + under[3] * (1 - top[3]);
      if (a === 0) return [0, 0, 0, 0];
      return [0, 1, 2].map((i) => (top[i] * top[3] + under[i] * under[3] * (1 - top[3])) / a).concat(a);
    };
    const lum = ([r, gg, b]) => {
      const f = (v) => {
        v /= 255;
        return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * f(r) + 0.7152 * f(gg) + 0.0722 * f(b);
    };
    const ratio = (a, b) => {
      const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
      return (x + 0.05) / (y + 0.05);
    };
    const root = parse(getComputedStyle(document.documentElement).backgroundColor);
    const page = root[3] > 0 ? over(root, [255, 255, 255, 1]) : parse(getComputedStyle(document.body).backgroundColor)[3] > 0 ? over(parse(getComputedStyle(document.body).backgroundColor), [255, 255, 255, 1]) : [255, 255, 255, 1];
    /** The colour behind an element: its own and its ancestors' backgrounds, composited. Null when an image or gradient is behind it. */
    const backdrop = (el) => {
      const layers = [];
      for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
        const cs = getComputedStyle(n);
        if (cs.backgroundImage && cs.backgroundImage !== "none") return null;
        const c = parse(cs.backgroundColor);
        if (c[3] > 0) layers.push(c);
        if (c[3] >= 1) break;
      }
      let bg = page;
      for (let i = layers.length - 1; i >= 0; i--) bg = over(layers[i], bg);
      return bg;
    };
    const fades = (el) => {
      let o = 1;
      for (let n = el; n && n.nodeType === 1; n = n.parentElement) o *= Number(getComputedStyle(n).opacity);
      return o;
    };
    const disabled = (el) => Boolean(el.closest(":disabled, [aria-disabled='true'], [inert]"));
    const out = [];
    const seen = new Set();
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const W = innerWidth;
    const H = innerHeight;
    for (let t = walker.nextNode(); t; t = walker.nextNode()) {
      const text = t.textContent.replace(/\s+/g, " ").trim();
      if (!text) continue;
      const el = t.parentElement;
      if (!el || el.closest("svg, script, style, noscript")) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility !== "visible" || cs.display === "none") continue;
      const range = document.createRange();
      range.selectNodeContents(t);
      const r = [...range.getClientRects()].find((b) => b.width >= 2 && b.height >= 4 && b.bottom > 0 && b.right > 0 && b.top < H && b.left < W);
      if (!r) continue;
      // Covered by something else (a backdrop, a menu): not visible as is.
      const x = Math.min(W - 1, Math.max(0, r.left + Math.min(r.width / 2, 6)));
      const y = Math.min(H - 1, Math.max(0, r.top + r.height / 2));
      const top = document.elementFromPoint(x, y);
      if (!top || !(top === el || el.contains(top) || top.contains(el))) continue;
      if (disabled(el)) continue;
      const opacity = fades(el);
      if (opacity < 0.05) continue;
      const bg = backdrop(el);
      if (!bg) continue;
      const fgRaw = parse(cs.color);
      const fg = over([fgRaw[0], fgRaw[1], fgRaw[2], fgRaw[3] * opacity], bg);
      const size = parseFloat(cs.fontSize);
      const bold = Number(cs.fontWeight) >= 700;
      const large = size >= 24 || (bold && size >= 18.66);
      const need = large ? 3 : 4.5;
      const value = ratio(fg, bg);
      if (value + 0.005 >= need) continue;
      const hex = (c) => `#${c.slice(0, 3).map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`;
      const where = `${el.tagName.toLowerCase()}${el.className && typeof el.className === "string" ? `.${el.className.trim().split(/\s+/).slice(0, 2).join(".")}` : ""}`;
      const key = `${where}|${hex(fg)}|${hex(bg)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ text: text.slice(0, 40), ratio: Math.round(value * 100) / 100, need, fg: hex(fg), bg: hex(bg), size, where });
    }
    return out;
  });
}

const NAMED = new Set(["button", "link", "textbox", "searchbox", "combobox", "checkbox", "radio", "switch", "tab", "menuitem", "menuitemradio", "menuitemcheckbox", "option", "slider", "spinbutton", "listbox", "dialog"]);

/** Controls in Studio's own document with no accessible name, as short HTML snippets. */
export async function nameScan(page) {
  const cdp = await page.context().newCDPSession(page);
  try {
    const { nodes } = await cdp.send("Accessibility.getFullAXTree");
    const out = [];
    for (const n of nodes) {
      if (n.ignored || !NAMED.has(n.role?.value)) continue;
      if ((n.name?.value ?? "").trim()) continue;
      if (!n.backendDOMNodeId) continue;
      const { object } = await cdp.send("DOM.resolveNode", { backendNodeId: n.backendDOMNodeId }).catch(() => ({ object: null }));
      if (!object?.objectId) continue;
      const { result } = await cdp.send("Runtime.callFunctionOn", {
        objectId: object.objectId,
        returnByValue: true,
        functionDeclaration: "function () { const r = this.getBoundingClientRect(); return { html: this.outerHTML.replace(/\\s+/g, ' ').slice(0, 140), shown: r.width > 0 && r.height > 0 && getComputedStyle(this).visibility === 'visible' }; }",
      });
      if (result.value?.shown) out.push(`${n.role.value}: ${result.value.html}`);
    }
    return out;
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}

/** The focused element and whether it shows a focus indicator (an outline, or a ring on it or its field). */
export function focusState(page) {
  return page.evaluate(() => {
    const el = document.activeElement;
    if (!el || el === document.body) return { tag: "body", ring: false };
    const shows = (n) => {
      const cs = getComputedStyle(n);
      const outline = cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) >= 1;
      const ring = cs.boxShadow && cs.boxShadow !== "none";
      return outline || ring;
    };
    const ring = shows(el) || Boolean(el.parentElement && el.parentElement.matches(":focus-within") && shows(el.parentElement)) || Boolean(el.closest(".composer, .input-group, .field-control") && shows(el.closest(".composer, .input-group, .field-control")));
    const label = el.getAttribute("aria-label") || el.getAttribute("title") || el.textContent?.trim().slice(0, 30) || el.getAttribute("placeholder") || "";
    const data = [...el.attributes].filter((a) => a.name.startsWith("data-")).map((a) => a.name).slice(0, 2).join(" ");
    return { tag: el.tagName.toLowerCase(), label, data, ring };
  });
}
