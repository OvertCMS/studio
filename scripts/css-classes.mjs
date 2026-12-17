#!/usr/bin/env node
/**
 * Class names Studio's stylesheets define, and where they are used: catches one class name doing
 * two jobs, as when `.site-item` was both the site menu's row (shell.css) and a card of the
 * browser's structured preview (browser.css), and the menu rendered as a stacked tile.
 *
 * A stylesheet "defines" a class when a rule styles it on its own: a selector of one compound with
 * exactly that class (`.site-item`, `button.site-item:hover`, `.site-item[aria-checked]`). Scoped
 * rules (`.browser .btn`) and modifiers (`.btn.on`) refine a class and do not define it.
 *
 *   node scripts/css-classes.mjs            the collisions (a class defined in two stylesheets); exit 1 if any
 *   node scripts/css-classes.mjs --all      every class: the stylesheets that define it, the files that use it
 *
 * Zero dependencies. The unit test (test/css-classes.test.ts) runs the same check.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");

/**
 * Classes a stylesheet may share with another one on purpose, with the reason. Keep this short:
 * a shared name is a shared component, not two components that happen to agree.
 */
export const SHARED = new Map([]);

function files(dir, ext) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...files(p, ext));
    else if (ext.some((x) => e.name.endsWith(x))) out.push(p);
  }
  return out;
}

/** Splits at top-level commas or whitespace combinators, leaving anything in parentheses whole. */
function split(text, at) {
  const parts = [];
  let depth = 0;
  let cur = "";
  for (const ch of text) {
    if (ch === "(" || ch === "[") depth++;
    if (ch === ")" || ch === "]") depth--;
    if (depth === 0 && at(ch)) {
      if (cur.trim()) parts.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

/** Each rule's selector text, inside @media and @container blocks too. */
export function selectorsOf(css) {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const out = [];
  let depth = 0;
  let start = 0;
  const stack = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "{") {
      const head = text.slice(start, i).trim();
      const at = head.startsWith("@");
      // Inside @keyframes, "from"/"50%" are not selectors.
      const inFrames = stack.some((s) => /^@(-webkit-)?keyframes/.test(s));
      if (!at && !inFrames && head) out.push(...split(head, (c) => c === ","));
      stack.push(head);
      depth++;
      start = i + 1;
    } else if (ch === "}") {
      stack.pop();
      depth--;
      start = i + 1;
    } else if (ch === ";" && depth >= 0) {
      start = i + 1;
    }
  }
  return out;
}

/** The class a selector defines on its own, if it does (see the header). */
export function definedBy(selector) {
  const compounds = split(selector, (c) => c === " " || c === ">" || c === "+" || c === "~");
  if (compounds.length !== 1) return null;
  const bare = compounds[0].replace(/\([^)]*\)/g, "").replace(/\[[^\]]*\]/g, "");
  const classes = [...bare.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)].map((m) => m[1]);
  return classes.length === 1 ? classes[0] : null;
}

/** Every class named in a source file's className strings and cx() calls (a close guess, enough to list users). */
function usedIn(source) {
  const names = new Set();
  for (const m of source.matchAll(/className=\{?["'`]([^"'`]+)["'`]/g)) for (const c of m[1].split(/\s+/)) if (/^[a-z][\w-]*$/.test(c)) names.add(c);
  for (const m of source.matchAll(/cx\(([^)]*)\)/g)) for (const s of m[1].matchAll(/["'`]([a-z][\w -]*)["'`]/g)) for (const c of s[1].split(/\s+/)) if (/^[a-z][\w-]*$/.test(c)) names.add(c);
  return names;
}

/** class → { defined: stylesheets that define it, used: source files that name it }. */
export function classMap(root = ROOT) {
  const map = new Map();
  const entry = (c) => map.get(c) ?? (map.set(c, { defined: new Set(), used: new Set() }), map.get(c));
  for (const f of files(join(root, "src"), [".css"])) {
    for (const sel of selectorsOf(readFileSync(f, "utf8"))) {
      const c = definedBy(sel);
      if (c) entry(c).defined.add(relative(root, f));
    }
  }
  for (const f of files(join(root, "src"), [".tsx", ".ts"])) for (const c of usedIn(readFileSync(f, "utf8"))) if (map.has(c)) entry(c).used.add(relative(root, f));
  return map;
}

/** Classes two stylesheets define, minus the ones shared on purpose. */
export function collisions(root = ROOT) {
  return [...classMap(root)].filter(([c, e]) => e.defined.size > 1 && !SHARED.has(c)).map(([c, e]) => ({ class: c, defined: [...e.defined], used: [...e.used] }));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (process.argv.includes("--all")) {
    for (const [c, e] of [...classMap()].sort(([a], [b]) => a.localeCompare(b))) console.log(`.${c}\t${[...e.defined].join(", ")}\t${[...e.used].join(", ")}`);
  } else {
    const found = collisions();
    for (const x of found) console.log(`.${x.class}: defined in ${x.defined.join(" and ")}; used in ${x.used.join(", ") || "nothing"}`);
    console.log(found.length ? `${found.length} class(es) defined by two stylesheets.` : "No class is defined by two stylesheets.");
    process.exit(found.length ? 1 : 0);
  }
}
