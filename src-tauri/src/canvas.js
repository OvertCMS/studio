// The Canvas's own script, in every page its browser opens (before the page's scripts, top frame
// only). It keeps what the page logs and fetches, lets "Point to ask" pick an element, carries out
// the AI's clicks and typing, and hands Studio's shortcuts (⌘K, ⌘R…) back to Studio. Nothing of it
// shows in the page unless asked, and the page cannot reach Studio through it: it only posts
// keys and picks to the app, with a key valid for this launch.
(() => {
  "use strict";
  if (window.top !== window || window.__overtCanvas) return;
  const CFG = __OVERT_CANVAS__;
  const page = Math.random().toString(36).slice(2, 10);
  const nativeFetch = window.fetch ? window.fetch.bind(window) : null;
  const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
  const one = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

  // ------------------------------------------------------------------ messages to Studio
  let seq = 0;
  const outbox = [];
  function send(msg) {
    const item = { msg: { ...msg, canvas: CFG.id, page, seq: ++seq }, sent: false, at: Date.now() };
    outbox.push(item);
    if (outbox.length > 40) outbox.shift();
    if (!nativeFetch) return;
    try {
      // The key travels in the body, never in the address (pages can list the addresses fetched).
      nativeFetch(CFG.post, { method: "POST", mode: "no-cors", credentials: "omit", cache: "no-store", keepalive: true, body: JSON.stringify({ ...item.msg, k: CFG.key }) }).then(
        () => (item.sent = true),
        () => undefined,
      );
    } catch {
      // The page's policy may forbid it: Studio collects the message itself (drain).
    }
  }
  /** What could not be posted (a page's Content-Security-Policy): Studio picks it up. */
  function drain() {
    const old = Date.now() - 800;
    const out = outbox.filter((i) => !i.sent && i.at < old).map((i) => i.msg);
    for (const i of outbox) if (i.at < old) i.sent = true;
    return out;
  }

  // ------------------------------------------------------------------ console
  const logs = [];
  let logSeq = 0;
  const show = (v) => {
    if (typeof v === "string") return v;
    if (v instanceof Error) return v.stack || `${v.name}: ${v.message}`;
    if (v instanceof Element) return `<${v.tagName.toLowerCase()}${v.id ? `#${v.id}` : ""}>`;
    try {
      const seen = new WeakSet();
      return JSON.stringify(v, (_k, x) => {
        if (typeof x === "object" && x) {
          if (seen.has(x)) return "[Circular]";
          seen.add(x);
        }
        return typeof x === "bigint" ? `${x}n` : typeof x === "function" ? `[Function ${x.name || ""}]` : x;
      }) ?? String(v);
    } catch {
      return String(v);
    }
  };
  function log(level, text) {
    logs.push({ n: ++logSeq, level, text: clip(text, 4000), at: Date.now(), url: location.href });
    if (logs.length > 400) logs.shift();
    if (level === "error") send({ type: "error", text: clip(text, 300) });
  }
  for (const level of ["log", "info", "warn", "error", "debug"]) {
    const orig = console[level];
    if (typeof orig !== "function") continue;
    console[level] = function (...args) {
      try {
        log(level, args.map(show).join(" "));
      } catch {
        // Never break the page's own logging.
      }
      return orig.apply(this, args);
    };
  }
  window.addEventListener(
    "error",
    (e) => {
      const t = e.target;
      if (t && t !== window && t instanceof Element) {
        const src = t.currentSrc || t.src || t.href || "";
        log("error", `Failed to load ${t.tagName.toLowerCase()} ${src}`);
        return;
      }
      log("error", `${e.message || "Error"}${e.filename ? ` (${e.filename}:${e.lineno}:${e.colno})` : ""}${e.error && e.error.stack ? `\n${e.error.stack}` : ""}`);
    },
    true,
  );
  window.addEventListener("unhandledrejection", (e) => log("error", `Unhandled promise rejection: ${show(e.reason)}`));

  // ------------------------------------------------------------------ network
  const net = [];
  let netSeq = 0;
  let inflight = 0;
  let lastActivity = Date.now();
  const record = (r) => {
    net.push({ n: ++netSeq, ...r });
    if (net.length > 400) net.shift();
  };
  const absolute = (u) => {
    try {
      return new URL(u, location.href).href;
    } catch {
      return String(u);
    }
  };
  if (nativeFetch) {
    window.fetch = function (input, init) {
      const url = absolute(typeof input === "string" || input instanceof URL ? input : input && input.url);
      const method = ((init && init.method) || (input && typeof input === "object" && "method" in input && input.method) || "GET").toUpperCase();
      const start = performance.now();
      inflight++;
      lastActivity = Date.now();
      const done = (status, error) => {
        inflight = Math.max(0, inflight - 1);
        lastActivity = Date.now();
        record({ kind: "fetch", method, url, status, error, ms: Math.round(performance.now() - start), at: Date.now() });
      };
      return nativeFetch(input, init).then(
        (res) => {
          done(res.status, res.ok ? undefined : res.statusText || undefined);
          return res;
        },
        (err) => {
          done(0, show(err));
          throw err;
        },
      );
    };
  }
  const XHR = window.XMLHttpRequest;
  if (XHR) {
    const open = XHR.prototype.open;
    const sendX = XHR.prototype.send;
    XHR.prototype.open = function (method, url, ...rest) {
      this.__overt = { method: String(method || "GET").toUpperCase(), url: absolute(url) };
      return open.call(this, method, url, ...rest);
    };
    XHR.prototype.send = function (...args) {
      const meta = this.__overt;
      if (meta) {
        const start = performance.now();
        inflight++;
        lastActivity = Date.now();
        this.addEventListener("loadend", () => {
          inflight = Math.max(0, inflight - 1);
          lastActivity = Date.now();
          record({ kind: "xhr", method: meta.method, url: meta.url, status: this.status, error: this.status ? undefined : "failed", ms: Math.round(performance.now() - start), at: Date.now() });
        });
      }
      return sendX.apply(this, args);
    };
  }
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (e.initiatorType === "fetch" || e.initiatorType === "xmlhttprequest") continue;
        if (String(e.name).startsWith(CFG.post)) continue;
        record({ kind: e.initiatorType || "resource", method: "GET", url: e.name, status: e.responseStatus || undefined, ms: Math.round(e.duration), size: e.transferSize || undefined, at: Date.now() });
      }
    }).observe({ type: "resource", buffered: true });
  } catch {
    // Older WebKit: resources are not listed.
  }
  let lastMutation = Date.now();
  const watchDom = () => {
    try {
      new MutationObserver(() => (lastMutation = Date.now())).observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
    } catch {
      // No document yet.
    }
  };
  if (document.documentElement) watchDom();
  else document.addEventListener("readystatechange", watchDom, { once: true });

  // ------------------------------------------------------------------ the page's own UI, hidden
  // Astro's dev toolbar stays on (it tags each element with its source file for "Point to ask"),
  // but out of sight: the Canvas is the site as visitors see it.
  const hideToolbar = () => {
    if (document.getElementById("overt-canvas-style")) return;
    const style = document.createElement("style");
    style.id = "overt-canvas-style";
    style.textContent = "astro-dev-toolbar{display:none!important}";
    (document.head || document.documentElement).appendChild(style);
  };
  if (document.documentElement) hideToolbar();
  document.addEventListener("DOMContentLoaded", hideToolbar, { once: true });

  // ------------------------------------------------------------------ keys Studio answers to
  const STUDIO_KEYS = new Set(["k", "n", "o", "\\", ",", "p", "r", "t", "w", ".", "[", "]", "l", "-", "_", "=", "+", "0"]);
  window.addEventListener("keydown", (e) => {
    if (!e.isTrusted || e.defaultPrevented) return;
    if (picking && e.key === "Escape") return;
    const mod = e.metaKey || e.ctrlKey;
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    if ((mod && !e.altKey && STUDIO_KEYS.has(k)) || (e.key === "Escape" && !mod)) {
      if (e.key !== "Escape") e.preventDefault();
      send({ type: "key", key: e.key, code: e.code, meta: e.metaKey, ctrl: e.ctrlKey, shift: e.shiftKey, alt: e.altKey });
    }
  });

  // Moves within the page (pushState) that the browser does not announce.
  const moved = () => send({ type: "nav", url: location.href, title: document.title });
  for (const fn of ["pushState", "replaceState"]) {
    const orig = history[fn];
    history[fn] = function (...args) {
      const r = orig.apply(this, args);
      queueMicrotask(moved);
      return r;
    };
  }
  window.addEventListener("popstate", moved);
  window.addEventListener("hashchange", moved);

  // Tell Studio when the user clicks inside the page so Studio's address bar blurs and re-centers.
  let lastFocusPing = 0;
  window.addEventListener(
    "pointerdown",
    () => {
      if (picking) return;
      const now = Date.now();
      if (now - lastFocusPing < 120) return;
      lastFocusPing = now;
      send({ type: "focus" });
    },
    true,
  );

  // ------------------------------------------------------------------ what is on the page
  const refs = new WeakMap();
  const byRef = new Map();
  let refSeq = 0;
  const refOf = (el) => {
    let r = refs.get(el);
    if (!r) {
      r = `e${++refSeq}`;
      refs.set(el, r);
    }
    byRef.set(r, new WeakRef(el));
    if (byRef.size > 1000) {
      for (const [k, wr] of byRef) {
        const target = wr.deref();
        if (!target || !target.isConnected) byRef.delete(k);
      }
    }
    return r;
  };
  const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "META", "LINK", "HEAD", "ASTRO-DEV-TOOLBAR"]);
  const LANDMARK = { HEADER: "banner", FOOTER: "contentinfo", NAV: "navigation", MAIN: "main", ASIDE: "complementary", FORM: "form", DIALOG: "dialog", ARTICLE: "article", TABLE: "table", UL: "list", OL: "list", LI: "listitem", FIGURE: "figure", DETAILS: "group", SUMMARY: "button", BLOCKQUOTE: "blockquote" };
  function roleOf(el) {
    const explicit = el.getAttribute("role");
    if (explicit) return explicit.split(/\s+/)[0];
    const tag = el.tagName;
    if (tag === "A") return el.hasAttribute("href") ? "link" : null;
    if (tag === "BUTTON") return "button";
    if (/^H[1-6]$/.test(tag)) return "heading";
    if (tag === "IMG") return "img";
    if (tag === "P") return "paragraph";
    if (tag === "TEXTAREA") return "textbox";
    if (tag === "SELECT") return el.multiple ? "listbox" : "combobox";
    if (tag === "INPUT") {
      const t = (el.type || "text").toLowerCase();
      if (t === "hidden") return null;
      if (["button", "submit", "reset", "image"].includes(t)) return "button";
      if (t === "checkbox" || t === "radio") return t;
      if (t === "range") return "slider";
      if (t === "search") return "searchbox";
      return "textbox";
    }
    if (tag === "SECTION" && (el.getAttribute("aria-label") || el.getAttribute("aria-labelledby") || el.id)) return "region";
    if (tag === "VIDEO" || tag === "AUDIO") return tag.toLowerCase();
    if (tag === "IFRAME") return "iframe";
    if (tag === "HR") return "separator";
    if (el.isContentEditable && el.getAttribute("contenteditable") !== null) return "textbox";
    return LANDMARK[tag] || null;
  }
  function hidden(el) {
    if (el.hidden || el.getAttribute("aria-hidden") === "true") return true;
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || cs.visibility === "collapse") return true;
    if (cs.display === "contents") return false;
    const r = el.getBoundingClientRect();
    return r.width === 0 && r.height === 0 && cs.overflow !== "visible";
  }
  function nameOf(el) {
    const by = el.getAttribute("aria-labelledby");
    if (by) {
      const t = by
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent || "")
        .join(" ");
      if (one(t)) return one(t);
    }
    const label = el.getAttribute("aria-label") || (el.tagName === "IMG" ? el.getAttribute("alt") : null);
    if (label != null && one(label)) return one(label);
    if (el.labels && el.labels.length) return one([...el.labels].map((l) => l.textContent).join(" "));
    if (el.tagName === "INPUT" && ["button", "submit", "reset"].includes(el.type)) return one(el.value);
    const text = one(el.innerText || el.textContent || "");
    if (text) return text;
    return one(el.getAttribute("title") || el.getAttribute("placeholder") || "");
  }
  const sourceOf = (el) => {
    const file = el.getAttribute("data-astro-source-file");
    if (!file) return null;
    const loc = el.getAttribute("data-astro-source-loc");
    return `${file.replace(CFG.root || "\u0000", "").replace(/^\/+/, "")}${loc ? `:${loc.split(":")[0]}` : ""}`;
  };
  /** The file and line that rendered an element: its own tag, else (once, where it changes) its nearest tagged parent's. */
  function sourceTag(el, opts) {
    if (!opts.sources) return "";
    const own = sourceOf(el);
    let src = own;
    for (let n = el.parentElement; !src && n; n = n.parentElement) src = sourceOf(n);
    if (!src || (!own && src === opts.lastSource)) return "";
    opts.lastSource = src;
    return ` {${src}}`;
  }
  function line(el, role, depth, opts) {
    const bits = [`${"  ".repeat(depth)}- ${role}`];
    const name = nameOf(el);
    const leaf = ["link", "button", "heading", "paragraph", "img", "textbox", "searchbox", "checkbox", "radio", "combobox", "listbox", "slider", "summary", "listitem", "blockquote"].includes(role);
    if (name && (leaf || name.length <= 80)) bits.push(JSON.stringify(clip(name, role === "paragraph" || role === "listitem" || role === "blockquote" ? 180 : 100)));
    bits.push(`[ref=${refOf(el)}]`);
    if (role === "heading") bits.push(`[level=${el.tagName.slice(1) || el.getAttribute("aria-level") || "2"}]`);
    if (el.tagName === "A" && el.getAttribute("href")) bits.push(`→ ${el.getAttribute("href")}`);
    if (role === "textbox" || role === "searchbox" || role === "combobox" || role === "slider") {
      if ("value" in el) bits.push(`value=${JSON.stringify(clip(String(el.value), 80))}`);
      if (el.getAttribute("placeholder")) bits.push(`placeholder=${JSON.stringify(el.getAttribute("placeholder"))}`);
    }
    if (role === "checkbox" || role === "radio") bits.push(el.checked ? "[checked]" : "[unchecked]");
    if (el.disabled) bits.push("[disabled]");
    if (document.activeElement === el && el !== document.body) bits.push("[focused]");
    return bits.join(" ") + sourceTag(el, opts);
  }
  function outline(opts = {}) {
    const root = opts.selector ? document.querySelector(opts.selector) : document.body;
    if (!root) throw new Error(`Nothing on the page matches ${opts.selector}`);
    const max = opts.maxChars || 16000;
    const lines = [];
    let size = 0;
    let cut = false;
    const walk = (el, depth) => {
      if (cut) return;
      for (const child of el.children) {
        if (cut) return;
        if (SKIP.has(child.tagName) || child.id === "overt-canvas-pick") continue;
        if (hidden(child)) continue;
        const role = roleOf(child);
        if (role === "paragraph" || role === "heading" || role === "link" || role === "button" || role === "img" || role === "textbox" || role === "searchbox" || role === "checkbox" || role === "radio" || role === "combobox" || role === "slider") {
          const l = line(child, role, depth, opts);
          lines.push(l);
          size += l.length + 1;
          if (role === "paragraph" || role === "link" || role === "button") {
            // Their own links and buttons still count (a paragraph with a link in it).
            for (const inner of child.querySelectorAll("a[href],button,input,select,textarea")) {
              if (hidden(inner)) continue;
              const r = roleOf(inner);
              if (!r || inner === child) continue;
              const il = line(inner, r, depth + 1, opts);
              lines.push(il);
              size += il.length + 1;
            }
          }
        } else if (role) {
          const l = line(child, role, depth, opts);
          lines.push(l);
          size += l.length + 1;
          walk(child, depth + 1);
        } else {
          // A plain container: its own text (not in a child element) shows as text.
          let own = "";
          for (const n of child.childNodes) if (n.nodeType === 3) own += n.textContent;
          own = one(own);
          if (own && child.children.length === 0) {
            const l = `${"  ".repeat(depth)}- text ${JSON.stringify(clip(own, 180))} [ref=${refOf(child)}]${sourceTag(child, opts)}`;
            lines.push(l);
            size += l.length + 1;
          } else walk(child, depth);
        }
        if (size > max) cut = true;
      }
    };
    walk(root, 0);
    const doc = document.scrollingElement || document.documentElement;
    return {
      url: location.href,
      title: document.title,
      viewport: { width: innerWidth, height: innerHeight, scrollY: Math.round(scrollY), scrollHeight: doc.scrollHeight },
      outline: lines.join("\n") + (cut ? `\n… (cut at ${max} characters: pass a selector to see one part)` : ""),
      errorOverlay: errorOverlay(),
    };
  }
  /** Where the page is and how far down, with the dev server's error, if it shows one. */
  function where() {
    const doc = document.scrollingElement || document.documentElement;
    return { url: location.href, title: document.title, viewport: { width: innerWidth, height: innerHeight, scrollY: Math.round(scrollY), scrollHeight: doc.scrollHeight }, errorOverlay: errorOverlay() };
  }
  /** The dev server's error overlay (a broken component, a syntax error), as text. */
  function errorOverlay() {
    const el = document.querySelector("vite-error-overlay, astro-dev-overlay");
    if (!el) return null;
    const root = el.shadowRoot || el;
    return clip(one(root.textContent || ""), 3000) || "The dev server shows an error overlay.";
  }

  // ------------------------------------------------------------------ acting on the page
  function find(t) {
    if (t.ref) {
      const el = byRef.get(t.ref)?.deref();
      if (!el || !el.isConnected) throw new Error(`${t.ref} is no longer on the page (it changed or moved): take a new snapshot.`);
      return el;
    }
    if (t.selector) {
      const el = document.querySelector(t.selector);
      if (!el) throw new Error(`Nothing on the page matches ${t.selector}`);
      return el;
    }
    if (t.text) {
      const want = one(t.text).toLowerCase();
      const all = [...document.querySelectorAll("a,button,input,select,textarea,summary,label,[role],[onclick],h1,h2,h3,h4,h5,h6,p,li,span,div,td,th,img")].filter((e) => !hidden(e));
      const score = (e) => {
        const n = nameOf(e).toLowerCase();
        if (!n) return 0;
        if (n === want) return 3;
        if (n.startsWith(want)) return 2;
        if (n.includes(want)) return 1;
        return 0;
      };
      let best = null;
      let bestScore = 0;
      for (const e of all) {
        const s = score(e) + (["A", "BUTTON", "INPUT", "SELECT", "TEXTAREA", "SUMMARY"].includes(e.tagName) || e.getAttribute("role") ? 0.5 : 0);
        // The innermost element with that text, so a click lands on the link and not its section.
        if (s > bestScore || (s === bestScore && s > 0 && best && best.contains(e))) {
          best = e;
          bestScore = s;
        }
      }
      if (!best || bestScore < 1) throw new Error(`No element on the page reads “${t.text}”`);
      return best;
    }
    if (typeof t.x === "number" && typeof t.y === "number") {
      const el = document.elementFromPoint(t.x, t.y);
      if (!el) throw new Error(`Nothing at ${t.x}, ${t.y}`);
      return el;
    }
    throw new Error("Say which element: a ref from browser_snapshot, a CSS selector or its text.");
  }
  const describe = (el) => {
    const role = roleOf(el) || el.tagName.toLowerCase();
    const name = clip(nameOf(el), 80);
    return `${role}${name ? ` “${name}”` : ""}`;
  };
  function center(el) {
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), r };
  }
  function pointer(type, el, x, y, extra = {}) {
    const init = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, view: window, button: 0, buttons: type.endsWith("down") ? 1 : 0, ...extra };
    const ev = type.startsWith("pointer") ? new PointerEvent(type, { pointerId: 1, pointerType: "mouse", isPrimary: true, ...init }) : new MouseEvent(type, init);
    return el.dispatchEvent(ev);
  }
  function click(t) {
    const el = find(t);
    const { x, y, r } = center(el);
    if (r.width === 0 && r.height === 0) throw new Error(`${describe(el)} has no size on the page: it cannot be clicked.`);
    const hit = document.elementFromPoint(x, y);
    const target = hit && (hit === el || el.contains(hit)) ? hit : el;
    const covered = hit && hit !== el && !el.contains(hit) && !hit.contains(el) ? describe(hit) : null;
    const count = t.double ? 2 : 1;
    for (let i = 1; i <= count; i++) {
      pointer("pointerover", target, x, y);
      pointer("mouseover", target, x, y);
      pointer("pointerdown", target, x, y, { detail: i });
      const down = pointer("mousedown", target, x, y, { detail: i });
      if (down && typeof target.focus === "function") {
        const focusable = target.closest("a[href],button,input,select,textarea,summary,[tabindex],[contenteditable]");
        if (focusable) focusable.focus({ preventScroll: true });
      }
      pointer("pointerup", target, x, y, { detail: i });
      pointer("mouseup", target, x, y, { detail: i });
      if (typeof target.click === "function") target.click();
      else pointer("click", target, x, y, { detail: i });
    }
    if (t.double) pointer("dblclick", target, x, y, { detail: 2 });
    const link = el.closest("a[href]");
    return `Clicked ${describe(el)}${covered ? ` (on top of it: ${covered})` : ""}${link ? ` → ${link.getAttribute("href")}` : ""}`;
  }
  function hover(t) {
    const el = find(t);
    const { x, y } = center(el);
    for (const type of ["pointerover", "pointerenter", "mouseover", "mouseenter", "pointermove", "mousemove"]) pointer(type, el, x, y, { bubbles: !type.endsWith("enter") });
    return `Hovering ${describe(el)} (scripts see it; CSS :hover does not apply to a scripted pointer)`;
  }
  const setter = (el) => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    return Object.getOwnPropertyDescriptor(proto, "value")?.set;
  };
  function fill(t) {
    const el = find(t);
    el.scrollIntoView({ block: "center", behavior: "instant" });
    el.focus({ preventScroll: true });
    const value = String(t.value ?? "");
    if (el instanceof HTMLSelectElement) {
      const opt = [...el.options].find((o) => o.value === value || one(o.textContent).toLowerCase() === value.toLowerCase());
      if (!opt) throw new Error(`${describe(el)} has no option “${value}”: ${[...el.options].map((o) => one(o.textContent)).join(", ")}`);
      setter(el)?.call(el, opt.value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return `Chose “${one(opt.textContent)}” in ${describe(el)}`;
    }
    if (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")) {
      const want = !/^(false|0|off|no|unchecked)$/i.test(value);
      if (el.checked !== want) el.click();
      return `${want ? "Checked" : "Unchecked"} ${describe(el)}`;
    }
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      if (t.append !== true) {
        el.select?.();
        setter(el)?.call(el, "");
      }
      let typed = false;
      try {
        typed = document.execCommand("insertText", false, value);
      } catch {
        typed = false;
      }
      if (!typed || el.value !== (t.append ? el.value : value)) {
        setter(el)?.call(el, t.append ? el.value + value : value);
        el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
      }
      el.dispatchEvent(new Event("change", { bubbles: true }));
      if (t.submit) return `${press({ key: "Enter" }, el)} after typing in ${describe(el)}`;
      return `Typed ${JSON.stringify(clip(value, 80))} in ${describe(el)}`;
    }
    if (el.isContentEditable) {
      if (t.append !== true) {
        const range = document.createRange();
        range.selectNodeContents(el);
        const sel = getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      }
      document.execCommand("insertText", false, value);
      return `Typed ${JSON.stringify(clip(value, 80))} in ${describe(el)}`;
    }
    throw new Error(`${describe(el)} is not a field that takes text.`);
  }
  function press(t, on) {
    const el = on || (t.ref || t.selector || t.text ? find(t) : document.activeElement || document.body);
    const key = t.key;
    const opts = { key, code: key.length === 1 ? `Key${key.toUpperCase()}` : key, bubbles: true, cancelable: true, composed: true, metaKey: Boolean(t.meta), ctrlKey: Boolean(t.ctrl), shiftKey: Boolean(t.shift), altKey: Boolean(t.alt) };
    const go = el.dispatchEvent(new KeyboardEvent("keydown", opts));
    if (go && key.length === 1 && !t.meta && !t.ctrl) el.dispatchEvent(new KeyboardEvent("keypress", opts));
    let effect = "";
    if (go) {
      if (key === "Enter") {
        const form = el.form || el.closest?.("form");
        if (el instanceof HTMLTextAreaElement) {
          document.execCommand("insertText", false, "\n");
        } else if (el.matches?.("a[href],button,summary,[role=button],[role=link]")) {
          el.click();
          effect = " (activated it)";
        } else if (form) {
          form.requestSubmit ? form.requestSubmit() : form.submit();
          effect = " (submitted the form)";
        }
      } else if (key === " " && el.matches?.("button,summary,[role=button],input[type=checkbox],input[type=radio]")) {
        el.click();
        effect = " (activated it)";
      } else if (key === "Tab") {
        const all = [...document.querySelectorAll("a[href],button:not([disabled]),input:not([disabled]):not([type=hidden]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex='-1'])")].filter((e) => !hidden(e));
        const i = all.indexOf(document.activeElement);
        const next = all[(i + (t.shift ? -1 : 1) + all.length) % all.length];
        next?.focus();
        effect = next ? ` (focus on ${describe(next)})` : "";
      } else if (["PageDown", "PageUp", "End", "Home", "ArrowDown", "ArrowUp"].includes(key) && !el.matches?.("input,textarea,select,[contenteditable]")) {
        const h = innerHeight * 0.85;
        const d = { PageDown: h, PageUp: -h, ArrowDown: 60, ArrowUp: -60 }[key];
        if (key === "End") scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" });
        else if (key === "Home") scrollTo({ top: 0, behavior: "instant" });
        else scrollBy({ top: d, behavior: "instant" });
      } else if (key.length === 1 && !t.meta && !t.ctrl && el.matches?.("input,textarea,[contenteditable]")) {
        document.execCommand("insertText", false, key);
      }
    }
    el.dispatchEvent(new KeyboardEvent("keyup", opts));
    return `Pressed ${[t.meta && "⌘", t.ctrl && "Ctrl", t.alt && "⌥", t.shift && "⇧", key].filter(Boolean).join("")} on ${describe(el)}${go ? effect : " (the page handled it)"}`;
  }
  function scroll(t) {
    if (t.ref || t.selector || t.text) {
      const el = find(t);
      el.scrollIntoView({ block: t.block || "center", behavior: "instant" });
      return `Scrolled ${describe(el)} into view`;
    }
    const doc = document.scrollingElement || document.documentElement;
    if (t.to === "top") scrollTo({ top: 0, behavior: "instant" });
    else if (t.to === "bottom") scrollTo({ top: doc.scrollHeight, behavior: "instant" });
    else scrollBy({ top: Number(t.y || 0) || innerHeight * 0.8 * (t.direction === "up" ? -1 : 1), left: Number(t.x || 0), behavior: "instant" });
    return `Scrolled to ${Math.round(scrollY)} of ${doc.scrollHeight - innerHeight}`;
  }
  /** Settled: loaded, nothing fetching, the page not changing, for `quiet` ms. */
  function idle(quiet = 350) {
    const since = Date.now() - Math.max(lastActivity, lastMutation);
    return { ready: document.readyState === "complete" && inflight === 0 && since >= quiet, readyState: document.readyState, inflight, quietFor: since };
  }

  // ------------------------------------------------------------------ "Point to ask"
  let picking = false;
  let suppressUntil = 0;
  let host = null;
  let box = null;
  let tag = null;
  let hovered = null;
  const accent = "#237ee4";
  function overlay() {
    if (host) return;
    host = document.createElement("div");
    host.id = "overt-canvas-pick";
    host.style.cssText = "all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none;";
    const shadow = host.attachShadow({ mode: "closed" });
    shadow.innerHTML = `<style>
      .box{position:fixed;border:2px solid ${accent};background:color-mix(in srgb, ${accent} 10%, transparent);border-radius:3px;pointer-events:none;transition:left 50ms ease-out,top 50ms ease-out,width 50ms ease-out,height 50ms ease-out;box-sizing:border-box}
      .box{display:none}
      .tag{display:none;position:fixed;font:500 11px/1 ui-sans-serif,-apple-system,system-ui,sans-serif;color:#fff;background:${accent};padding:4px 6px;border-radius:4px;white-space:nowrap;pointer-events:none;max-width:60vw;overflow:hidden;text-overflow:ellipsis;box-shadow:0 2px 8px rgb(0 0 0 / .18)}
      .hint{position:fixed;top:10px;left:50%;transform:translateX(-50%);display:flex;align-items:center;gap:8px;font:500 12px/1 ui-sans-serif,-apple-system,system-ui,sans-serif;color:#fff;background:rgb(24 24 27 / .92);padding:6px 6px 6px 11px;border-radius:7px;box-shadow:0 4px 18px rgb(0 0 0 / .2);pointer-events:none;white-space:nowrap}
      .hint kbd{font:inherit;font-size:11px;background:rgb(255 255 255 / .16);border-radius:4px;padding:2px 5px}
      </style><div class="box"></div><div class="tag"></div><div class="hint">Click what you want to ask about<kbd>esc</kbd></div>`;
    box = shadow.querySelector(".box");
    tag = shadow.querySelector(".tag");
    document.documentElement.appendChild(host);
  }
  function setPickCursor(on) {
    const existing = document.getElementById("overt-canvas-pick-cursor");
    if (on) {
      if (existing) return;
      const st = document.createElement("style");
      st.id = "overt-canvas-pick-cursor";
      st.textContent = "html,body,body *{cursor:crosshair!important;user-select:none!important;-webkit-user-select:none!important}";
      (document.head || document.documentElement).appendChild(st);
    } else if (existing) {
      existing.remove();
    }
  }
  function nearestSource(el) {
    for (let n = el; n; n = n.parentElement) {
      const s = sourceOf(n);
      if (s) return s;
    }
    return null;
  }
  function highlight(el) {
    hovered = el;
    if (!host || !el) return;
    const r = el.getBoundingClientRect();
    Object.assign(box.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px`, display: "block" });
    const src = nearestSource(el);
    tag.textContent = `${describe(el)} · ${Math.round(r.width)}×${Math.round(r.height)}${src ? ` · ${src}` : ""}`;
    tag.style.display = "block";
    const tagW = Math.min(tag.offsetWidth || 180, innerWidth - 8);
    const above = r.top > 28;
    const left = Math.max(4, Math.min(r.left, innerWidth - tagW - 4));
    const top = above ? r.top - 24 : Math.min(innerHeight - 24, Math.max(4, r.bottom + 4));
    Object.assign(tag.style, { left: `${left}px`, top: `${top}px` });
  }
  const swallow = (e) => {
    if (!picking && Date.now() > suppressUntil) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
  };
  function elementAt(x, y) {
    const el = document.elementFromPoint(x, y);
    if (!el || el === host || el === document.documentElement) return null;
    return el;
  }
  function onMove(e) {
    if (!picking) return;
    const el = elementAt(e.clientX, e.clientY);
    if (el && el !== hovered) highlight(el);
  }
  function cssPath(el) {
    const parts = [];
    for (let n = el; n && n.nodeType === 1 && parts.length < 6; n = n.parentElement) {
      if (n.id && /^[A-Za-z][\w-]*$/.test(n.id)) {
        parts.unshift(`#${n.id}`);
        break;
      }
      let p = n.tagName.toLowerCase();
      const cls = [...n.classList].filter((c) => /^[A-Za-z][\w-]*$/.test(c) && !c.startsWith("astro-")).slice(0, 2);
      if (cls.length) p += `.${cls.join(".")}`;
      const parent = n.parentElement;
      if (parent) {
        const same = [...parent.children].filter((c) => c.tagName === n.tagName);
        if (same.length > 1) p += `:nth-of-type(${same.indexOf(n) + 1})`;
      }
      parts.unshift(p);
      if (n.tagName === "BODY") break;
    }
    return parts.join(" > ");
  }
  function info(el) {
    const r = el.getBoundingClientRect();
    let heading = "";
    for (let n = el; n && !heading; n = n.parentElement) {
      const h = n.matches?.("h1,h2,h3,h4") ? n : n.querySelector?.(":scope > h1, :scope > h2, :scope > h3, :scope > header h1, :scope > header h2");
      if (h) heading = one(h.textContent);
    }
    const html = el.outerHTML.replace(/\sdata-astro-[\w-]+="[^"]*"/g, "");
    const sources = [];
    for (let n = el; n && sources.length < 3; n = n.parentElement) {
      const s = sourceOf(n);
      if (s && !sources.includes(s)) sources.push(s);
    }
    const cs = getComputedStyle(el);
    return {
      url: location.href,
      path: location.pathname + location.search + location.hash,
      title: document.title,
      selector: cssPath(el),
      role: roleOf(el) || el.tagName.toLowerCase(),
      tag: el.tagName.toLowerCase(),
      name: clip(nameOf(el), 160),
      text: clip(one(el.innerText || el.textContent || ""), 400),
      html: clip(html, 900),
      section: clip(heading, 120),
      source: sources,
      box: { x: Math.round(r.left), y: Math.round(r.top + scrollY), width: Math.round(r.width), height: Math.round(r.height) },
      style: { color: cs.color, background: cs.backgroundColor, font: `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily.split(",")[0]}` },
    };
  }
  function commitPick(e) {
    const el = elementAt(e.clientX, e.clientY) || hovered;
    if (!el) return;
    suppressUntil = Date.now() + 400;
    setPicking(false);
    send({ type: "point", info: info(el) });
  }
  function onPointerDown(e) {
    if (!picking) {
      if (Date.now() <= suppressUntil) swallow(e);
      return;
    }
    swallow(e);
    if (e.button === 0) commitPick(e);
  }
  function onClick(e) {
    if (!picking) {
      if (Date.now() <= suppressUntil) swallow(e);
      return;
    }
    swallow(e);
    commitPick(e);
  }
  function onKey(e) {
    if (!picking || e.key !== "Escape") return;
    swallow(e);
    setPicking(false);
    send({ type: "point-cancel" });
  }
  function setPicking(on) {
    picking = Boolean(on);
    if (picking) {
      overlay();
      if (box) box.style.display = "none";
      if (tag) tag.style.display = "none";
      hovered = null;
      host.style.display = "block";
      setPickCursor(true);
    } else {
      if (host) host.style.display = "none";
      hovered = null;
      setPickCursor(false);
    }
    return picking;
  }
  addEventListener("pointermove", onMove, true);
  addEventListener("mousemove", onMove, true);
  addEventListener("pointerdown", onPointerDown, true);
  for (const t of ["mousedown", "mouseup", "pointerup", "dblclick", "contextmenu", "auxclick"]) addEventListener(t, swallow, true);
  addEventListener("click", onClick, true);
  addEventListener("keydown", onKey, true);
  addEventListener("scroll", () => picking && hovered && highlight(hovered), true);

  // ------------------------------------------------------------------ the site's light or dark
  function theme(t) {
    if (t !== "dark" && t !== "light") return null;
    const root = document.documentElement;
    if (root.hasAttribute("data-theme") || root.hasAttribute("data-theme-default")) root.setAttribute("data-theme", t);
    root.style.colorScheme = t;
    return t;
  }

  // ------------------------------------------------------------------ results of scripts Studio runs
  const results = new Map();
  const storeResult = (id, payload) => {
    results.set(id, payload);
    while (results.size > 50) {
      const oldest = results.keys().next().value;
      if (oldest === undefined) break;
      results.delete(oldest);
    }
  };
  function start(id, fn) {
    Promise.resolve()
      .then(fn)
      .then(
        (v) => storeResult(id, { ok: true, value: v === undefined ? null : v }),
        (e) => storeResult(id, { ok: false, error: e && e.message ? e.message : String(e) }),
      );
    return id;
  }
  function take(id) {
    const r = results.get(id);
    if (!r) return null;
    results.delete(id);
    try {
      return JSON.stringify(r);
    } catch {
      return JSON.stringify({ ok: true, value: show(r.value) });
    }
  }

  // ------------------------------------------------------------------ local lab CLS / LCP observers
  let labCls = 0;
  let labLcpMs = null;
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (!e.hadRecentInput && typeof e.value === "number") labCls += e.value;
      }
    }).observe({ type: "layout-shift", buffered: true });
  } catch {
    // Not supported in this engine.
  }
  try {
    new PerformanceObserver((list) => {
      const entries = list.getEntries();
      const last = entries[entries.length - 1];
      if (last && typeof last.startTime === "number") labLcpMs = Math.round(last.startTime);
    }).observe({ type: "largest-contentful-paint", buffered: true });
  } catch {
    // Not supported in this engine.
  }

  function parseRgb(str) {
    const m = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/.exec(str || "");
    if (!m) return null;
    const a = m[4] === undefined ? 1 : Number(m[4]);
    return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a };
  }
  function luminance(c) {
    const ch = [c.r, c.g, c.b].map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
  }
  function effectiveBg(el) {
    for (let n = el; n; n = n.parentElement) {
      const c = parseRgb(getComputedStyle(n).backgroundColor);
      if (c && c.a >= 0.9) return c;
    }
    return null;
  }

  /** Comprehensive visual, SEO, accessibility, overflow, image, and local-lab perf review of the current page. */
  function review() {
    const doc = document.documentElement;
    const vw = innerWidth;
    const scrollW = doc.scrollWidth;
    let overflowOffender = null;
    if (scrollW > vw + 1) {
      let worstRight = vw;
      for (const el of document.querySelectorAll("body *")) {
        if (SKIP.has(el.tagName) || el.id === "overt-canvas-pick" || hidden(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.right > worstRight + 1) {
          worstRight = r.right;
          overflowOffender = {
            selector: cssPath(el),
            rightPx: Math.round(r.right),
            overflowPx: Math.round(r.right - vw),
            source: sourceOf(el),
          };
        }
      }
    }

    const h1s = [...document.querySelectorAll("h1")].filter((el) => !hidden(el));
    const jsonLdScripts = [...document.querySelectorAll('script[type="application/ld+json"]')];
    const jsonLdErrors = [];
    for (let i = 0; i < jsonLdScripts.length; i++) {
      try {
        JSON.parse(jsonLdScripts[i].textContent || "");
      } catch (err) {
        jsonLdErrors.push(`block ${i + 1}: ${err && err.message ? err.message : "invalid JSON"}`);
      }
    }
    const metaDesc = document.querySelector('meta[name="description"]')?.getAttribute("content") || "";
    const canonical = document.querySelector('link[rel="canonical"]')?.getAttribute("href") || "";
    const ogImage = document.querySelector('meta[property="og:image"]')?.getAttribute("content") || "";
    const robots = document.querySelector('meta[name="robots"]')?.getAttribute("content") || "";

    const resSizes = new Map();
    try {
      for (const e of performance.getEntriesByType("resource")) {
        if (e.name && typeof e.transferSize === "number" && e.transferSize > 0) {
          resSizes.set(e.name, e.transferSize);
        }
      }
    } catch {
      // Ignore
    }

    const missingAlt = [];
    const missingDimensions = [];
    const brokenImages = [];
    const oversizedImages = [];
    for (const img of document.querySelectorAll("img")) {
      if (hidden(img)) continue;
      const src = img.currentSrc || img.getAttribute("src") || "";
      if (!img.hasAttribute("alt")) missingAlt.push(clip(src, 120));
      const hasAttrDims = img.hasAttribute("width") && img.hasAttribute("height");
      const cs = getComputedStyle(img);
      const hasAspect = cs.aspectRatio && cs.aspectRatio !== "auto";
      if (!hasAttrDims && !hasAspect) missingDimensions.push(clip(src, 120));
      if (img.complete && img.naturalWidth === 0) brokenImages.push(clip(src, 120));
      const bytes = resSizes.get(src);
      if (bytes && bytes > 300 * 1024) oversizedImages.push({ src: clip(src, 120), kb: Math.round(bytes / 1024) });
    }

    const unlabeledInputs = [];
    for (const el of document.querySelectorAll("input, select, textarea")) {
      if (hidden(el)) continue;
      const t = (el.type || "").toLowerCase();
      if (["hidden", "submit", "button", "reset"].includes(t)) continue;
      if (!nameOf(el)) unlabeledInputs.push(cssPath(el));
    }

    const smallTargets = [];
    for (const el of document.querySelectorAll("a[href], button")) {
      if (hidden(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && (r.width < 24 || r.height < 24)) {
        smallTargets.push({ selector: cssPath(el), text: clip(nameOf(el), 40), w: Math.round(r.width), h: Math.round(r.height) });
      }
    }

    const lowContrast = [];
    const sampleEls = [...document.querySelectorAll("h1, h2, h3, p, a, button")].slice(0, 60);
    for (const el of sampleEls) {
      if (hidden(el) || !one(el.textContent || "")) continue;
      const cs = getComputedStyle(el);
      const fg = parseRgb(cs.color);
      const bg = effectiveBg(el);
      if (!fg || !bg || fg.a < 0.85) continue;
      const l1 = luminance(fg);
      const l2 = luminance(bg);
      const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      const fontSize = parseFloat(cs.fontSize) || 16;
      const bold = Number(cs.fontWeight) >= 700;
      const minRatio = fontSize >= 24 || (bold && fontSize >= 18.66) ? 3.0 : 4.5;
      if (ratio < minRatio) {
        lowContrast.push({ selector: cssPath(el), ratio: Number(ratio.toFixed(2)), required: minRatio, text: clip(one(el.textContent || ""), 40) });
      }
    }

    const invisibleAtPaint = [];
    for (const el of document.querySelectorAll("main h1, main h2, header, [data-reveal]")) {
      const r = el.getBoundingClientRect();
      if (r.top < innerHeight && r.bottom > 0 && parseFloat(getComputedStyle(el).opacity) === 0) {
        invisibleAtPaint.push({ selector: cssPath(el), text: clip(one(el.textContent || ""), 50) });
      }
    }

    const consoleErrors = logs.filter((l) => l.level === "error").slice(-10).map((l) => clip(l.text, 300));
    const failedRequests = net
      .filter((r) => r.status === 0 || (typeof r.status === "number" && r.status >= 400) || r.error)
      .slice(-10)
      .map((r) => ({ method: r.method, url: clip(r.url, 180), status: r.status ?? 0, error: r.error }));

    return {
      url: location.href,
      viewport: { width: vw, height: innerHeight, scrollWidth: scrollW, scrollHeight: doc.scrollHeight },
      errorOverlay: errorOverlay(),
      consoleErrors,
      failedRequests,
      horizontalOverflow: scrollW > vw + 1 ? { px: scrollW - vw, offender: overflowOffender } : null,
      head: {
        title: document.title,
        titleLength: document.title.length,
        descriptionLength: metaDesc.length,
        hasDescription: Boolean(metaDesc.trim()),
        canonical: canonical || null,
        ogImage: ogImage || null,
        robots: robots || null,
        h1Count: h1s.length,
        h1Text: h1s[0] ? clip(one(h1s[0].textContent || ""), 100) : null,
        jsonLdCount: jsonLdScripts.length,
        jsonLdErrors,
      },
      images: {
        missingAlt: missingAlt.slice(0, 8),
        missingDimensions: missingDimensions.slice(0, 8),
        broken: brokenImages.slice(0, 8),
        oversizedOver300KB: oversizedImages.slice(0, 8),
      },
      accessibility: {
        unlabeledInputs: unlabeledInputs.slice(0, 8),
        smallTargets: smallTargets.slice(0, 8),
        lowContrast: lowContrast.slice(0, 8),
      },
      invisibleAboveFold: invisibleAtPaint.slice(0, 6),
      localLabVitals: {
        note: "Local lab measurements from this Canvas WebView (not field CrUX data).",
        cls: Number(labCls.toFixed(4)),
        lcpMs: labLcpMs,
      },
    };
  }

  Object.defineProperty(window, "__overtCanvas", {
    value: Object.freeze({
      page,
      drain,
      outline,
      where,
      review,
      click,
      hover,
      fill,
      press: (t) => press(t),
      scroll,
      idle,
      theme,
      pick: setPicking,
      picking: () => picking,
      errorOverlay,
      start,
      take,
      logs: (since = 0, level) => logs.filter((l) => l.n > since && (!level || l.level === level || (level === "warn+" && (l.level === "warn" || l.level === "error")))),
      network: (since = 0) => net.filter((r) => r.n > since),
      clearLogs: () => {
        logs.length = 0;
        net.length = 0;
      },
    }),
    enumerable: false,
  });
})();
