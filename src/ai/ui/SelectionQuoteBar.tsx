/**
 * Floating "Quote" and "Comment" action bar when the user highlights text inside an assistant
 * reply, letting them quote into the composer or attach an inline comment and send immediately.
 */
import { createPortal } from "react-dom";
import { useEffect, useRef, useState, type RefObject } from "react";
import { isCommandMod } from "../../lib/shortcuts";
import { Icon } from "../../ui/Icon";

export function SelectionQuoteBar({
  containerRef,
  onQuote,
  onSendComment,
}: {
  containerRef: RefObject<HTMLElement | null>;
  onQuote: (snippet: string) => void;
  onSendComment?: (snippet: string) => void;
}) {
  const [pos, setPos] = useState<{ x: number; y: number; text: string } | null>(null);
  const [commenting, setCommenting] = useState(false);
  const [comment, setComment] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const update = () => {
      if (commenting) return;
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
        x: Math.max(84, Math.min(window.innerWidth - 110, rect.left + rect.width / 2)),
        y: Math.max(48, rect.top - 40),
        text,
      });
    };

    const clear = () => {
      if (!commenting) setPos(null);
    };
    document.addEventListener("selectionchange", update);
    window.addEventListener("scroll", clear, true);
    return () => {
      document.removeEventListener("selectionchange", update);
      window.removeEventListener("scroll", clear, true);
    };
  }, [containerRef, commenting]);

  useEffect(() => {
    if (commenting) inputRef.current?.focus();
  }, [commenting]);

  if (!pos) return null;

  const formatQuote = (raw: string, note?: string) => {
    const quoted = raw
      .split("\n")
      .map((l) => `> ${l}`)
      .join("\n");
    return note?.trim() ? `${quoted}\n\n${note.trim()}` : `${quoted}\n\n`;
  };

  /** A press on a button would end the selection it acts on. */
  const keepSelection = (e: React.MouseEvent) => e.preventDefault();

  const closeAll = () => {
    window.getSelection()?.removeAllRanges();
    setCommenting(false);
    setComment("");
    setPos(null);
  };

  if (commenting) {
    return createPortal(
      <form
        className="quote-comment-pop"
        style={{ left: `${Math.max(150, Math.min(window.innerWidth - 160, pos.x))}px`, top: `${pos.y}px` }}
        onSubmit={(e) => {
          e.preventDefault();
          const out = formatQuote(pos.text, comment);
          closeAll();
          onQuote(out);
        }}
        data-quote-comment=""
      >
        <input
          ref={inputRef}
          type="text"
          className="quote-comment-input"
          placeholder="Comment… (↵ insert · ⌘↵ send)"
          value={comment}
          onChange={(e) => setComment(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              closeAll();
            } else if (isCommandMod(e) && e.key === "Enter" && onSendComment) {
              e.preventDefault();
              const out = formatQuote(pos.text, comment);
              closeAll();
              onSendComment(out);
            }
          }}
        />
        <button type="submit" className="quote-comment-btn" data-tip="Insert into composer" aria-label="Insert into composer">
          <Icon name="check" size={12} />
        </button>
        <button type="button" className="quote-comment-btn" onClick={closeAll} aria-label="Cancel">
          <Icon name="x" size={12} />
        </button>
      </form>,
      document.body,
    );
  }

  return createPortal(
    <div className="quote-popover" style={{ left: `${pos.x}px`, top: `${pos.y}px` }} role="toolbar" aria-label="Selection actions">
      <button
        type="button"
        className="quote-pop-btn"
        onMouseDown={keepSelection}
        onClick={() => {
          const out = formatQuote(pos.text);
          closeAll();
          onQuote(out);
        }}
        data-quote-selection=""
      >
        <Icon name="quote" size={12} />
        <span>Quote</span>
      </button>
      <button
        type="button"
        className="quote-pop-btn"
        onMouseDown={keepSelection}
        onClick={() => setCommenting(true)}
        data-comment-selection=""
      >
        <Icon name="pen" size={11} />
        <span>Comment</span>
      </button>
    </div>,
    document.body,
  );
}
