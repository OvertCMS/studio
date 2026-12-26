/**
 * Full-screen zoomable image lightbox for inspecting attached reference images and screenshots
 * inside a chat, with keyboard navigation, pinch/click zoom, re-attach, and annotation handoff.
 */
import { createPortal } from "react-dom";
import { useEffect, useRef, useState } from "react";
import { useFocusTrap } from "../../ui/controls";
import { Icon } from "../../ui/Icon";
import type { UserMediaAttachment } from "../types";

export function ImageLightbox({
  images,
  index,
  onClose,
  onNavigate,
  onAddToChat,
  onAnnotate,
}: {
  images: UserMediaAttachment[];
  index: number;
  onClose: () => void;
  onNavigate: (next: number) => void;
  onAddToChat?: (img: UserMediaAttachment) => void;
  onAnnotate?: (img: UserMediaAttachment) => void;
}) {
  const [zoom, setZoom] = useState(1);
  const box = useRef<HTMLDivElement>(null);
  useFocusTrap(box);
  const current = images[index];

  useEffect(() => {
    setZoom(1);
  }, [index]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === "ArrowLeft" && images.length > 1) {
        e.preventDefault();
        onNavigate((index - 1 + images.length) % images.length);
      } else if (e.key === "ArrowRight" && images.length > 1) {
        e.preventDefault();
        onNavigate((index + 1) % images.length);
      } else if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        setZoom((z) => Math.min(4, Math.round((z + 0.5) * 10) / 10));
      } else if (e.key === "-") {
        e.preventDefault();
        setZoom((z) => Math.max(0.5, Math.round((z - 0.5) * 10) / 10));
      } else if (e.key === "0") {
        e.preventDefault();
        setZoom(1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [images.length, index, onClose, onNavigate]);

  if (!current) return null;

  // On the page itself: fixed inside the chat pane it would fill only the pane (a size container).
  return createPortal(
    <div
      ref={box}
      className="lightbox-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={current.label}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      data-image-lightbox=""
    >
      <div className="lightbox-bar">
        <span className="lightbox-name">
          {current.label}
          {images.length > 1 ? ` (${index + 1} of ${images.length})` : ""}
        </span>
        <div className="lightbox-actions">
          <button
            type="button"
            className="lightbox-btn"
            onClick={() => setZoom((z) => (z === 1 ? 2 : 1))}
            aria-label={zoom > 1 ? "Reset zoom" : "Zoom in"}
          >
            <Icon name="zoom" size={14} />
            <span>{Math.round(zoom * 100)}%</span>
          </button>
          {onAddToChat && (
            <button type="button" className="lightbox-btn" onClick={() => onAddToChat(current)}>
              <Icon name="plus" size={14} />
              <span>Add to chat</span>
            </button>
          )}
          {onAnnotate && (
            <button type="button" className="lightbox-btn" onClick={() => onAnnotate(current)}>
              <Icon name="pen" size={14} />
              <span>Annotate</span>
            </button>
          )}
          <button type="button" className="lightbox-btn" onClick={onClose} aria-label="Close">
            <Icon name="x" size={15} />
          </button>
        </div>
      </div>
      <div
        className="lightbox-stage"
        onWheel={(e) => {
          if (e.ctrlKey || e.metaKey) {
            e.preventDefault();
            setZoom((z) => Math.max(0.5, Math.min(4, Math.round((z - e.deltaY * 0.005) * 20) / 20)));
          }
        }}
      >
        {images.length > 1 && (
          <button
            type="button"
            className="lightbox-nav prev"
            aria-label="Previous image"
            onClick={() => onNavigate((index - 1 + images.length) % images.length)}
          >
            <Icon name="chevron-left" size={18} />
          </button>
        )}
        <img
          src={current.url}
          alt={current.label}
          className="lightbox-img"
          style={{ transform: `scale(${zoom})`, cursor: zoom > 1 ? "zoom-out" : "zoom-in" }}
          onClick={() => setZoom((z) => (z > 1 ? 1 : 2))}
        />
        {images.length > 1 && (
          <button
            type="button"
            className="lightbox-nav next"
            aria-label="Next image"
            onClick={() => onNavigate((index + 1) % images.length)}
          >
            <Icon name="chevron-right" size={18} />
          </button>
        )}
      </div>
    </div>,
    document.body,
  );
}
