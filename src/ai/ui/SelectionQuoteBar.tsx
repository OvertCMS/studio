/**
 * Floating "Quote" action when the user highlights text inside an assistant reply, inserting the
 * selected excerpt cleanly into the composer.
 */
import { useEffect, useState, type RefObject } from "react";
import { Icon } from "../../ui/Icon";

export function SelectionQuoteBar({
  containerRef,
  onQuote,
}: {
  containerRef: RefObject<HTMLElement | null>;
  onQuote: (snippet: string) => void;
}) {
  const [pos, setPos] = useState<{ x: number; y: number; text: string } | null>(null);

  useEffect(() => {
    const update = () => {
      const container = containerRef.current;
      const sel = window.getSelection();
      if (!container || !sel || sel.isCollapsed || sel.rangeCount === 0) {
        setPos(null);
        return;
      }
      const text = sel.toString().trim();
      if (text.length < 3 || text.length > 2000) {
        setPos(null);
        return;
      }
      const range = sel.getRangeAt(0);
      const anchor = range.commonAncestorContainer;
      const el = anchor.nodeType === Node.ELEMENT_NODE ? (anchor as Element) : anchor.parentElement;
      if (!el || !container.contains(el) || !el.closest(".msg-assistant")) {
        setPos(null);
        return;
      }
      const rect = range.getBoundingClientRect();
      if (!rect.width && !rect.height) {
        setPos(null);
        return;
      }
      setPos({
        x: Math.max(48, Math.min(window.innerWidth - 64, rect.left + rect.width / 2)),
        y: Math.max(48, rect.top - 36),
        text,
      });
    };

    const clear = () => setPos(null);
    document.addEventListener("selectionchange", update);
    window.addEventListener("scroll", clear, true);
    return () => {
      document.removeEventListener("selectionchange", update);
      window.removeEventListener("scroll", clear, true);
    };
  }, [containerRef]);

  if (!pos) return null;

  return (
    <button
      type="button"
      className="quote-popover"
      style={{ left: `${pos.x}px`, top: `${pos.y}px` }}
      onMouseDown={(e) => {
        e.preventDefault();
        const quoted = pos.text
          .split("\n")
          .map((l) => `> ${l}`)
          .join("\n");
        window.getSelection()?.removeAllRanges();
        setPos(null);
        onQuote(`${quoted}\n\n`);
      }}
      data-quote-selection=""
    >
      <Icon name="quote" size={12} />
      <span>Quote</span>
    </button>
  );
}
