/**
 * Studio takes the active site's accent for three things only: the Send button, the Publish
 * button, and the outline Point to ask draws on the page. The canvas manifest (or STUDIO_THEME)
 * gives a few tokens per theme (background, surface, text, muted, line, accent, accentText,
 * danger); everything else in Studio (surfaces, text, switches, focus rings) stays its own
 * (styles/tokens.css). The accent is a fill: its text (the site's accentText, else black or white)
 * reads on it at 4.5:1, the fill darkened or lightened as far as that needs. A site without an
 * accent keeps Studio's ink.
 */
import type { ThemeTokens } from "../../canvas/bridge";

export type RGB = [number, number, number, number];

const clamp = (n: number, lo = 0, hi = 255) => Math.min(hi, Math.max(lo, n));

function hsl(h: number, s: number, l: number): [number, number, number] {
  s /= 100;
  l /= 100;
  const k = (n: number) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [Math.round(f(0) * 255), Math.round(f(8) * 255), Math.round(f(4) * 255)];
}

/** Parses #rgb, #rrggbb, #rrggbbaa, rgb()/rgba() and hsl()/hsla(). Anything else: null. */
export function parseColor(input: string | undefined): RGB | null {
  if (!input) return null;
  const s = input.trim().toLowerCase();
  let m = /^#([0-9a-f]{3,8})$/.exec(s);
  if (m) {
    const h = m[1]!;
    if (h.length === 3 || h.length === 4) {
      const v = [...h].map((c) => parseInt(c + c, 16));
      return [v[0]!, v[1]!, v[2]!, h.length === 4 ? v[3]! / 255 : 1];
    }
    if (h.length === 6 || h.length === 8) {
      const v = [0, 2, 4, 6].map((i) => parseInt(h.slice(i, i + 2), 16));
      return [v[0]!, v[1]!, v[2]!, h.length === 8 ? v[3]! / 255 : 1];
    }
    return null;
  }
  m = /^rgba?\(\s*([\d.]+%?)[\s,]+([\d.]+%?)[\s,]+([\d.]+%?)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/.exec(s);
  if (m) {
    const ch = (v: string) => (v.endsWith("%") ? (parseFloat(v) * 255) / 100 : parseFloat(v));
    const al = m[4] ? (m[4].endsWith("%") ? parseFloat(m[4]) / 100 : parseFloat(m[4])) : 1;
    return [clamp(Math.round(ch(m[1]!))), clamp(Math.round(ch(m[2]!))), clamp(Math.round(ch(m[3]!))), al];
  }
  m = /^hsla?\(\s*([\d.]+)(?:deg)?[\s,]+([\d.]+)%[\s,]+([\d.]+)%(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/.exec(s);
  if (m) {
    const [r, g, b] = hsl(parseFloat(m[1]!), parseFloat(m[2]!), parseFloat(m[3]!));
    const al = m[4] ? (m[4].endsWith("%") ? parseFloat(m[4]) / 100 : parseFloat(m[4])) : 1;
    return [r, g, b, al];
  }
  if (s === "white") return [255, 255, 255, 1];
  if (s === "black") return [0, 0, 0, 1];
  return null;
}

export const toHex = ([r, g, b]: RGB) => `#${[r, g, b].map((n) => Math.round(n).toString(16).padStart(2, "0")).join("")}`;
const rgba = ([r, g, b]: RGB, a: number) => `rgb(${Math.round(r)} ${Math.round(g)} ${Math.round(b)} / ${a})`;

/** `a` blended over `b`: weight 0 is b, 1 is a. */
export function mix(a: RGB, b: RGB, weight: number): RGB {
  return [a[0] * weight + b[0] * (1 - weight), a[1] * weight + b[1] * (1 - weight), a[2] * weight + b[2] * (1 - weight), 1];
}

function luminance([r, g, b]: RGB): number {
  const lin = (c: number) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

export function contrast(a: RGB, b: RGB): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** Moves `color` towards black or white (whichever reads better on `bg`) until it reaches `ratio`. */
export function ensureContrast(color: RGB, bg: RGB, ratio: number): RGB {
  if (contrast(color, bg) >= ratio) return color;
  const target: RGB = luminance(bg) > 0.4 ? [0, 0, 0, 1] : [255, 255, 255, 1];
  for (let w = 0.05; w <= 1.0001; w += 0.05) {
    const c = mix(target, color, w);
    if (contrast(c, bg) >= ratio) return c;
  }
  return target;
}

/** Black or white, whichever reads better on `bg`. */
export function onColor(bg: RGB): RGB {
  return contrast([255, 255, 255, 1], bg) >= contrast([17, 17, 17, 1], bg) ? [255, 255, 255, 1] : [17, 17, 17, 1];
}

/** Studio's ink in each theme (styles/tokens.css): the fill when a site has no accent. */
export const INK: Record<"light" | "dark", RGB> = { light: [26, 26, 26, 1], dark: [240, 240, 240, 1] };

/**
 * The accent variables for one theme of the site: its accent as a fill, with a foreground that
 * reads on it at 4.5:1. Missing or unreadable tokens: none. A site without an accent keeps ink.
 */
export function themeVariables(tokens: ThemeTokens | undefined, dark: boolean): Record<string, string> | null {
  if (!tokens) return null;
  const bg = parseColor(tokens.background);
  const text = parseColor(tokens.text);
  if (!bg || !text) return null;
  // A pair that cannot be read at all is not the site's interface colours.
  if (contrast(bg, text) < 3) return null;
  const own = parseColor(tokens.accent);
  const fill: RGB = own ? [own[0], own[1], own[2], 1] : INK[dark ? "dark" : "light"];
  // The site's own text on its accent, when it meant one; else black or white.
  const wanted = parseColor(tokens.accentText);
  const fg: RGB = wanted && own && contrast(wanted, fill) >= 3 ? [wanted[0], wanted[1], wanted[2], 1] : onColor(fill);
  // The fill gives way (darker under light text, lighter under dark) until the text reads.
  const accent = ensureContrast(fill, fg, 4.5);
  return {
    "--accent": toHex(accent),
    "--accent-fg": toHex(fg),
    "--accent-soft": rgba(accent, dark ? 0.16 : 0.1),
  };
}

export interface ThemePair {
  light?: ThemeTokens;
  dark?: ThemeTokens;
}

/** The stylesheet that puts a site's accent on Studio, or "" for Studio's own. */
export function themeStylesheet(theme: ThemePair | null | undefined): string {
  if (!theme) return "";
  const light = themeVariables(theme.light, false);
  const dark = themeVariables(theme.dark, true);
  const block = (sel: string, vars: Record<string, string> | null) => (vars ? `${sel}{${Object.entries(vars).map(([k, v]) => `${k}:${v}`).join(";")}}` : "");
  return block(":root", light) + block(':root[data-ui="dark"]', dark);
}

const STYLE_ID = "studio-site-theme";

/** Applies (or removes) the site's accent. */
export function applyTheme(theme: ThemePair | null | undefined) {
  if (typeof document === "undefined") return;
  const css = themeStylesheet(theme);
  let el = document.getElementById(STYLE_ID) as HTMLStyleElement | null;
  if (!css) {
    el?.remove();
    return;
  }
  if (!el) {
    el = document.createElement("style");
    el.id = STYLE_ID;
    document.head.append(el);
  }
  if (el.textContent !== css) el.textContent = css;
}

/** Validates a theme object from an untrusted source (the manifest, the environment). */
export function asThemePair(value: unknown): ThemePair | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  const tokens = (t: unknown): ThemeTokens | undefined => {
    if (!t || typeof t !== "object") return undefined;
    const o = t as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const k of ["background", "surface", "text", "muted", "line", "accent", "accentText", "danger"]) {
      if (typeof o[k] === "string" && (o[k] as string).length < 64 && parseColor(o[k] as string)) out[k] = o[k] as string;
    }
    return out.background && out.text ? (out as unknown as ThemeTokens) : undefined;
  };
  const pair = { light: tokens(v.light), dark: tokens(v.dark) };
  return pair.light || pair.dark ? pair : null;
}
