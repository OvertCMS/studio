/**
 * Custom tooltips: a small dark label (12px, radius 6) under an icon button after a short
 * wait (400ms), or at once when another was just showing. One listener for the whole app reads
 * `data-tip` from whatever the pointer rests on, or what keyboard focus lands on, so a control
 * only says `data-tip="Reload"` (and `data-tip-kbd="⌘R"` for its shortcut, shown muted), and a
 * truncated label adds `data-tip-overflow` to show its full text only when it is cut short (or
 * `data-tip-overflow=".part"`: only when that label inside the control is cut short or hidden). A tip
 * never takes the pointer, and goes on a click, a scroll, Escape or when the control leaves.
 *
 * A truncated label's tip starts where its text starts, so the full text reads on from the cut
 * one, and wraps inside the nearest `data-tip-bounds` area (the sidebar) instead of spilling over
 * the page beside it. Every tip wraps rather than run out of its box, and stays in the window.
 */
import { onDesktopEvent, viewRects } from "../desktop/browser";
import { formatShortcut } from "../lib/shortcuts";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

const DELAY = 400;
/** How long after one tip hides the next shows at once (moving along a toolbar). */
const WARM = 300;
const GAP = 6;
/** The tip's own inset (padding + border), so a truncated label's tip lines its text up with the label's. */
const INSET = 10;
/** The least room a bounded area must leave a tip before it wraps in the window instead. */
const MIN_BOUNDED = 160;
const EDGE = 6;

interface Rect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

interface Tip {
  text: string;
  kbd?: string;
  anchor: Rect;
  /** Non-null for truncated labels (`data-tip-overflow`), anchoring the tip's left edge to the label's text. */
  start: number | null;
  maxWidth?: number;
}

interface Placed {
  left: number;
  top: number;
}

const tipOf = (el: EventTarget | null): HTMLElement | null => (el instanceof Element ? (el.closest("[data-tip]") as HTMLElement | null) : null);

function overlapArea(a: Rect, b: Rect): number {
  const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
  const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  return w > 0 && h > 0 ? w * h : 0;
}

function clamp(v: number, min: number, max: number): number {
  return max < min ? min : Math.max(min, Math.min(max, v));
}

/**
 * Picks a position inside the viewport that never hides behind a native Canvas webview (`viewRects()`).
 * Prefers below, then above, then left (ideal for top-right tab-bar controls like Publish), then right.
 */
export function positionTooltip(
  anchor: Rect,
  w: number,
  h: number,
  viewport: { width: number; height: number },
  views: readonly Rect[],
  start: number | null = null,
): Placed {
  const maxLeft = Math.max(EDGE, viewport.width - EDGE - w);
  const maxTop = Math.max(EDGE, viewport.height - EDGE - h);
  const baseX = clamp(start !== null ? start : anchor.left + (anchor.right - anchor.left) / 2 - w / 2, EDGE, maxLeft);
  const midY = clamp(anchor.top + (anchor.bottom - anchor.top) / 2 - h / 2, EDGE, maxTop);

  const candidates: Placed[] = [
    { left: baseX, top: anchor.bottom + GAP },
    { left: baseX, top: anchor.top - GAP - h },
    { left: anchor.left - GAP - w, top: midY },
    { left: anchor.right + GAP, top: midY },
  ];

  const fitsWindow = (p: Placed) => p.left >= EDGE && p.top >= EDGE && p.left + w <= viewport.width - EDGE + 0.5 && p.top + h <= viewport.height - EDGE + 0.5;
  const viewOverlap = (p: Placed) => {
    const r: Rect = { left: p.left, right: p.left + w, top: p.top, bottom: p.top + h };
    return views.reduce((sum, v) => sum + overlapArea(r, v), 0);
  };

  for (const c of candidates) {
    if (fitsWindow(c) && viewOverlap(c) === 0) return c;
  }

  // Try side candidates shifted vertically above any overlapping view (e.g. tall tip on a top-bar button).
  for (const sideLeft of [anchor.left - GAP - w, anchor.right + GAP]) {
    if (sideLeft < EDGE || sideLeft + w > viewport.width - EDGE + 0.5) continue;
    const touching = views.filter((v) => sideLeft < v.right && sideLeft + w > v.left);
    const ceiling = touching.length ? Math.min(...touching.map((v) => v.top)) - EDGE - h : maxTop;
    if (ceiling >= EDGE) {
      const p = { left: sideLeft, top: clamp(midY, EDGE, ceiling) };
      if (viewOverlap(p) === 0) return p;
    }
  }

  // Fallback: clamp inside viewport and pick the candidate with the smallest overlap against native views.
  let best: Placed = { left: baseX, top: clamp(anchor.bottom + GAP, EDGE, maxTop) };
  let bestScore = Number.POSITIVE_INFINITY;
  for (const c of candidates) {
    const clamped = { left: clamp(c.left, EDGE, maxLeft), top: clamp(c.top, EDGE, maxTop) };
    const score = viewOverlap(clamped);
    if (score < bestScore) {
      bestScore = score;
      best = clamped;
    }
  }
  return best;
}

