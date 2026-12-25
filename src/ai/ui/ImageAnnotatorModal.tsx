/**
 * Lightweight screenshot markup modal: draw freehand circles, arrows, and short text callouts
 * directly onto a Canvas screenshot or attached reference image, then attach the flattened image.
 */
import { useEffect, useRef, useState } from "react";
import { Button, Modal, cx } from "../../ui/controls";
import { Icon } from "../../ui/Icon";
import type { ToolImage } from "../types";

type DrawTool = "pen" | "arrow" | "text";

type Shape =
  | { kind: "pen"; color: string; points: Array<{ x: number; y: number }> }
  | { kind: "arrow"; color: string; x1: number; y1: number; x2: number; y2: number }
  | { kind: "text"; color: string; x: number; y: number; text: string };

const COLORS = [
  { id: "red", value: "#ef4444", label: "Red" },
  { id: "amber", value: "#f59e0b", label: "Amber" },
  { id: "blue", value: "#2563eb", label: "Blue" },
  { id: "white", value: "#ffffff", label: "White" },
];

function drawShapes(ctx: CanvasRenderingContext2D, img: HTMLImageElement, shapes: Shape[], scale: number) {
  ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  ctx.drawImage(img, 0, 0, ctx.canvas.width, ctx.canvas.height);
  const lineW = Math.max(3, Math.round(4 * scale));

  for (const s of shapes) {
    ctx.save();
    ctx.strokeStyle = s.color;
    ctx.fillStyle = s.color;
    ctx.lineWidth = lineW;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    if (s.kind === "pen" && s.points.length > 0) {
      ctx.beginPath();
      ctx.moveTo(s.points[0]!.x, s.points[0]!.y);
      for (let i = 1; i < s.points.length; i++) {
        ctx.lineTo(s.points[i]!.x, s.points[i]!.y);
      }
      ctx.stroke();
    } else if (s.kind === "arrow") {
      ctx.beginPath();
      ctx.moveTo(s.x1, s.y1);
      ctx.lineTo(s.x2, s.y2);
      ctx.stroke();
      const angle = Math.atan2(s.y2 - s.y1, s.x2 - s.x1);
      const head = lineW * 4.2;
      ctx.beginPath();
      ctx.moveTo(s.x2, s.y2);
      ctx.lineTo(s.x2 - head * Math.cos(angle - Math.PI / 6), s.y2 - head * Math.sin(angle - Math.PI / 6));
      ctx.lineTo(s.x2 - head * Math.cos(angle + Math.PI / 6), s.y2 - head * Math.sin(angle + Math.PI / 6));
      ctx.closePath();
      ctx.fill();
    } else if (s.kind === "text" && s.text.trim()) {
      const fontSize = Math.max(16, Math.round(20 * scale));
      ctx.font = `600 ${fontSize}px -apple-system, BlinkMacSystemFont, sans-serif`;
      const padX = Math.round(fontSize * 0.45);
      const padY = Math.round(fontSize * 0.28);
      const metrics = ctx.measureText(s.text);
      const boxW = metrics.width + padX * 2;
      const boxH = fontSize + padY * 2;
      ctx.fillStyle = "rgba(15, 15, 17, 0.86)";
      ctx.beginPath();
      ctx.roundRect(s.x - padX, s.y - fontSize, boxW, boxH, 6);
      ctx.fill();
      ctx.strokeStyle = s.color;
      ctx.lineWidth = Math.max(1.5, lineW * 0.5);
      ctx.stroke();
      ctx.fillStyle = "#ffffff";
      ctx.fillText(s.text, s.x, s.y);
    }
    ctx.restore();
  }
}

/** The shapes with the label being typed, when it says something. */
export function withLabel(shapes: Shape[], label: { x: number; y: number; value: string } | null, color: string): Shape[] {
  const text = label?.value.trim();
  return label && text ? [...shapes, { kind: "text", color, x: label.x, y: label.y, text }] : shapes;
}

