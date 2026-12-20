/**
 * Tooltips, Claude's way: a small dark label (12px, radius 6) under an icon button after a short
 * wait (400ms), or at once when another was just showing. One listener for the whole app reads
 * `data-tip` from whatever the pointer rests on, or what keyboard focus lands on, so a control
 * only says `data-tip="Reload"` (and `data-tip-kbd="⌘R"` for its shortcut, shown muted), and a
 * truncated label adds `data-tip-overflow` to show its full text only when it is cut short (or
 * `data-tip-overflow=".part"`: only when that label inside the control is cut short or hidden). A tip
 * never takes the pointer, and goes on a click, a scroll, Escape or when the control leaves.
 */
import { viewRects } from "../desktop/browser";
import { useEffect, useRef, useState } from "react";

const DELAY = 400;
/** How long after one tip hides the next shows at once (moving along a toolbar). */
const WARM = 300;
const GAP = 6;

interface Tip {
  text: string;
  kbd?: string;
  x: number;
  y: number;
  above: boolean;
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
      if (overflow !== undefined) {
        const label = overflow ? el.querySelector<HTMLElement>(overflow) : el;
        const cut = !label || label.getClientRects().length === 0 || label.scrollWidth > label.clientWidth || label.scrollHeight > label.clientHeight;
        if (!cut) return;
      }
      const r = el.getBoundingClientRect();
      // Above when there is no room below, or when below is the Canvas's browser (nothing draws over it).
      const cx0 = r.left + r.width / 2;
      const under = { left: cx0 - 120, right: cx0 + 120, top: r.bottom + GAP, bottom: r.bottom + GAP + 30 };
      const overView = viewRects().some((v) => under.left < v.right && under.right > v.left && under.top < v.bottom && under.bottom > v.top);
      const above = r.bottom + 34 > window.innerHeight || overView;
      setShift(0);
      setTip({ text, kbd: el.dataset.tipKbd, x: r.left + r.width / 2, y: above ? r.top - GAP : r.bottom + GAP, above });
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
    const over = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      const el = tipOf(e.target);
      if (el) show(el);
      else if (current) hide();
    };
    const focus = (e: FocusEvent) => {
      const el = tipOf(e.target);
      if (el && el === e.target && (e.target as HTMLElement).matches(":focus-visible")) show(el);
    };
    const blur = (e: FocusEvent) => {
      if (current && e.target === current) hide();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape" && current) hide();
    };
    document.addEventListener("pointerover", over, true);
    document.addEventListener("pointerdown", hide, true);
    document.addEventListener("focusin", focus, true);
    document.addEventListener("focusout", blur, true);
    document.addEventListener("keydown", key, true);
    window.addEventListener("scroll", hide, true);
    window.addEventListener("blur", hide);
    // A control that goes away (a menu closing) takes its tip with it.
    const gone = window.setInterval(() => current && !current.isConnected && hide(), 500);
    return () => {
      window.clearTimeout(timer);
      window.clearInterval(gone);
      document.removeEventListener("pointerover", over, true);
      document.removeEventListener("pointerdown", hide, true);
      document.removeEventListener("focusin", focus, true);
      document.removeEventListener("focusout", blur, true);
      document.removeEventListener("keydown", key, true);
      window.removeEventListener("scroll", hide, true);
      window.removeEventListener("blur", hide);
    };
  }, []);
  // Kept inside the window: nudged in from either edge once its width is known.
  useEffect(() => {
    const el = box.current;
    if (!tip || !el) return;
    const r = el.getBoundingClientRect();
    const pad = 6;
    if (r.left < pad) setShift(pad - r.left);
    else if (r.right > window.innerWidth - pad) setShift(window.innerWidth - pad - r.right);
  }, [tip]);
  if (!tip) return null;
  return (
    <div ref={box} className="tip" role="tooltip" style={{ left: tip.x + shift, top: tip.y, transform: `translate(-50%, ${tip.above ? "-100%" : "0"})` }} data-tooltip="">
      {tip.text}
      {tip.kbd && <kbd className="tip-kbd">{tip.kbd}</kbd>}
    </div>
  );
}