export function Tooltips() {
  const [tip, setTip] = useState<Tip | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const [placed, setPlaced] = useState<Placed | null>(null);
  useEffect(() => {
    let timer = 0;
    let current: HTMLElement | null = null;
    let lastHidden = 0;
    const place = (el: HTMLElement) => {
      const text = el.dataset.tip?.trim();
      if (!text || !el.isConnected) return;
      // `data-tip-overflow`: the tip is the text itself, shown only when an ellipsis cut it short;
      // with a selector, only when that label inside the control is cut short or not shown at all.
      const overflow = el.dataset.tipOverflow;
      let start: number | null = null;
      if (overflow !== undefined) {
        const label = overflow ? el.querySelector<HTMLElement>(overflow) : el;
        const cut = !label || label.getClientRects().length === 0 || label.scrollWidth > label.clientWidth || label.scrollHeight > label.clientHeight;
        if (!cut) return;
        // Where the label's text begins: its box plus its own left padding (a hidden label: the control's).
        const host = label && label.getClientRects().length > 0 ? label : el;
        start = host.getBoundingClientRect().left + (parseFloat(getComputedStyle(host).paddingLeft) || 0) - INSET;
      }
      const r = el.getBoundingClientRect();
      let maxWidth: number | undefined;
      if (start !== null) {
        const area = el.closest<HTMLElement>("[data-tip-bounds]")?.getBoundingClientRect();
        const right = area && area.right - start >= MIN_BOUNDED ? area.right - EDGE : window.innerWidth - EDGE;
        start = Math.max(EDGE, start);
        maxWidth = Math.max(MIN_BOUNDED, right - start);
      }
      setPlaced(null);
      setTip({
        text,
        kbd: el.dataset.tipKbd,
        anchor: { left: r.left, right: r.right, top: r.top, bottom: r.bottom },
        start,
        maxWidth,
      });
    };
    const hide = () => {
      window.clearTimeout(timer);
      if (current) lastHidden = Date.now();
      current = null;
      setTip(null);
      setPlaced(null);
    };
    const show = (el: HTMLElement) => {
      if (el === current) return;
      // Its own menu is open: a tip would lie over it.
      if (el.matches('[aria-haspopup][aria-expanded="true"]')) return hide();
      window.clearTimeout(timer);
      current = el;
      const warm = Date.now() - lastHidden < WARM;
      if (warm) place(el);
      else {
        setTip(null);
        setPlaced(null);
        timer = window.setTimeout(() => current === el && place(el), DELAY);
      }
    };
    const setOutside = (outside: boolean) => {
      if (outside) document.documentElement.dataset.pointerOutside = "1";
      else delete document.documentElement.dataset.pointerOutside;
    };
    const over = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      setOutside(false);
      const el = tipOf(e.target);
      if (el) show(el);
      else if (current) hide();
    };
    const out = (e: PointerEvent) => {
      if (!e.relatedTarget) {
        setOutside(true);
        hide();
      } else if (current && e.target instanceof Element && current.contains(e.target) && !current.contains(e.relatedTarget as Node)) {
        const next = tipOf(e.relatedTarget);
        if (!next) hide();
      }
    };
    const leaveDoc = () => {
      setOutside(true);
      hide();
    };
    const focus = (e: FocusEvent) => {
      const el = tipOf(e.target);
      if (el && el === e.target && (e.target as HTMLElement).matches(":focus-visible")) show(el);
    };
    const blur = (e: FocusEvent) => {
      if (current && e.target === current) hide();
    };
    const winBlur = () => {
      setOutside(true);
      hide();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape" && current) hide();
    };
    const offDesktop = onDesktopEvent((ev) => {
      if (ev.type === "page-focus" || ev.type === "page-nav") {
        setOutside(true);
        hide();
      }
    });
    document.addEventListener("pointerover", over, true);
    document.addEventListener("pointerout", out, true);
    document.addEventListener("pointerdown", hide, true);
    document.documentElement.addEventListener("pointerleave", leaveDoc);
    document.documentElement.addEventListener("mouseleave", leaveDoc);
    document.addEventListener("focusin", focus, true);
    document.addEventListener("focusout", blur, true);
    document.addEventListener("keydown", key, true);
    window.addEventListener("scroll", hide, true);
    window.addEventListener("blur", winBlur);
    // A control that goes away (a menu closing) takes its tip with it.
    const gone = window.setInterval(() => current && !current.isConnected && hide(), 500);
    return () => {
      window.clearTimeout(timer);
      window.clearInterval(gone);
      offDesktop();
      delete document.documentElement.dataset.pointerOutside;
      document.removeEventListener("pointerover", over, true);
      document.removeEventListener("pointerout", out, true);
      document.removeEventListener("pointerdown", hide, true);
      document.documentElement.removeEventListener("pointerleave", leaveDoc);
      document.documentElement.removeEventListener("mouseleave", leaveDoc);
      document.removeEventListener("focusin", focus, true);
      document.removeEventListener("focusout", blur, true);
      document.removeEventListener("keydown", key, true);
      window.removeEventListener("scroll", hide, true);
      window.removeEventListener("blur", winBlur);
    };
  }, []);
  // Measure the rendered tooltip and place it inside the viewport without overlapping any native Canvas view.
  useLayoutEffect(() => {
    const el = box.current;
    if (!tip || !el) return;
    const r = el.getBoundingClientRect();
    setPlaced(positionTooltip(tip.anchor, r.width, r.height, { width: window.innerWidth, height: window.innerHeight }, viewRects(), tip.start));
  }, [tip]);
  if (!tip) return null;
  return (
    <div
      ref={box}
      className="tip"
      role="tooltip"
      style={{
        left: placed ? placed.left : EDGE,
        top: placed ? placed.top : EDGE,
        maxWidth: tip.maxWidth,
        visibility: placed ? "visible" : "hidden",
      }}
      data-tooltip=""
    >
      {tip.text}
      {tip.kbd && <kbd className="tip-kbd">{formatShortcut(tip.kbd)}</kbd>}
    </div>
  );
}