export function ImageAnnotatorModal({
  src,
  filename,
  onSave,
  onClose,
}: {
  src: string;
  filename: string;
  onSave: (image: ToolImage, filename: string) => void;
  onClose: () => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const [tool, setTool] = useState<DrawTool>("pen");
  const [color, setColor] = useState(COLORS[0]!.value);
  const [shapes, setShapes] = useState<Shape[]>([]);
  const [draft, setDraft] = useState<Shape | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null);
  const [textInput, setTextInput] = useState<{ x: number; y: number; value: string } | null>(null);

  useEffect(() => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      imgRef.current = img;
      const canvas = canvasRef.current;
      if (canvas) {
        const maxW = 1440;
        const scale = img.naturalWidth > maxW ? maxW / img.naturalWidth : 1;
        canvas.width = Math.round(img.naturalWidth * scale);
        canvas.height = Math.round(img.naturalHeight * scale);
        setDims({ w: canvas.width, h: canvas.height });
      }
      setLoaded(true);
    };
    img.src = src;
  }, [src]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const img = imgRef.current;
    if (!loaded || !canvas || !img) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const scale = Math.max(1, canvas.width / 1000);
    drawShapes(ctx, img, draft ? [...shapes, draft] : shapes, scale);
  }, [loaded, shapes, draft]);

  const pointOf = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current!;
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / rect.width) * canvas.width,
      y: ((e.clientY - rect.top) / rect.height) * canvas.height,
    };
  };

  const onDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!loaded) return;
    const pt = pointOf(e);
    // A label still being typed stays where it was put.
    if (textInput) commitText();
    if (tool === "text") {
      setTextInput({ x: pt.x, y: pt.y, value: "" });
      return;
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    if (tool === "pen") {
      setDraft({ kind: "pen", color, points: [pt] });
    } else if (tool === "arrow") {
      setDraft({ kind: "arrow", color, x1: pt.x, y1: pt.y, x2: pt.x, y2: pt.y });
    }
  };

  const onMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!draft) return;
    const pt = pointOf(e);
    if (draft.kind === "pen") {
      setDraft({ ...draft, points: [...draft.points, pt] });
    } else if (draft.kind === "arrow") {
      setDraft({ ...draft, x2: pt.x, y2: pt.y });
    }
  };

  const onUp = () => {
    if (!draft) return;
    setShapes((prev) => [...prev, draft]);
    setDraft(null);
  };

  const commitText = () => {
    setShapes((prev) => withLabel(prev, textInput, color));
    setTextInput(null);
  };

  const save = () => {
    const canvas = canvasRef.current;
    const img = imgRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !img || !ctx) return;
    drawShapes(ctx, img, withLabel(shapes, textInput, color), Math.max(1, canvas.width / 1000));
    const dataUrl = canvas.toDataURL("image/jpeg", 0.86);
    const data = dataUrl.split(",")[1] ?? "";
    if (!data) return;
    const base = filename.replace(/\.[^.]+$/, "");
    onSave({ mediaType: "image/jpeg", data }, `${base}-annotated.jpg`);
  };

  return (
    <Modal title="Annotate screenshot" onClose={onClose} width={860}>
      <div className="annotator" data-annotator="">
        <div className="annotator-bar">
          <div className="annotator-tools" role="group" aria-label="Annotation tools">
            <Button size="sm" kind={tool === "pen" ? "primary" : "ghost"} onClick={() => setTool("pen")}>
              <Icon name="pen" size={13} />
              <span>Draw</span>
            </Button>
            <Button size="sm" kind={tool === "arrow" ? "primary" : "ghost"} onClick={() => setTool("arrow")}>
              <Icon name="arrow-right" size={13} />
              <span>Arrow</span>
            </Button>
            <Button size="sm" kind={tool === "text" ? "primary" : "ghost"} onClick={() => setTool("text")}>
              <Icon name="type" size={13} />
              <span>Label</span>
            </Button>
          </div>
          <div className="annotator-colors" role="group" aria-label="Color">
            {COLORS.map((c) => (
              <button
                key={c.id}
                type="button"
                className={cx("annotator-swatch", color === c.value && "on")}
                style={{ background: c.value }}
                aria-label={c.label}
                aria-pressed={color === c.value}
                onClick={() => setColor(c.value)}
              />
            ))}
          </div>
          <div className="annotator-history">
            <Button size="sm" kind="ghost" disabled={!shapes.length} onClick={() => setShapes((s) => s.slice(0, -1))}>
              <Icon name="undo" size={13} />
              <span>Undo</span>
            </Button>
            <Button size="sm" kind="ghost" disabled={!shapes.length} onClick={() => setShapes([])}>
              Clear
            </Button>
          </div>
        </div>

        <div className="annotator-stage">
          <canvas
            ref={canvasRef}
            className="annotator-canvas"
            style={dims ? { aspectRatio: `${dims.w} / ${dims.h}` } : undefined}
            onPointerDown={onDown}
            onPointerMove={onMove}
            onPointerUp={onUp}
          />
        </div>

        {textInput && (
          <form
            className="annotator-text-form"
            onSubmit={(e) => {
              e.preventDefault();
              commitText();
            }}
          >
            <input
              type="text"
              className="input"
              placeholder="Type callout label and press Enter…"
              value={textInput.value}
              autoFocus
              onChange={(e) => setTextInput({ ...textInput, value: e.target.value })}
            />
            <Button type="submit" size="sm" kind="primary">
              Place label
            </Button>
            <Button type="button" size="sm" kind="ghost" onClick={() => setTextInput(null)}>
              Cancel
            </Button>
          </form>
        )}

        <div className="annotator-foot">
          <Button kind="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button kind="primary" disabled={!loaded} onClick={save} data-annotator-save="">
            Attach annotated image
          </Button>
        </div>
      </div>
    </Modal>
  );
}
