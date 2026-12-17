/**
 * A QR code (src/lib/qr.ts) as an SVG: black modules on a white tile with its quiet zone, in both
 * themes, because phone cameras read dark on light.
 */
import { useMemo } from "react";
import { qrPath } from "../lib/qr";

export function QrCode({ text, size = 152, label }: { text: string; size?: number; label: string }) {
  const q = useMemo(() => {
    try {
      return qrPath(text);
    } catch {
      return null;
    }
  }, [text]);
  if (!q) return null;
  return (
    <svg className="qr" width={size} height={size} viewBox={`0 0 ${q.side} ${q.side}`} role="img" aria-label={label} shapeRendering="crispEdges" data-qr="">
      <rect width={q.side} height={q.side} fill="#ffffff" />
      <path d={q.d} fill="#000000" />
    </svg>
  );
}
