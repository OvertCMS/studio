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

interface Tip {
  text: string;
  kbd?: string;
  x: number;
  y: number;
  above: boolean;
  /** "start": the tip's left edge sits at `x` (a truncated label); otherwise it is centred on `x`. */
  align: "center" | "start";
  maxWidth?: number;
}

const tipOf = (el: EventTarget | null): HTMLElement | null => (el instanceof Element ? (el.closest("[data-tip]") as HTMLElement | null) : null);

export function Tooltips() {
  const [tip, setTip] = useState<Tip | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const [shift, setShift] = useState(0);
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
      // Above when there is no room below, or when below is the Canvas's browser (nothing draws over it).
      const cx0 = r.left + r.width / 2;
      const under = { left: cx0 - 120, right: cx0 + 120, top: r.bottom + GAP, bottom: r.bottom + GAP + 30 };
      const overView = viewRects().some((v) => under.left < v.right && under.right > v.left && under.top < v.bottom && under.bottom > v.top);
      const above = r.bottom + 34 > window.innerHeight || overView;
      let maxWidth: number | undefined;
      if (start !== null) {
        const area = el.closest<HTMLElement>("[data-tip-bounds]")?.getBoundingClientRect();
        const right = area && area.right - start >= MIN_BOUNDED ? area.right - EDGE : window.innerWidth - EDGE;
        start = Math.max(EDGE, start);
        maxWidth = Math.max(MIN_BOUNDED, right - start);
      }
      setShift(0);
      setTip({
        text,
        kbd: el.dataset.tipKbd,
        x: start ?? r.left + r.width / 2,
        y: above ? r.top - GAP : r.bottom + GAP,
        above,
        align: start === null ? "center" : "start",
        maxWidth,
      });
    };
    const hide = () => {
      window.clearTimeout(timer);
      if (current) lastHidden = Date.now();
      current = null;
      setTip(null);
    };
    const show = (el: HTMLElement) => {
      if (el === current) return;
      window.clearTimeout(timer);
      current = el;
      const warm = Date.now() - lastHidden < WARM;
      if (warm) place(el);
      else {
        setTip(null);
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
  // Kept inside the window: nudged in from either edge once its width is known, before it is drawn.
  useLayoutEffect(() => {
    const el = box.current;
    if (!tip || !el) return;
    const r = el.getBoundingClientRect();
    if (r.left < EDGE) setShift(EDGE - r.left);
    else if (r.right > window.innerWidth - EDGE) setShift(Math.max(EDGE - r.left, window.innerWidth - EDGE - r.right));
  }, [tip]);
  if (!tip) return null;
  return (
    <div
      ref={box}
      className="tip"
      role="tooltip"
      style={{ left: tip.x + shift, top: tip.y, maxWidth: tip.maxWidth, transform: `translate(${tip.align === "start" ? "0" : "-50%"}, ${tip.above ? "-100%" : "0"})` }}
      data-tooltip=""
    >
      {tip.text}
      {tip.kbd && <kbd className="tip-kbd">{tip.kbd}</kbd>}
    </div>
  );
}
