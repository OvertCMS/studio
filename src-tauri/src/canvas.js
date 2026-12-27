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
  // What a message to Studio goes through, taken before the page's scripts can replace it: a page
  // that swaps JSON.stringify would otherwise be handed the key.
  const stringify = JSON.stringify;
  const parseJson = JSON.parse;
  const defineProperty = Object.defineProperty;
  const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
  const getPrototypeOf = Object.getPrototypeOf;
  const freeze = Object.freeze;
  const keysOf = Object.keys;
  const isArray = Array.isArray;
  const reflectApply = Reflect.apply;
  const promiseResolve = Promise.resolve.bind(Promise);
  const promiseThen = Promise.prototype.then;
  const weakSetHas = WeakSet.prototype.has;
  const weakSetAdd = WeakSet.prototype.add;
  const weakSetDelete = WeakSet.prototype.delete;
  const setHas = Set.prototype.has;
  const mapGet = Map.prototype.get;
  const mapSet = Map.prototype.set;
  const mapDelete = Map.prototype.delete;
  const mapKeys = Map.prototype.keys;
  const mapValues = Map.prototype.values;
  const mapSizeGet = getOwnPropertyDescriptor(Map.prototype, "size").get;
  const mapIterNext = getPrototypeOf(new Map().keys()).next;
  const dateToISOString = Date.prototype.toISOString;
  const now = Date.now;
  const POST = CFG.post;
  const KEY = CFG.key;
  const CAP = typeof CFG.cap === "string" && CFG.cap.length > 0 ? CFG.cap : null;
  const ROOT = (CFG.root || "").replace(/\\/g, "/").replace(/\/+$/, "");
  const ROOT_LOWER = /^[a-zA-Z]:\//.test(ROOT) || /^\/\/[^/]/.test(ROOT) ? ROOT.toLowerCase() : "";
  const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
  const one = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
  let unlocked = false;
  const requireAuth = () => {
    if (!unlocked) throw new Error("Unauthorized");
  };
  const relock = () => {
    unlocked = false;
  };
  const errText = (e) => {
    try {
      return String((e && e.message) || e);
    } catch {
      return "Script error";
    }
  };
  const safeStringify = (root) => {
    const seen = new WeakSet();
    const ser = (v) => {
      if (v === null || v === undefined) return "null";
      const t = typeof v;
      if (t === "boolean") return v ? "true" : "false";
      if (t === "number") return Number.isFinite(v) ? String(v) : "null";
      if (t === "string") return stringify(v);
      if (t === "bigint") throw new TypeError("Do not know how to serialize a BigInt");
      if (t !== "object") return "null";
      if (reflectApply(weakSetHas, seen, [v])) throw new TypeError("Converting circular structure to JSON");
      reflectApply(weakSetAdd, seen, [v]);
      try {
        if (v instanceof Date) return stringify(reflectApply(dateToISOString, v, []));
        if (isArray(v)) {
          let out = "[";
          for (let i = 0; i < v.length; i++) {
            if (i > 0) out += ",";
            const el = v[i];
            const et = typeof el;
            out += el === undefined || et === "function" || et === "symbol" ? "null" : ser(el);
          }
          return `${out}]`;
        }
        const ks = keysOf(v);
        let out = "{";
        let first = true;
        for (let i = 0; i < ks.length; i++) {
          const k = ks[i];
          const pv = v[k];
          const pt = typeof pv;
          if (pv === undefined || pt === "function" || pt === "symbol") continue;
          if (!first) out += ",";
          first = false;
          out += `${stringify(k)}:${ser(pv)}`;
        }
        return `${out}}`;
      } finally {
        reflectApply(weakSetDelete, seen, [v]);
      }
    };
    return ser(root);
  };

  // ------------------------------------------------------------------ messages to Studio
  let seq = 0;
  const outbox = new Map();
  function send(msg) {
    const item = { __proto__: null, msg: { __proto__: null, ...msg, canvas: CFG.id, page, seq: ++seq }, sent: false, at: now() };
    reflectApply(mapSet, outbox, [item.msg.seq, item]);
    while (reflectApply(mapSizeGet, outbox, []) > 40) {
      const oldest = reflectApply(mapIterNext, reflectApply(mapKeys, outbox, []), []).value;
      if (oldest === undefined) break;
      reflectApply(mapDelete, outbox, [oldest]);
    }
    if (!nativeFetch) return;
    try {
      // The key travels in the body, never in the address (pages can list the addresses fetched).
      // No prototype on either object: a getter or toJSON the page puts on Object.prototype would see them.
      const body = safeStringify({ __proto__: null, ...item.msg, k: KEY });
      reflectApply(promiseThen, nativeFetch(POST, { __proto__: null, method: "POST", mode: "no-cors", credentials: "omit", cache: "no-store", keepalive: true, body }), [
        () => (item.sent = true),
        () => undefined,
      ]);
    } catch {
      // The page's policy may forbid it: Studio collects the message itself (drain).
    }
  }
  /** What could not be posted (a page's Content-Security-Policy): Studio picks it up. */
  function drain() {
    requireAuth();
    relock();
    const old = now() - 800;
    let json = "[";
    let first = true;
    const iter = reflectApply(mapValues, outbox, []);
    for (;;) {
      const step = reflectApply(mapIterNext, iter, []);
      if (step.done) break;
      const item = step.value;
      if (item.at >= old) continue;
      if (!item.sent) {
        if (!first) json += ",";
        first = false;
        json += safeStringify(item.msg);
      }
      item.sent = true;
    }
    return `${json}]`;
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
      return stringify(v, (_k, x) => {
        if (typeof x === "object" && x) {
          if (reflectApply(weakSetHas, seen, [x])) return "[Circular]";
          reflectApply(weakSetAdd, seen, [x]);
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
        if (String(e.name).startsWith(POST)) continue;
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
  // (canvas.rs lets the same ones through, PAGE_KEYS. None acts by itself: ⌘. and Enter are not here.)
  const STUDIO_KEYS = ["k", "n", "o", "\\", ",", "p", "r", "t", "w", "[", "]", "l", "-", "_", "=", "+", "0"];
  const studioKey = (k) => {
    for (let i = 0; i < STUDIO_KEYS.length; i++) if (STUDIO_KEYS[i] === k) return true;
    return false;
  };
  window.addEventListener("keydown", (e) => {
    if (!e.isTrusted || e.defaultPrevented) return;
    if (picking && e.key === "Escape") return;
    const mod = e.metaKey || e.ctrlKey;
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    if ((mod && !e.altKey && studioKey(k)) || (e.key === "Escape" && !mod && !e.altKey && !e.shiftKey)) {
      if (e.key !== "Escape") e.preventDefault();
      send({ type: "key", key: e.key, meta: e.metaKey, ctrl: e.ctrlKey, shift: e.shiftKey, alt: e.altKey });
    }
  });

  // Moves within the page (pushState) that the browser does not announce.
  const moved = () => {
    // What was picked, drawn and tried on the last page stays there.
    if (picking && location.href !== pickedOn) setPicking(true);
    send({ type: "nav", url: location.href, title: document.title });
  };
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
    (e) => {
      // Not the assistant's own clicks: Studio's menus stay open while it works in the page.
      if (picking || !e.isTrusted) return;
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
    let norm = file.replace(/\\/g, "/");
    if (ROOT) {
      if (ROOT_LOWER) {
        const lower = norm.toLowerCase();
        if (lower.startsWith(`${ROOT_LOWER}/`) || lower === ROOT_LOWER) {
          norm = norm.slice(ROOT.length);
        }
      } else if (norm.startsWith(`${ROOT}/`) || norm === ROOT) {
        norm = norm.slice(ROOT.length);
      }
    }
    return `${norm.replace(/^\/+/, "")}${loc ? `:${loc.split(":")[0]}` : ""}`;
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
    if (name && (leaf || name.length <= 80)) bits.push(stringify(clip(name, role === "paragraph" || role === "listitem" || role === "blockquote" ? 180 : 100)));
    bits.push(`[ref=${refOf(el)}]`);
    if (role === "heading") bits.push(`[level=${el.tagName.slice(1) || el.getAttribute("aria-level") || "2"}]`);
    if (el.tagName === "A" && el.getAttribute("href")) {
      const href = el.getAttribute("href");
      bits.push(`→ ${href.startsWith("data:") ? "data:[redacted]" : clip(href, 180)}`);
    }
    if (role === "textbox" || role === "searchbox" || role === "combobox" || role === "slider") {
      if ("value" in el) {
        const isSecret = el.type === "password" || getComputedStyle(el).webkitTextSecurity === "disc";
        const val = isSecret && el.value ? "••••••••" : clip(String(el.value), 80);
        bits.push(`value=${stringify(val)}`);
      }
      if (el.getAttribute("placeholder")) bits.push(`placeholder=${stringify(el.getAttribute("placeholder"))}`);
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
        if (reflectApply(setHas, SKIP, [child.tagName]) || child.id === "overt-canvas-pick") continue;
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
            const l = `${"  ".repeat(depth)}- text ${stringify(clip(own, 180))} [ref=${refOf(child)}]${sourceTag(child, opts)}`;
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
  const FIELDS = "input:not([type=hidden]):not([type=button]):not([type=submit]):not([type=reset]):not([type=image]),textarea,select,[contenteditable=''],[contenteditable=true],[role=textbox]";
  /** The field a tool types in: its ref or selector, its label (or placeholder or name), else the one with the focus. */
  function findField(t) {
    if (t.ref || t.selector) return find(t);
    const label = one(t.label);
    if (!label) {
      const on = document.activeElement;
      if (on && on.matches?.(FIELDS)) return on;
      throw new Error("Say which field: a ref from the page's snapshot, a CSS selector or its label.");
    }
    const want = label.toLowerCase();
    let best = null;
    let bestScore = 0;
    for (const el of document.querySelectorAll(FIELDS)) {
      if (hidden(el)) continue;
      const names = [nameOf(el), el.getAttribute("placeholder"), el.getAttribute("name"), el.id].map((n) => one(n).toLowerCase()).filter(Boolean);
      const score = Math.max(0, ...names.map((n) => (n === want ? 3 : n.startsWith(want) ? 2 : n.includes(want) ? 1 : 0)));
      if (score > bestScore) {
        best = el;
        bestScore = score;
      }
    }
    if (!best) throw new Error(`No field on the page is labeled “${label}”`);
    return best;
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
  // Subtle animated cursor indicator shown briefly while the AI clicks, hovers, or types on the page.
  let cursorEl = null;
  let cursorTimer = 0;
  function showAgentCursor(x, y) {
    if (!cursorEl) {
      cursorEl = document.createElement("div");
      cursorEl.id = "overt-agent-cursor";
      cursorEl.style.cssText = "all:initial;position:fixed;width:22px;height:22px;margin:-11px 0 0 -11px;border-radius:999px;border:2px solid #237ee4;background:rgb(35 126 228 / .18);pointer-events:none;z-index:2147483646;transition:left 160ms cubic-bezier(.2,0,0,1),top 160ms cubic-bezier(.2,0,0,1),opacity 220ms ease,transform 160ms ease;opacity:0;";
      document.documentElement.appendChild(cursorEl);
    }
    cursorEl.style.left = `${x}px`;
    cursorEl.style.top = `${y}px`;
    cursorEl.style.opacity = "1";
    cursorEl.style.transform = "scale(1.15)";
    requestAnimationFrame(() => {
      if (cursorEl) cursorEl.style.transform = "scale(1)";
    });
    clearTimeout(cursorTimer);
    cursorTimer = setTimeout(() => {
      if (cursorEl) cursorEl.style.opacity = "0";
    }, 900);
  }
  function doClick(t) {
    const el = find(t);
    const { x, y, r } = center(el);
    showAgentCursor(x, y);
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
    showAgentCursor(x, y);
    for (const type of ["pointerover", "pointerenter", "mouseover", "mouseenter", "pointermove", "mousemove"]) pointer(type, el, x, y, { bubbles: !type.endsWith("enter") });
    return `Hovering ${describe(el)} (scripts see it; CSS :hover does not apply to a scripted pointer)`;
  }
  const setter = (el) => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    return getOwnPropertyDescriptor(proto, "value")?.set;
  };
  function doFill(t, field) {
    const el = field || find(t);
    el.scrollIntoView({ block: "center", behavior: "instant" });
    el.focus({ preventScroll: true });
    const value = String(t.value ?? "");
    if (el instanceof HTMLSelectElement) {
      const opt = [...el.options].find((o) => o.value === value || one(o.textContent).toLowerCase() === value.toLowerCase());
      if (!opt) throw new Error(`${describe(el)} has no option “${value}”: ${[...el.options].map((o) => one(o.textContent)).join(", ")}`);
      const set = setter(el);
      if (set) reflectApply(set, el, [opt.value]);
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
      const set = setter(el);
      if (t.append !== true) {
        el.select?.();
        if (set) reflectApply(set, el, [""]);
      }
      let typed = false;
      try {
        typed = document.execCommand("insertText", false, value);
      } catch {
        typed = false;
      }
      if (!typed || el.value !== (t.append ? el.value : value)) {
        if (set) reflectApply(set, el, [t.append ? el.value + value : value]);
        el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
      }
      el.dispatchEvent(new Event("change", { bubbles: true }));
      if (t.submit) return `${doPress({ key: "Enter", submit: true }, el)} after typing in ${describe(el)}`;
      return `Typed ${stringify(clip(value, 80))} in ${describe(el)}`;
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
      return `Typed ${stringify(clip(value, 80))} in ${describe(el)}`;
    }
    throw new Error(`${describe(el)} is not a field that takes text.`);
  }
  function doPress(t, on) {
    const el = on || (t.ref || t.selector || t.text ? find(t) : document.activeElement || document.body);
    const key = t.key;
    const opts = { key, code: key.length === 1 ? `Key${key.toUpperCase()}` : key, bubbles: true, cancelable: true, composed: true, metaKey: Boolean(t.meta), ctrlKey: Boolean(t.ctrl), shiftKey: Boolean(t.shift), altKey: Boolean(t.alt) };
    const go = el.dispatchEvent(new KeyboardEvent("keydown", opts));
    if (go && key.length === 1 && !t.meta && !t.ctrl) el.dispatchEvent(new KeyboardEvent("keypress", opts));
    let effect = "";
    if (go) {
      if (key === "Enter") {
        const form = el.form || el.closest?.("form");
        if (el instanceof HTMLTextAreaElement && !(t.submit && form)) {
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
  function doScroll(t) {
    if (t.ref || t.selector || t.text) {
      const el = find(t);
      el.scrollIntoView({ block: t.block || "center", behavior: "instant" });
      return `Scrolled ${describe(el)} into view`;
    }
    const doc = document.scrollingElement || document.documentElement;
    if (t.to === "top") scrollTo({ top: 0, behavior: "instant" });
    else if (t.to === "bottom") scrollTo({ top: doc.scrollHeight, behavior: "instant" });
    else if (typeof t.ratio === "number" && Number.isFinite(t.ratio)) {
      const maxY = Math.max(0, doc.scrollHeight - innerHeight);
      scrollTo({ top: Math.round(maxY * Math.max(0, Math.min(1, t.ratio))), behavior: "instant" });
    } else scrollBy({ top: Number(t.y || 0) || innerHeight * 0.8 * (t.direction === "up" ? -1 : 1), left: Number(t.x || 0), behavior: "instant" });
    return `Scrolled to ${Math.round(scrollY)} of ${doc.scrollHeight - innerHeight}`;
  }
  /** Settled: loaded, nothing fetching, the page not changing, for `quiet` ms. */
  function idle(quiet = 350) {
    const since = Date.now() - Math.max(lastActivity, lastMutation);
    return { ready: document.readyState === "complete" && inflight === 0 && since >= quiet, readyState: document.readyState, inflight, quietFor: since };
  }

  // ------------------------------------------------------------------ "Point to ask" + Inline Visual Annotator & Live Style Tweaker
  let picking = false;
  let suppressUntil = 0;
  let host = null;
  let shadow = null;
  let box = null;
  let tag = null;
  let selLayer = null;
  let regionBox = null;
  let drawSvg = null;
  let toolbarEl = null;
  let panelEl = null;
  let hovered = null;
  let mode = "select"; // "select" | "region" | "draw"
  let selectedEls = [];
  let selectedRegion = null; // in page coordinates, as the strokes are: both stay put as the page scrolls
  let strokes = [];
  let activeStroke = null;
  let regionDrag = null;
  let styleOpen = false;
  let noteText = "";
  let pickedOn = "";
  const styleOriginals = new Map(); // el -> its style attribute before anything was tried
  const styleChanges = new Map(); // `${idx}:${prop}` -> { selector, source, property, previousValue, value }
  const accent = "#237ee4";

  const hexOf = (c, otherwise) => (c ? `#${[c.r, c.g, c.b].map((n) => Math.round(n).toString(16).padStart(2, "0")).join("")}` : otherwise);
  const esc = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");

  function restoreAllStyles() {
    for (const [el, before] of styleOriginals) {
      if (before === null) el.removeAttribute("style");
      else el.setAttribute("style", before);
    }
    styleOriginals.clear();
    styleChanges.clear();
  }

  function applyLiveStyle(el, prop, nextVal) {
    if (!el) return;
    if (!styleOriginals.has(el)) styleOriginals.set(el, el.getAttribute("style"));
    const prevComputed = getComputedStyle(el).getPropertyValue(prop).trim();
    el.style.setProperty(prop, nextVal, "important");
    const key = `${cssPath(el)}|${prop}`;
    const existing = styleChanges.get(key);
    styleChanges.set(key, {
      selector: cssPath(el),
      source: nearestSource(el),
      property: prop,
      previousValue: existing ? existing.previousValue : prevComputed,
      value: nextVal,
    });
    renderSelectionBoxes();
  }

  function renderSelectionBoxes() {
    if (!selLayer) return;
    selLayer.innerHTML = "";
    selectedEls.forEach((el, idx) => {
      if (!el.isConnected) return;
      const r = el.getBoundingClientRect();
      const d = document.createElement("div");
      d.className = "sel-box";
      Object.assign(d.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
      const badge = document.createElement("span");
      badge.className = "sel-num";
      badge.textContent = String(idx + 1);
      d.appendChild(badge);
      selLayer.appendChild(d);
    });
    if (regionBox) {
      if (selectedRegion) {
        Object.assign(regionBox.style, {
          display: "block",
          left: `${selectedRegion.x - scrollX}px`,
          top: `${selectedRegion.y - scrollY}px`,
          width: `${selectedRegion.width}px`,
          height: `${selectedRegion.height}px`,
        });
      } else {
        regionBox.style.display = "none";
      }
    }
  }

  function renderStrokes() {
    if (!drawSvg) return;
    drawSvg.innerHTML = strokes
      .map((pts) => `<polyline points="${pts.map((p) => `${p[0] - scrollX},${p[1] - scrollY}`).join(" ")}" fill="none" stroke="${accent}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" opacity="0.88"/>`)
      .join("");
  }

  function renderToolbar() {
    if (!toolbarEl) return;
    const count = selectedEls.length + (selectedRegion ? 1 : 0) + (strokes.length ? 1 : 0);
    const changes = styleChanges.size;
    toolbarEl.innerHTML = `
      <button type="button" class="tb-btn ${mode === "select" ? "on" : ""}" data-act="mode-select">Select</button>
      <button type="button" class="tb-btn ${mode === "region" ? "on" : ""}" data-act="mode-region">Region</button>
      <button type="button" class="tb-btn ${mode === "draw" ? "on" : ""}" data-act="mode-draw">Draw</button>
      ${strokes.length ? `<button type="button" class="tb-btn" data-act="undo-stroke">Undo</button>` : ""}
      ${count > 0 ? `<button type="button" class="tb-btn pri" data-act="send">Add to chat${changes ? ` (${changes} style)` : ""}</button>` : ""}
      <button type="button" class="tb-btn" data-act="cancel">Esc</button>
    `;
  }

  function renderPanel() {
    if (!panelEl) return;
    const primary = selectedEls[selectedEls.length - 1] || null;
    if (!primary && !selectedRegion && strokes.length === 0) {
      panelEl.style.display = "none";
      return;
    }
    panelEl.style.display = "block";
    const anchorRect = primary
      ? primary.getBoundingClientRect()
      : selectedRegion
        ? { left: selectedRegion.x - scrollX, top: selectedRegion.y - scrollY, bottom: selectedRegion.y - scrollY + selectedRegion.height, right: selectedRegion.x - scrollX + selectedRegion.width }
        : { left: innerWidth / 2 - 150, top: 64, bottom: 64, right: innerWidth / 2 + 150 };
    const panelW = styleOpen && primary ? 316 : 292;
    const left = Math.max(10, Math.min(anchorRect.left, innerWidth - panelW - 10));
    const below = anchorRect.bottom + 10;
    const top = below + (styleOpen ? 330 : 96) < innerHeight ? below : Math.max(54, anchorRect.top - (styleOpen ? 330 : 96));
    Object.assign(panelEl.style, { left: `${left}px`, top: `${top}px`, width: `${panelW}px` });

    const cs = primary ? getComputedStyle(primary) : null;
    const fontSize = cs ? Math.round(parseFloat(cs.fontSize) || 16) : 16;
    const fontWeight = cs ? String(cs.fontWeight || "400") : "400";
    const radius = cs ? Math.round(parseFloat(cs.borderRadius) || 0) : 0;
    const px = (name) => (cs ? Math.round(parseFloat(cs.getPropertyValue(name)) || 0) : 0);
    const shownOpacity = cs ? parseFloat(cs.opacity) : 1;
    const opacity = Math.round((Number.isFinite(shownOpacity) ? shownOpacity : 1) * 100);
    const textHex = hexOf(cs && parseRgb(cs.color), "#1a1a1a");
    // An element with no fill of its own shows the one behind it.
    const bgHex = hexOf(primary && effectiveBg(primary), "#ffffff");
    const weights = ["400", "500", "600", "700", "800"];
    if (!weights.includes(fontWeight)) weights.unshift(fontWeight);
    const side = (label, prop, min = 0) => `<label><span>${label}</span><input type="number" min="${min}" max="400" value="${px(prop)}" data-style="${prop}" data-unit="px" /></label>`;

    const headerLabel = primary
      ? `${describe(primary)}${selectedEls.length > 1 ? ` (+${selectedEls.length - 1})` : ""}`
      : selectedRegion
        ? `Region ${Math.round(selectedRegion.width)}×${Math.round(selectedRegion.height)}`
        : `Drawing (${strokes.length})`;

    panelEl.innerHTML = `
      <div class="pn-head">
        <span class="pn-title">${esc(headerLabel)}</span>
        ${primary ? `<button type="button" class="pn-toggle ${styleOpen ? "on" : ""}" data-act="toggle-style">Style${styleChanges.size ? ` · ${styleChanges.size}` : ""}</button>` : ""}
      </div>
      ${styleOpen && primary ? `
        <div class="pn-styles">
          <label><span>Size</span><input type="number" min="8" max="120" value="${fontSize}" data-style="font-size" data-unit="px" /></label>
          <label><span>Weight</span><select data-style="font-weight">
            ${weights.map((w) => `<option value="${w}" ${fontWeight === w ? "selected" : ""}>${w}</option>`).join("")}
          </select></label>
          <label><span>Text</span><input type="color" value="${textHex}" data-style="color" /></label>
          <label><span>Fill</span><input type="color" value="${bgHex}" data-style="background-color" /></label>
          <label><span>Radius</span><input type="number" min="0" max="999" value="${radius}" data-style="border-radius" data-unit="px" /></label>
          ${side("Pad top", "padding-top")}
          ${side("Pad bottom", "padding-bottom")}
          ${side("Pad left", "padding-left")}
          ${side("Pad right", "padding-right")}
          ${side("Space above", "margin-top", -400)}
          ${side("Space below", "margin-bottom", -400)}
          <label><span>Opacity</span><input type="number" min="0" max="100" value="${opacity}" data-style="opacity" data-unit="%" /></label>
        </div>
      ` : ""}
      <div class="pn-row">
        <input type="text" class="pn-note" placeholder="What should change? (Enter to add)" value="${esc(noteText)}" />
        <button type="button" class="tb-btn pri" data-act="send">Add to chat</button>
      </div>
    `;
    const noteInput = panelEl.querySelector(".pn-note");
    if (noteInput) {
      noteInput.addEventListener("input", (ev) => { noteText = ev.target.value; });
      noteInput.addEventListener("keydown", (ev) => {
        ev.stopPropagation();
        if (ev.key === "Enter" && !ev.shiftKey) {
          ev.preventDefault();
          commitVisualPick();
        } else if (ev.key === "Escape") {
          ev.preventDefault();
          cancelVisualPick();
        }
      });
      if (!styleOpen) noteInput.focus();
    }
    for (const ctrl of panelEl.querySelectorAll("[data-style]")) {
      const prop = ctrl.getAttribute("data-style");
      const unit = ctrl.getAttribute("data-unit") || "";
      const onChange = () => {
        // A field that leaves the page reports a last change: the picking it belonged to is over.
        if (!picking || !prop || !primary || !selectedEls.includes(primary)) return;
        let val = ctrl.value;
        if (unit === "%") val = String(Math.max(0, Math.min(100, Number(val) || 0)) / 100);
        else if (unit) val = `${val}${unit}`;
        applyLiveStyle(primary, prop, val);
        renderToolbar();
      };
      ctrl.addEventListener("input", onChange);
      ctrl.addEventListener("change", onChange);
    }
  }

  function overlay() {
    if (host) return;
    host = document.createElement("div");
    host.id = "overt-canvas-pick";
    host.style.cssText = "all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none;";
    shadow = host.attachShadow({ mode: "closed" });
    shadow.innerHTML = `<style>
      *{box-sizing:border-box;font-family:-apple-system,BlinkMacSystemFont,system-ui,sans-serif}
      .box{display:none;position:fixed;border:2px solid ${accent};background:color-mix(in srgb,${accent} 10%,transparent);border-radius:3px;pointer-events:none;transition:left 50ms ease-out,top 50ms ease-out,width 50ms ease-out,height 50ms ease-out}
      .tag{display:none;position:fixed;font:500 11px/1 -apple-system,system-ui,sans-serif;color:#fff;background:${accent};padding:4px 6px;border-radius:4px;white-space:nowrap;pointer-events:none;max-width:60vw;overflow:hidden;text-overflow:ellipsis;box-shadow:0 2px 8px rgb(0 0 0 / .2)}
      .sel-box{position:fixed;border:2px solid ${accent};background:color-mix(in srgb,${accent} 14%,transparent);border-radius:3px;pointer-events:none}
      .sel-num{position:absolute;top:-9px;left:-9px;width:18px;height:18px;border-radius:999px;background:${accent};color:#fff;font-size:10px;font-weight:600;display:flex;align-items:center;justify-content:center}
      .region{display:none;position:fixed;border:2px dashed ${accent};background:color-mix(in srgb,${accent} 10%,transparent);border-radius:4px;pointer-events:none}
      .draw-svg{position:fixed;inset:0;width:100vw;height:100vh;pointer-events:none}
      .tb{position:fixed;top:10px;left:50%;transform:translateX(-50%);display:flex;align-items:center;gap:4px;background:rgb(24 24 27 / .94);border:1px solid rgb(255 255 255 / .12);padding:4px;border-radius:9px;box-shadow:0 6px 24px rgb(0 0 0 / .28);pointer-events:auto;backdrop-filter:blur(10px)}
      .tb-btn{appearance:none;border:0;background:transparent;color:#d4d4d8;font-size:12px;font-weight:500;padding:5px 9px;border-radius:6px;cursor:pointer;line-height:1}
      .tb-btn:hover{background:rgb(255 255 255 / .1);color:#fff}
      .tb-btn.on{background:rgb(255 255 255 / .16);color:#fff}
      .tb-btn.pri{background:${accent};color:#fff}
      .tb-btn.pri:hover{filter:brightness(1.08)}
      .pn{display:none;position:fixed;background:rgb(24 24 27 / .96);color:#f4f4f5;border:1px solid rgb(255 255 255 / .14);border-radius:10px;padding:9px;box-shadow:0 10px 30px rgb(0 0 0 / .36);pointer-events:auto;backdrop-filter:blur(12px)}
      .pn-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:7px}
      .pn-title{font-size:11.5px;font-weight:500;color:#e4e4e7;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .pn-toggle{appearance:none;border:1px solid rgb(255 255 255 / .16);background:transparent;color:#d4d4d8;font-size:11px;padding:3px 7px;border-radius:5px;cursor:pointer;white-space:nowrap}
      .pn-toggle.on{background:rgb(255 255 255 / .16);color:#fff}
      .pn-styles{display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-bottom:8px;padding-bottom:8px;border-bottom:1px solid rgb(255 255 255 / .1)}
      .pn-styles label{display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:11px;color:#a1a1aa}
      .pn-styles input[type=number],.pn-styles select{width:68px;background:rgb(255 255 255 / .08);color:#fff;border:1px solid rgb(255 255 255 / .14);border-radius:5px;padding:3px 5px;font-size:11px}
      .pn-styles input[type=color]{width:34px;height:22px;border:1px solid rgb(255 255 255 / .16);border-radius:4px;background:transparent;padding:0;cursor:pointer}
      .pn-row{display:flex;align-items:center;gap:6px}
      .pn-note{flex:1;min-width:0;background:rgb(255 255 255 / .08);color:#fff;border:1px solid rgb(255 255 255 / .15);border-radius:6px;padding:6px 8px;font-size:12px;outline:none}
      .pn-note:focus{border-color:rgb(255 255 255 / .36)}
    </style>
    <div class="box"></div><div class="tag"></div><div class="sel-layer"></div><div class="region"></div>
    <svg class="draw-svg"></svg>
    <div class="tb"></div><div class="pn"></div>`;
    box = shadow.querySelector(".box");
    tag = shadow.querySelector(".tag");
    selLayer = shadow.querySelector(".sel-layer");
    regionBox = shadow.querySelector(".region");
    drawSvg = shadow.querySelector(".draw-svg");
    toolbarEl = shadow.querySelector(".tb");
    panelEl = shadow.querySelector(".pn");

    const onUiClick = (e) => {
      const btn = e.target.closest?.("[data-act]");
      if (!btn) return;
      e.preventDefault();
      e.stopPropagation();
      const act = btn.getAttribute("data-act");
      if (act.startsWith("mode-")) { mode = act.slice(5); highlight(null); renderToolbar(); }
      else if (act === "undo-stroke") { strokes.pop(); renderStrokes(); renderToolbar(); renderPanel(); }
      else if (act === "toggle-style") { styleOpen = !styleOpen; renderPanel(); }
      else if (act === "send") { commitVisualPick(); }
      else if (act === "cancel") { cancelVisualPick(); }
    };
    toolbarEl.addEventListener("click", onUiClick);
    panelEl.addEventListener("click", onUiClick);
    document.documentElement.appendChild(host);
  }
  function isInOverlay(e) {
    return e.composedPath && e.composedPath().includes(host);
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
    if (!host) return;
    if (!el || mode !== "select") {
      box.style.display = "none";
      tag.style.display = "none";
      return;
    }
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
    if (isInOverlay(e)) return;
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
    if (!picking || isInOverlay(e)) return;
    if (mode === "region" && regionDrag) {
      selectedRegion = {
        x: Math.min(regionDrag.x, e.clientX + scrollX),
        y: Math.min(regionDrag.y, e.clientY + scrollY),
        width: Math.abs(e.clientX + scrollX - regionDrag.x),
        height: Math.abs(e.clientY + scrollY - regionDrag.y),
      };
      renderSelectionBoxes();
      return;
    }
    if (mode === "draw" && activeStroke) {
      activeStroke.push([Math.round(e.clientX + scrollX), Math.round(e.clientY + scrollY)]);
      renderStrokes();
      return;
    }
    if (mode === "select") {
      const el = elementAt(e.clientX, e.clientY);
      if (el && el !== hovered) highlight(el);
    }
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
  const PRIVATE_FIELD = /password|one-time|otp|cc-|card|cvc|cvv|ssn|secret|token|api-?key/i;
  /**
   * An element's HTML as the chat may have it: the build's marks, scripts, what is in private
   * fields and embedded files are left out. The copy is made in a document that loads and runs nothing.
   */
  function shareableHtml(el) {
    const copy = document.implementation.createHTMLDocument("").importNode(el, true);
    for (const n of [copy, ...copy.querySelectorAll("*")]) {
      if (n.tagName === "SCRIPT" || n.tagName === "STYLE") n.textContent = "";
      if (n.tagName === "TEXTAREA") n.textContent = "";
      if (n.tagName === "INPUT" && ["type", "name", "id", "autocomplete"].some((a) => PRIVATE_FIELD.test(n.getAttribute(a) || "") || (a === "type" && /^hidden$/i.test(n.getAttribute(a) || "")))) n.removeAttribute("value");
      for (const a of [...n.attributes]) {
        if (a.name.startsWith("data-astro-") || a.name === "nonce") n.removeAttribute(a.name);
        else if (/data:/i.test(a.value)) n.setAttribute(a.name, a.value.replace(/\bdata:[a-z0-9.+-]+\/[^"')\s]*/gi, "data:…"));
      }
    }
    return copy.outerHTML;
  }
  function info(el) {
    const r = el.getBoundingClientRect();
    let heading = "";
    for (let n = el; n && !heading; n = n.parentElement) {
      const h = n.matches?.("h1,h2,h3,h4") ? n : n.querySelector?.(":scope > h1, :scope > h2, :scope > h3, :scope > header h1, :scope > header h2");
      if (h) heading = one(h.textContent);
    }
    const html = shareableHtml(el);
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
      box: { x: Math.round(r.left + scrollX), y: Math.round(r.top + scrollY), width: Math.round(r.width), height: Math.round(r.height) },
      style: { color: cs.color, background: cs.backgroundColor, font: `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily.split(",")[0]}` },
    };
  }
  function commitVisualPick() {
    const diffs = [...styleChanges.values()];
    // The page as it is, not as it was tried: what was tried goes along as changes.
    restoreAllStyles();
    const region = selectedRegion && { x: Math.round(selectedRegion.x), y: Math.round(selectedRegion.y), width: Math.round(selectedRegion.width), height: Math.round(selectedRegion.height) };
    const primaryEl = selectedEls[0] || (mode === "select" && !region && !strokes.length ? hovered : null);
    const base = primaryEl
      ? info(primaryEl)
      : {
          url: location.href,
          path: location.pathname + location.search + location.hash,
          title: document.title,
          selector: "body",
          role: "region",
          tag: "body",
          name: selectedRegion ? `Region ${Math.round(selectedRegion.width)}×${Math.round(selectedRegion.height)}` : "Page annotation",
          text: "",
          html: "",
          section: "",
          source: [],
          box: region || { x: Math.round(scrollX), y: Math.round(scrollY), width: innerWidth, height: innerHeight },
          style: { color: "", background: "", font: "" },
        };
    const extraElements = selectedEls.slice(1).map((el) => info(el));
    // Studio draws the strokes on its picture of the page: in the window's coordinates, thinned to a fair size.
    const every = Math.max(1, Math.ceil(strokes.reduce((n, pts) => n + pts.length, 0) / 1500));
    const drawn = strokes.map((pts) => pts.filter((_p, i) => i % every === 0 || i === pts.length - 1).map((p) => [Math.round(p[0] - scrollX), Math.round(p[1] - scrollY)]));
    const payload = {
      ...base,
      ...(extraElements.length ? { elements: extraElements } : {}),
      ...(diffs.length ? { styleChanges: diffs } : {}),
      ...(region ? { region } : {}),
      ...(noteText.trim() ? { note: noteText.trim() } : {}),
      ...(drawn.length ? { strokes: drawn, viewport: { width: innerWidth, height: innerHeight } } : {}),
    };
    suppressUntil = Date.now() + 400;
    setPicking(false);
    send({ type: "point", info: payload });
  }
  function cancelVisualPick() {
    restoreAllStyles();
    setPicking(false);
    send({ type: "point-cancel" });
  }
  function onPointerDown(e) {
    if (isInOverlay(e)) return;
    if (!picking) {
      if (Date.now() <= suppressUntil) swallow(e);
      return;
    }
    swallow(e);
    if (e.button !== 0) return;
    if (mode === "region") {
      regionDrag = { x: e.clientX + scrollX, y: e.clientY + scrollY };
      selectedRegion = { ...regionDrag, width: 0, height: 0 };
      renderSelectionBoxes();
      return;
    }
    if (mode === "draw") {
      activeStroke = [[Math.round(e.clientX + scrollX), Math.round(e.clientY + scrollY)]];
      strokes.push(activeStroke);
      renderStrokes();
      return;
    }
    const el = elementAt(e.clientX, e.clientY) || hovered;
    if (!el) return;
    if (e.shiftKey) {
      const idx = selectedEls.indexOf(el);
      if (idx >= 0) selectedEls.splice(idx, 1);
      else selectedEls.push(el);
    } else {
      selectedEls = [el];
    }
    renderSelectionBoxes();
    renderToolbar();
    renderPanel();
  }
  function onPointerUp(e) {
    // The page never hears the end of a press it did not hear begin; a drag may end over the toolbar.
    swallow(e);
    if (!picking) return;
    if (mode === "region" && regionDrag) {
      regionDrag = null;
      if (selectedRegion && (selectedRegion.width < 8 || selectedRegion.height < 8)) selectedRegion = null;
      renderSelectionBoxes();
      renderToolbar();
      renderPanel();
    } else if (mode === "draw" && activeStroke) {
      activeStroke = null;
      renderToolbar();
      renderPanel();
    }
  }
  function onClick(e) {
    if (isInOverlay(e)) return;
    if (!picking) {
      if (Date.now() <= suppressUntil) swallow(e);
      return;
    }
    swallow(e);
  }
  function onKey(e) {
    if (!picking) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      cancelVisualPick();
    }
  }
  function setPicking(on) {
    picking = Boolean(on);
    if (picking) {
      pickedOn = location.href;
      overlay();
      mode = "select";
      selectedEls = [];
      selectedRegion = null;
      strokes = [];
      activeStroke = null;
      regionDrag = null;
      styleOpen = false;
      noteText = "";
      restoreAllStyles();
      if (box) box.style.display = "none";
      if (tag) tag.style.display = "none";
      hovered = null;
      host.style.display = "block";
      renderSelectionBoxes();
      renderStrokes();
      renderToolbar();
      renderPanel();
      setPickCursor(true);
    } else {
      restoreAllStyles();
      if (host) host.style.display = "none";
      hovered = null;
      selectedEls = [];
      selectedRegion = null;
      strokes = [];
      setPickCursor(false);
    }
    return picking;
  }
  addEventListener("pointermove", onMove, true);
  addEventListener("mousemove", onMove, true);
  addEventListener("pointerdown", onPointerDown, true);
  addEventListener("pointerup", onPointerUp, true);
  addEventListener("pointercancel", onPointerUp, true);
  for (const t of ["mousedown", "mouseup", "dblclick", "contextmenu", "auxclick"]) addEventListener(t, swallow, true);
  addEventListener("click", onClick, true);
  addEventListener("keydown", onKey, true);
  addEventListener("scroll", () => {
    if (!picking) return;
    if (hovered && mode === "select") highlight(hovered);
    renderSelectionBoxes();
    renderStrokes();
  }, true);

  // ------------------------------------------------------------------ the site's light or dark
  function applyTheme(t) {
    if (t !== "dark" && t !== "light") return null;
    const root = document.documentElement;
    if (root.hasAttribute("data-theme") || root.hasAttribute("data-theme-default")) root.setAttribute("data-theme", t);
    root.style.colorScheme = t;
    return t;
  }

  // ------------------------------------------------------------------ results of scripts Studio runs
  const results = new Map();
  const storeResult = (id, payload) => {
    reflectApply(mapSet, results, [id, payload]);
    while (reflectApply(mapSizeGet, results, []) > 50) {
      const oldest = reflectApply(mapIterNext, reflectApply(mapKeys, results, []), []).value;
      if (oldest === undefined) break;
      reflectApply(mapDelete, results, [oldest]);
    }
  };
  function start(id, fn) {
    requireAuth();
    relock();
    reflectApply(promiseThen, reflectApply(promiseThen, promiseResolve(), [fn]), [
      (v) => storeResult(id, { ok: true, value: v === undefined ? null : v }),
      (e) => storeResult(id, { ok: false, error: errText(e) }),
    ]);
    return id;
  }
  function take(id) {
    requireAuth();
    relock();
    const r = reflectApply(mapGet, results, [id]);
    if (!r) return null;
    reflectApply(mapDelete, results, [id]);
    try {
      return safeStringify(r);
    } catch {
      return safeStringify({ __proto__: null, ok: true, value: show(r.value) });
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

  const LAYOUT_PROPS = new Set([
    "width", "height", "top", "left", "right", "bottom",
    "margin", "margin-top", "margin-right", "margin-bottom", "margin-left",
    "padding", "padding-top", "padding-right", "padding-bottom", "padding-left",
  ]);
  const PLACEHOLDER_RE = /(?:^|[@./\s"'])(?:example\.(?:com|org|net)|[a-z0-9-]+\.(?:test|example))(?:$|[:/?#\s"'])/i;
  const maxDurMs = (s) => {
    if (!s) return 0;
    let max = 0;
    for (const part of String(s).split(",")) {
      const p = part.trim();
      const n = parseFloat(p);
      if (!Number.isFinite(n) || n <= 0) continue;
      max = Math.max(max, p.endsWith("ms") ? n : n * 1000);
    }
    return max;
  };
  const hasPlaceholderText = (val) => {
    if (typeof val === "string") return PLACEHOLDER_RE.test(val);
    if (isArray(val)) return val.some(hasPlaceholderText);
    if (val && typeof val === "object") return keysOf(val).some((k) => hasPlaceholderText(val[k]));
    return false;
  };

  /** Comprehensive visual, SEO/AEO, accessibility, overflow, motion, craft, image, and local-lab perf review of the current page. */
  function review() {
    const doc = document.documentElement;
    const vw = innerWidth;
    const scrollW = doc.scrollWidth;
    let overflowOffender = null;
    if (scrollW > vw + 1) {
      let worstRight = vw;
      for (const el of document.querySelectorAll("body *")) {
        if (reflectApply(setHas, SKIP, [el.tagName]) || el.id === "overt-canvas-pick" || el.id === "overt-agent-cursor" || hidden(el)) continue;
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
    const jsonLdPlaceholders = [];
    let jsonLdHasGraph = false;
    let jsonLdMissingGraph = false;
    for (let i = 0; i < jsonLdScripts.length; i++) {
      const rawLd = jsonLdScripts[i].textContent || "";
      if (/[<>]/.test(rawLd)) {
        jsonLdErrors.push(`block ${i + 1}: unescaped < or > inside JSON-LD script`);
      }
      try {
        const parsed = parseJson(rawLd);
        if (parsed && typeof parsed === "object" && isArray(parsed["@graph"]) && parsed["@graph"].length > 0) {
          jsonLdHasGraph = true;
        } else if (parsed) {
          jsonLdMissingGraph = true;
        }
        if (hasPlaceholderText(parsed)) {
          jsonLdPlaceholders.push(`block ${i + 1}`);
        }
      } catch (err) {
        jsonLdErrors.push(`block ${i + 1}: ${err && err.message ? err.message : "invalid JSON"}`);
      }
    }
    const metaDesc = document.querySelector('meta[name="description"]')?.getAttribute("content") || "";
    const canonical = document.querySelector('link[rel="canonical"]')?.getAttribute("href") || "";
    const ogImage = document.querySelector('meta[property="og:image"]')?.getAttribute("content") || "";
    const robots = document.querySelector('meta[name="robots"]')?.getAttribute("content") || "";

    let canonicalTrailingSlashMismatch = false;
    if (canonical) {
      try {
        const cu = new URL(canonical, location.href);
        if (cu.pathname !== "/" && cu.pathname.endsWith("/")) canonicalTrailingSlashMismatch = true;
      } catch {
        if (canonical !== "/" && canonical.endsWith("/")) canonicalTrailingSlashMismatch = true;
      }
    }
    const metaVal = (attr, name) => (document.querySelector(`meta[${attr}="${name}"]`)?.getAttribute("content") || "").trim();
    const ogMissing = [];
    for (const prop of ["og:title", "og:description", "og:type"]) {
      if (!metaVal("property", prop)) ogMissing.push(prop);
    }
    const twitterMissing = [];
    for (const name of ["twitter:card", "twitter:title"]) {
      if (!metaVal("name", name)) twitterMissing.push(name);
    }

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
    const heroLazy = [];
    const heroMissingFetchPriority = [];
    const belowFoldNotLazy = [];
    let checkedHeroLcp = false;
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

      const r = img.getBoundingClientRect();
      const pageTop = r.top + scrollY;
      const inChrome = Boolean(img.closest("header, nav, footer"));
      const isSubstantial = r.width >= 150 && r.height >= 100;
      if (!inChrome && isSubstantial) {
        const loading = (img.getAttribute("loading") || "").toLowerCase();
        const fp = (img.getAttribute("fetchpriority") || "").toLowerCase();
        if (!checkedHeroLcp && pageTop < innerHeight && r.bottom + scrollY > 0) {
          checkedHeroLcp = true;
          if (loading === "lazy") heroLazy.push(clip(src, 120));
          if (fp !== "high") heroMissingFetchPriority.push(clip(src, 120));
        } else if (pageTop >= innerHeight) {
          if (loading !== "lazy") belowFoldNotLazy.push(clip(src, 120));
        }
      }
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

    // ------------------------------------------------------------------ Motion & Craft Linter
    let hasReducedMotionRule = false;
    let hasStyleAnimations = false;
    let readableRuleCount = 0;
    const layoutKeyframeNames = new Set();
    const cssTransitionAll = [];
    const hoverSelectors = [];
    const focusSelectors = [];
    const collectHoverFocus = (selText, list) => {
      for (const raw of selText.split(",")) {
        const cleaned = raw
          .replace(/::?(?:before|after|hover|focus-visible|focus-within|focus|active)\b/gi, "")
          .trim();
        list.push(cleaned || "*");
      }
    };
    const walkRules = (rules, inReducedMotion, parentSel = "") => {
      for (const rule of rules) {
        readableRuleCount++;
        if (rule.style && typeof rule.selectorText === "string") {
          const rawSel = rule.selectorText;
          const sel = parentSel
            ? rawSel
                .split(",")
                .map((s) => {
                  const t = s.trim();
                  const p = parentSel.includes(",") ? `:is(${parentSel})` : parentSel;
                  return t.includes("&") ? t.replace(/&/g, p) : `${p} ${t}`;
                })
                .join(", ")
            : rawSel;
          if (/overt-canvas-pick|overt-agent-cursor|astro-dev-toolbar/.test(sel)) continue;
          if (/:hover\b/i.test(sel)) collectHoverFocus(sel, hoverSelectors);
          if (/:focus(?:-visible|-within)?\b/i.test(sel)) collectHoverFocus(sel, focusSelectors);
          if (!inReducedMotion) {
            const tp = (rule.style.transitionProperty || "").toLowerCase();
            const tdRaw = (rule.style.transitionDuration || "").trim();
            const td = maxDurMs(tdRaw);
            const tdActive = td > 0 || (Boolean(tdRaw) && tdRaw !== "0s" && tdRaw !== "0ms");
            const an = (rule.style.animationName || "").toLowerCase();
            const adRaw = (rule.style.animationDuration || "").trim();
            const ad = maxDurMs(adRaw);
            const adActive = ad > 0 || (Boolean(adRaw) && adRaw !== "0s" && adRaw !== "0ms");
            if (tdActive && tp.split(",").some((p) => p.trim() === "all")) {
              cssTransitionAll.push(clip(sel, 80));
            }
            if (tdActive || (an && an !== "none" && adActive)) {
              hasStyleAnimations = true;
            }
          }
          if (rule.cssRules && rule.cssRules.length) {
            walkRules(rule.cssRules, inReducedMotion, sel);
          }
        } else if (rule.cssRules && typeof rule.name === "string") {
          hasStyleAnimations = true;
          let touchesLayout = false;
          for (const kf of rule.cssRules) {
            if (!kf.style) continue;
            for (const lp of LAYOUT_PROPS) {
              if (kf.style.getPropertyValue(lp)) {
                touchesLayout = true;
                break;
              }
            }
            if (touchesLayout) break;
          }
          if (touchesLayout) layoutKeyframeNames.add(rule.name);
        } else if (rule.cssRules) {
          const cond = rule.conditionText || rule.media?.mediaText || "";
          const isReduced = inReducedMotion || /prefers-reduced-motion/i.test(cond);
          if (/prefers-reduced-motion/i.test(cond)) hasReducedMotionRule = true;
          if (rule.cssRules.length) walkRules(rule.cssRules, isReduced, parentSel);
        }
      }
    };
    for (const sheet of document.styleSheets) {
      const ownerId = sheet.ownerNode && sheet.ownerNode.id;
      if (ownerId && ownerId.startsWith("overt-")) continue;
      try {
        if (sheet.cssRules) walkRules(sheet.cssRules, false);
      } catch {
        // Cross-origin stylesheet cannot be inspected.
      }
    }

    const transitionAllSet = new Set(cssTransitionAll);
    const layoutAnimations = [];
    const scaleZeroHidden = [];
    let hasComputedAnimations = false;
    const allBodyEls = [...document.querySelectorAll("body *")];
    for (const el of allBodyEls) {
      if (reflectApply(setHas, SKIP, [el.tagName]) || el.id === "overt-canvas-pick" || el.id === "overt-agent-cursor") continue;
      if (el.closest("#overt-canvas-pick, astro-dev-toolbar")) continue;
      const cs = getComputedStyle(el);
      const td = maxDurMs(cs.transitionDuration);
      const ad = maxDurMs(cs.animationDuration);
      if (td > 0) {
        hasComputedAnimations = true;
        const props = cs.transitionProperty.split(",").map((p) => p.trim().toLowerCase());
        if (props.includes("all")) transitionAllSet.add(cssPath(el));
        if (props.some((p) => LAYOUT_PROPS.has(p))) {
          layoutAnimations.push({ selector: cssPath(el), property: props.filter((p) => LAYOUT_PROPS.has(p)).join(", ") });
        }
      }
      if (ad > 0 && cs.animationName && cs.animationName !== "none") {
        hasComputedAnimations = true;
        for (const animName of cs.animationName.split(",")) {
          const trimmed = animName.trim();
          if (layoutKeyframeNames.has(trimmed)) {
            layoutAnimations.push({ selector: cssPath(el), animation: trimmed });
          }
        }
      }
      // Detect scale(0) hiding real visible content (not aria-hidden/hidden/sr-only/closed details).
      if (!el.hidden && el.getAttribute("aria-hidden") !== "true" && !el.closest("[hidden], [aria-hidden='true'], details:not([open]), .sr-only")) {
        if (cs.display !== "none" && cs.visibility !== "hidden") {
          const isZeroScale = cs.scale === "0" || cs.transform === "matrix(0, 0, 0, 0, 0, 0)" || /^matrix3d\(\s*0\s*,/.test(cs.transform);
          if (isZeroScale && (one(el.textContent || "").length > 0 || el.querySelector("img"))) {
            scaleZeroHidden.push({ selector: cssPath(el), text: clip(one(el.textContent || ""), 50) });
          }
        }
      }
    }

    const nestedReveals = [];
    const scrolledPastInvisible = [];
    for (const el of document.querySelectorAll("[data-reveal]")) {
      if (el.parentElement?.closest("[data-reveal]")) {
        nestedReveals.push(cssPath(el));
      }
      if (!hidden(el) && el.getAttribute("aria-hidden") !== "true") {
        const r = el.getBoundingClientRect();
        // Element was scrolled past (above viewport) or is in/above viewport after scrolling, yet still at opacity 0.
        if ((r.bottom <= 0 || (scrollY > 40 && r.top < innerHeight)) && parseFloat(getComputedStyle(el).opacity) === 0) {
          scrolledPastInvisible.push({ selector: cssPath(el), text: clip(one(el.textContent || ""), 50) });
        }
      }
    }

    const hasMotionAttrs = document.querySelector("[data-reveal], [data-scroll], [data-count]") !== null;
    const hasAnimations = hasStyleAnimations || hasComputedAnimations || hasMotionAttrs;
    const missingReducedMotion = hasAnimations && !hasReducedMotionRule;

    // Reveal fatigue: >75% of content sections (>= 3) sharing the identical entrance reveal.
    const contentSections = [...document.querySelectorAll("main > section, main > article, body > section")].filter(
      (s) => !s.closest("header, nav, footer") && !hidden(s),
    );
    let revealFatigue = null;
    if (contentSections.length >= 3) {
      const counts = new Map();
      for (const sec of contentSections) {
        const revEl = sec.hasAttribute("data-reveal") ? sec : sec.querySelector("[data-reveal]");
        const kind = revEl ? (revEl.getAttribute("data-reveal") || "default").trim().toLowerCase() : "";
        if (kind) counts.set(kind, (counts.get(kind) || 0) + 1);
      }
      let dominant = "";
      let maxCount = 0;
      for (const [k, c] of counts) {
        if (c > maxCount) {
          dominant = k;
          maxCount = c;
        }
      }
      if (maxCount >= 3 && maxCount / contentSections.length > 0.75) {
        revealFatigue = {
          dominant,
          count: maxCount,
          total: contentSections.length,
          ratio: Number((maxCount / contentSections.length).toFixed(2)),
        };
      }
    }

    // Skipped heading levels (e.g. H1 -> H3).
    const skippedHeadings = [];
    let prevHeadingLevel = 0;
    for (const h of document.querySelectorAll("h1, h2, h3, h4, h5, h6")) {
      if (hidden(h)) continue;
      const lvl = Number(h.tagName.slice(1));
      if (prevHeadingLevel > 0 && lvl > prevHeadingLevel + 1) {
        skippedHeadings.push({ from: prevHeadingLevel, to: lvl, selector: cssPath(h), text: clip(one(h.textContent || ""), 50) });
      }
      prevHeadingLevel = lvl;
    }

    // Broken inline SVGs (zero bounding box on rendered SVG).
    const brokenSvgs = [];
    for (const svg of document.querySelectorAll("body svg")) {
      if (svg.closest("#overt-canvas-pick, #overt-agent-cursor, astro-dev-toolbar, [hidden]")) continue;
      const cs = getComputedStyle(svg);
      if (cs.display === "none" || cs.visibility === "hidden") continue;
      let invisibleAncestor = false;
      for (let p = svg.parentElement; p; p = p.parentElement) {
        const pcs = getComputedStyle(p);
        if (pcs.display === "none" || pcs.visibility === "hidden") {
          invisibleAncestor = true;
          break;
        }
      }
      if (invisibleAncestor) continue;
      const hasShapes = svg.querySelector("path, circle, ellipse, rect, line, polyline, polygon, text, use") !== null;
      if (!hasShapes && svg.querySelector("defs, symbol")) continue;
      const r = svg.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) {
        brokenSvgs.push({ selector: cssPath(svg) });
      }
    }

    // Declared web fonts that failed to load.
    const failedFonts = [];
    try {
      if (document.fonts) {
        const seenErr = new Set();
        for (const f of document.fonts) {
          if (f.status === "error" && !seenErr.has(f.family)) {
            seenErr.add(f.family);
            failedFonts.push(f.family.replace(/^["']|["']$/g, ""));
          }
        }
      }
    } catch {
      // Ignore
    }

    // Interactive buttons/links missing :hover or :focus visual feedback.
    const missingHoverFocusFeedback = [];
    if (readableRuleCount > 0) {
      const matchesAny = (el, selectors) => {
        for (const s of selectors) {
          try {
            if (el.matches(s)) return true;
          } catch {
            // Skip complex selector
          }
        }
        return false;
      };
      const interactive = [...document.querySelectorAll("a[href], button")].filter((el) => !hidden(el)).slice(0, 40);
      for (const el of interactive) {
        const cls = typeof el.className === "string" ? el.className : "";
        const hasHover = matchesAny(el, hoverSelectors) || /\bhover:/.test(cls);
        const hasFocus = matchesAny(el, focusSelectors) || /\bfocus(?:-visible)?:/.test(cls);
        if (!hasHover || !hasFocus) {
          missingHoverFocusFeedback.push({
            selector: cssPath(el),
            text: clip(nameOf(el), 40),
            missing: !hasHover && !hasFocus ? "hover & focus" : !hasHover ? "hover" : "focus",
          });
        }
      }
    }

    // data-count used on a year (e.g. 2026) or currency price.
    const badDataCount = [];
    for (const el of document.querySelectorAll("[data-count]")) {
      const rawText = one(el.textContent || "");
      const rawAttr = one(el.getAttribute("data-count") || "");
      const prefixAttr = one(el.getAttribute("data-prefix") || "");
      const suffixAttr = one(el.getAttribute("data-suffix") || "");
      const prevText = el.previousSibling && el.previousSibling.nodeType === 3 ? one(el.previousSibling.textContent || "") : "";
      const nextText = el.nextSibling && el.nextSibling.nodeType === 3 ? one(el.nextSibling.textContent || "") : "";
      const combined = `${prefixAttr} ${rawAttr} ${rawText} ${suffixAttr}`.trim();
      const hasAdjacentCurrency = /[$€£¥₹]\s*$/.test(prevText) || /^\s*(?:USD|EUR|GBP)\b/i.test(nextText);
      const isCurrency = /[$€£¥₹]|\b(?:USD|EUR|GBP)\b/i.test(`${prefixAttr} ${rawText} ${suffixAttr}`) || hasAdjacentCurrency;
      const isYear = /^\s*(?:19|20)\d{2}\s*$/.test(rawText) || /^\s*(?:19|20)\d{2}\s*$/.test(rawAttr);
      if (isCurrency || isYear) {
        badDataCount.push({ selector: cssPath(el), value: clip(combined, 40), reason: isCurrency ? "currency" : "year" });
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
      seo: {
        canonicalTrailingSlashMismatch,
        jsonLdHasGraph,
        jsonLdMissingGraph: jsonLdScripts.length > 0 && jsonLdMissingGraph && !jsonLdHasGraph,
        jsonLdPlaceholders,
        ogMissing,
        twitterMissing,
      },
      images: {
        missingAlt: missingAlt.slice(0, 8),
        missingDimensions: missingDimensions.slice(0, 8),
        broken: brokenImages.slice(0, 8),
        oversizedOver300KB: oversizedImages.slice(0, 8),
        heroLazy: heroLazy.slice(0, 4),
        heroMissingFetchPriority: heroMissingFetchPriority.slice(0, 4),
        belowFoldNotLazy: belowFoldNotLazy.slice(0, 8),
      },
      accessibility: {
        unlabeledInputs: unlabeledInputs.slice(0, 8),
        smallTargets: smallTargets.slice(0, 8),
        lowContrast: lowContrast.slice(0, 8),
      },
      motion: {
        hasAnimations,
        hasReducedMotionRule,
        missingReducedMotion,
        transitionAll: [...transitionAllSet].slice(0, 8),
        layoutAnimations: layoutAnimations.slice(0, 8),
        scaleZeroHidden: scaleZeroHidden.slice(0, 8),
        nestedReveals: nestedReveals.slice(0, 8),
        scrolledPastInvisible: scrolledPastInvisible.slice(0, 8),
        revealFatigue,
      },
      craft: {
        skippedHeadings: skippedHeadings.slice(0, 8),
        brokenSvgs: brokenSvgs.slice(0, 8),
        failedFonts: failedFonts.slice(0, 8),
        missingHoverFocusFeedback: missingHoverFocusFeedback.slice(0, 8),
        badDataCount: badDataCount.slice(0, 8),
      },
      invisibleAboveFold: invisibleAtPaint.slice(0, 6),
      localLabVitals: {
        note: "Local lab measurements from this Canvas WebView (not field CrUX data).",
        cls: Number(labCls.toFixed(4)),
        lcpMs: labLcpMs,
      },
    };
  }

  defineProperty(window, "__overtCanvas", {
    value: freeze({
      page,
      drain,
      outline: (opts) => {
        relock();
        return outline(opts);
      },
      where: () => {
        relock();
        return where();
      },
      review: () => {
        relock();
        return review();
      },
      click: (t) => {
        requireAuth();
        relock();
        return doClick(t);
      },
      hover: (t) => {
        relock();
        return hover(t);
      },
      fill: (t, field) => {
        requireAuth();
        relock();
        return doFill(t, field);
      },
      // `text` is what to type here, never the element to look for.
      type: (t) => {
        requireAuth();
        relock();
        return doFill({ value: t.text ?? t.value ?? "", append: t.append, submit: t.submit }, findField(t));
      },
      press: (t) => {
        requireAuth();
        relock();
        return doPress(t);
      },
      scroll: (t) => {
        requireAuth();
        relock();
        return doScroll(t);
      },
      idle: (quiet) => {
        relock();
        return idle(quiet);
      },
      theme: (t) => {
        requireAuth();
        relock();
        return applyTheme(t);
      },
      pick: (on) => {
        requireAuth();
        relock();
        return setPicking(on);
      },
      picking: () => {
        relock();
        return picking;
      },
      errorOverlay: () => {
        relock();
        return errorOverlay();
      },
      start,
      take,
      logs: (since = 0, level) => {
        relock();
        return logs.filter((l) => l.n > since && (!level || l.level === level || (level === "warn+" && (l.level === "warn" || l.level === "error"))));
      },
      network: (since = 0) => {
        relock();
        return net.filter((r) => r.n > since);
      },
      net: (since = 0, failedOnly = false) => {
        relock();
        return net.filter((r) => r.n > since && (!failedOnly || r.status === 0 || Boolean(r.error) || (typeof r.status === "number" && r.status >= 400)));
      },
      clearLogs: () => {
        requireAuth();
        relock();
        logs.length = 0;
        net.length = 0;
      },
      __eval: (cap, fn) => {
        if (typeof cap !== "string" || CAP === null || cap !== CAP || typeof fn !== "function") {
          throw new Error("Unauthorized");
        }
        unlocked = true;
        try {
          const v = fn();
          unlocked = false;
          return safeStringify({ __proto__: null, ok: true, value: v === undefined ? null : v });
        } catch (e) {
          unlocked = false;
          return safeStringify({ __proto__: null, ok: false, error: errText(e) });
        } finally {
          unlocked = false;
        }
      },
    }),
    enumerable: false,
    writable: false,
    configurable: false,
  });
})();
