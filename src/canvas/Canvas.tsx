/**
 * The live preview: the site's own canvas page (its render code, CSS and fonts) in a cross-origin
 * iframe, like a normal browser: on desktop the page is as wide as the pane at 100%, and zoom works
 * as a browser's does (the page is laid out at pane width ÷ zoom, then scaled by the zoom, so it
 * reflows); on mobile it is a 390 × 844 device, scaled down only when the pane is smaller. Drafts reach it as they change (a snapshot,
 * then patches, then a render); its links move between the site's pages here. See CANVAS.md: the
 * protocol is unchanged, Studio only uses less of it.
 *
 * "Point to ask": while it is on, the page renders in edit mode only so that it reports what is
 * under the pointer. Studio outlines it, and a click hands the block (or the navigation item, or
 * the entry) to the chat. Nothing is edited on the page: a drag the page starts is stopped at once,
 * and text is never opened for editing.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CanvasMessage, Hit, Layout, Rect, Target } from "../../canvas/bridge";
import { blockName, variantsOf } from "../lib/blocks";
import { renderRequest, viewForPath, viewKey } from "../lib/routes";
import { store, useStore, type View } from "../lib/store";
import type { Data } from "../lib/types";
import { CanvasLink, canvasUrlOf, rememberCanvas } from "./link";

/** A right-click on a link of the page: a page of the site, or an address elsewhere. */
export type LinkMenu = { x: number; y: number; href: string } & ({ external: false; view: View } | { external: true });

/** Room around a phone on the stage; a desktop page fills the pane edge to edge. */
const PAD = 24;
/** The phone the Mobile view is: its width and height in CSS pixels. */
export const PHONE = { w: 390, h: 844 };

/** The keys that zoom the browser with ⌘ or Ctrl, as `KeyboardEvent.key` gives them. */
const ZOOM_KEYS = ["-", "_", "=", "+", "0"];

/** Browser zoom steps, as Chrome's. */
export const ZOOMS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2] as const;
export const zoomStep = (zoom: number, dir: -1 | 1): number => {
  const i = ZOOMS.findIndex((z) => Math.abs(z - zoom) < 0.001);
  const at = i < 0 ? ZOOMS.findIndex((z) => z > zoom) - (dir < 0 ? 1 : 0) : i + dir;
  return ZOOMS[Math.min(ZOOMS.length - 1, Math.max(0, at))]!;
};

/**
 * The page's box and how it is scaled, for a pane of w × h. Desktop: laid out at w ÷ zoom by
 * h ÷ zoom and scaled by the zoom, so it fills the pane and reflows as a browser zooms. Mobile: the
 * phone at the same zoom, scaled down to fit only when the pane is smaller than the phone.
 */
export function frameOf(pane: { w: number; h: number }, device: "fill" | number, zoom: number): { width: number; height: number; scale: number; stageW: number; stageH: number; pad: number } {
  if (device === "fill") {
    const w = Math.max(1, pane.w);
    const h = Math.max(1, pane.h);
    return { width: w / zoom, height: h / zoom, scale: zoom, stageW: w, stageH: h, pad: 0 };
  }
  const phone = { w: device, h: device === PHONE.w ? PHONE.h : Math.round(device * 1.6) };
  const fit = Math.min(1, Math.max(0.2, (pane.w - PAD * 2) / phone.w), Math.max(0.2, (pane.h - PAD * 2) / phone.h));
  return { width: phone.w / zoom, height: phone.h / zoom, scale: zoom * fit, stageW: phone.w * fit, stageH: phone.h * fit, pad: PAD };
}

/** A value that follows another once it has stopped changing for a moment. */
function useSettled<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return settled;
}

/** What a click in "Point to ask" picked. */
export interface Pointed {
  kind: Exclude<Hit["kind"], "field">;
  target: Target;
  /** "Hero", "Footer link", "Post" */
  label: string;
  /** The address of the page it is on ("/", "/about"). */
  where: string;
}

/** Bumps whenever any entry, asset or setting the canvas depends on changed. */
function useContentVersion(): number {
  const s = useStore();
  const last = useRef<{ entries: unknown[]; assets: unknown; visibility: unknown; site: unknown; v: number }>({ entries: [], assets: null, visibility: null, site: null, v: 0 });
  const entries = [...s.entries.values()];
  const prev = last.current;
  if (entries.length !== prev.entries.length || entries.some((e, i) => e !== prev.entries[i]) || s.assets !== prev.assets || s.visibility !== prev.visibility || s.site !== prev.site) {
    last.current = { entries, assets: s.assets, visibility: s.visibility, site: s.site, v: prev.v + 1 };
  }
  return last.current.v;
}

const key = (t: Target) => `${t.postType}:${t.id}:${t.path}`;

/** Where a target is drawn in the last layout. */
function rectOf(layout: Layout | null, t: Target, kind: Hit["kind"]): Rect | null {
  if (!layout) return null;
  const k = key(t);
  for (const b of layout.blocks) {
    if (kind === "block" && key(b.target) === k) return b.rect;
    for (const n of b.entries) if (n.kind === kind && key(n.target) === k) return n.rect;
  }
  for (const n of layout.others) if (n.kind === kind && key(n.target) === k) return n.rect;
  return null;
}

/** The innermost thing a pointer is on that the chat can name: an item, else a block, else an entry. */
function pick(hits: Hit[]): Hit | null {
  return hits.find((h) => h.kind === "item") ?? hits.find((h) => h.kind === "block") ?? hits.find((h) => h.kind === "entry") ?? null;
}

/** A short name for what was picked. */
function labelOf(hit: Hit, blocks: Data[], pageId: string | undefined): string {
  const s = store;
  if (hit.kind === "block") {
    const pages = s.model.pages;
    const index = Number(hit.target.path.split(".")[1]);
    const block = hit.target.id === pageId ? blocks[index] : undefined;
    if (!pages || !block) return "Block";
    return blockName(s.model, variantsOf(s.schema, pages.postType, pages.blocksField), block).type;
  }
  if (hit.kind === "item") {
    const nav = s.model.navigation;
    return nav?.itemLabel ? `${nav.label} ${nav.itemLabel.toLowerCase()}` : "Item";
  }
  const e = s.get(hit.target.id);
  return e ? `${s.postType(e.postType)?.singularName ?? "Item"} “${s.label(e)}”` : "Item";
}

export function Canvas({
  view,
  device = "fill",
  zoom = 1,
  main = false,
  point = false,
  onPoint,
  onNavigate,
  onLinkMenu,
}: {
  view: View;
  /** "fill": as wide as the pane (desktop); a number: a phone that wide (mobile). */
  device?: "fill" | number;
  /** Browser zoom: 0.5 to 2. */
  zoom?: number;
  /** The site's preview: it reports whether the site has a canvas, its manifest and its builds. */
  main?: boolean;
  /** "Point to ask" is on. */
  point?: boolean;
  onPoint?: (p: Pointed) => void;
  /** A link on the page was followed to another page of the site; `newTab` for ⌘-, Shift- or middle-click. */
  onNavigate?: (view: View, opts?: { newTab?: boolean }) => void;
  /** A right-click on a link: where it goes, and where on screen (window pixels) to open a menu. */
  onLinkMenu?: (link: LinkMenu) => void;
}) {
  const s = useStore();
  const version = useContentVersion();
  const url = canvasUrlOf(s);
  const areaRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const linkRef = useRef<CanvasLink | null>(null);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const [size, setSize] = useState({ w: 800, h: 600 });
  const [layout, setLayout] = useState<Layout | null>(null);
  const [hover, setHover] = useState<Hit | null>(null);
  const revRef = useRef(0);
  /** The revision of the last render the page reported; clicks on an older one are ignored. */
  const renderedRev = useRef(0);
  const frame = frameOf(size, device, zoom);
  const scale = frame.scale;
  // The width the page is laid out at, told to the canvas once a resize settles.
  const width = useSettled(Math.round(frame.width), 200);
  const pages = s.model.pages;
  const pageId = view.kind === "page" ? view.id : undefined;
  const pageEntry = s.get(pageId);
  const blocks = useMemo(() => (pageEntry && pages && Array.isArray(pageEntry.data[pages.blocksField]) ? pageEntry.data[pages.blocksField] : []) as Data[], [pageEntry, pages]);
  const viewEntry = view.kind === "route" ? undefined : s.get(view.id);
  const where = view.kind === "route" ? view.path : viewEntry ? (s.pathOf(viewEntry) ?? "") : "";

  useLayoutEffect(() => {
    const el = areaRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    setSize({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, []);

  // The link to the canvas page ---------------------------------------------------------------

  const handlers = useRef<(m: CanvasMessage) => void>(() => undefined);
  useEffect(() => {
    const frame = frameRef.current;
    if (!frame || !url) return;
    setReady(false);
    setFailed(false);
    const link = new CanvasLink(frame, url, {
      onReady: (manifest, capabilities) => {
        setReady(true);
        if (main) {
          rememberCanvas(url, false);
          store.setManifest(manifest);
          store.canvas = { url, state: "ready", capabilities: capabilities as Record<string, boolean> };
          store.emit();
        }
      },
      onMessage: (m) => handlers.current(m),
      onFail: (_reason, kind) => {
        setFailed(true);
        if (main) {
          // Only remember a canvas as missing when the site actually loaded and did not speak the
          // protocol (e.g. 404); transient load timeouts should retry cleanly on next visit.
          if (kind === "hello") rememberCanvas(url, true);
          store.canvas = { url, state: "failed", capabilities: {} };
          store.emit();
        }
      },
    });
    linkRef.current = link;
    if (main && store.canvas.state !== "ready") {
      store.canvas = { url, state: "connecting", capabilities: {} };
      store.emit();
    }
    // Start handshaking immediately in case the iframe resolved from cache before `load` bound;
    // `load` restarts with the shorter hello window once the document finishes loading.
    link.start(false);
    const onLoad = () => link.start(true);
    frame.addEventListener("load", onLoad);
    return () => {
      frame.removeEventListener("load", onLoad);
      link.dispose();
      linkRef.current = null;
    };
  }, [url, main]);

  // Retry a canvas that did not answer when the window comes back into focus.
  useEffect(() => {
    if (!failed || !url) return;
    const retry = () => {
      const frame = frameRef.current;
      if (frame) frame.src = url;
    };
    window.addEventListener("focus", retry);
    return () => window.removeEventListener("focus", retry);
  }, [failed, url]);

  // Rendering ----------------------------------------------------------------------------------

  const vkey = viewKey(view);
  const lastView = useRef<string>("");
  const render = useCallback(() => {
    const link = linkRef.current;
    if (!link?.ready || !store.ready) return;
    link.sync(store);
    const rev = ++revRef.current;
    const newView = lastView.current !== vkey;
    lastView.current = vkey;
    link.post({ type: "render", rev, request: renderRequest(store, view), device: width, theme: store.ui.canvasTheme, mode: point ? "edit" : "preview", scroll: newView ? "top" : "keep" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vkey, width, point]);

  useEffect(() => {
    if (ready && s.ready) render();
  }, [ready, s.ready, version, vkey, s.ui.canvasTheme, point, width, render]);

  useEffect(() => {
    if (!point) setHover(null);
  }, [point]);

  // Messages from the canvas -------------------------------------------------------------------

  handlers.current = (m) => {
    switch (m.type) {
      case "rendered":
        renderedRev.current = m.rev;
        setLayout(m);
        break;
      case "layout":
        setLayout(m);
        break;
      case "hover": {
        if (!point) return;
        const hit = m.hits ? pick(m.hits) : null;
        setHover((cur) => (cur && hit && key(cur.target) === key(hit.target) && cur.kind === hit.kind ? cur : hit));
        break;
      }
      case "select": {
        if (!point || m.rev !== renderedRev.current) return;
        const hit = pick(m.hits);
        if (hit && hit.kind !== "field") onPoint?.({ kind: hit.kind, target: hit.target, label: labelOf(hit, blocks, pageId), where: where || "/" });
        break;
      }
      case "dragStart":
        // Nothing moves on the page here: the drag stops before it starts.
        linkRef.current?.post({ type: "dragStop" });
        break;
      case "navigate":
        if (m.external) window.open(m.href, "_blank", "noopener");
        else onNavigate?.(viewForPath(store, m.href), m.newTab ? { newTab: true } : undefined);
        break;
      case "linkMenu": {
        // Canvas viewport pixels to window pixels: where the frame is, and how it is scaled.
        const box = frameRef.current?.getBoundingClientRect();
        if (!box || typeof m.href !== "string") break;
        const x = box.left + Number(m.x) * scale;
        const y = box.top + Number(m.y) * scale;
        onLinkMenu?.(m.external ? { external: true, href: m.href, x, y } : { external: false, href: m.href, view: viewForPath(store, m.href), x, y });
        break;
      }
      case "key": {
        // Studio's shortcuts work with the focus in the page too. The zoom keys (⌘− ⌘= ⌘0) belong
        // to the browser around this canvas: they start at the canvas and bubble up to it, as they
        // would from any control of that browser.
        const keys = { key: m.key, code: m.code, metaKey: m.meta, ctrlKey: m.ctrl, shiftKey: m.shift, altKey: m.alt };
        if ((m.meta || m.ctrl) && ZOOM_KEYS.includes(m.key) && areaRef.current) areaRef.current.dispatchEvent(new KeyboardEvent("keydown", { ...keys, bubbles: true, cancelable: true }));
        else window.dispatchEvent(new KeyboardEvent("keydown", keys));
        break;
      }
      case "build":
        if (main && m.builtAt && store.build.waitingSince && Date.parse(m.builtAt) >= store.build.waitingSince - 2000) {
          store.build = { waitingSince: null, builtAt: m.builtAt };
          store.toast("Your site is live with the changes.", "success", store.site?.baseUrl ? { href: { label: "View site", url: store.site.baseUrl } } : {});
          store.emit();
        }
        break;
      case "error":
        console.warn("The canvas could not draw this view:", m.message.slice(0, 200));
        break;
    }
  };

  // After a publish, ask the canvas when the live site was rebuilt.
  const waiting = s.build.waitingSince;
  useEffect(() => {
    if (!main || !ready || !waiting || !s.canvas.capabilities.buildInfo) return;
    const ask = () => linkRef.current?.post({ type: "buildInfo" });
    ask();
    const t = setInterval(ask, 5000);
    const stop = setTimeout(() => clearInterval(t), 30 * 60 * 1000);
    return () => {
      clearInterval(t);
      clearTimeout(stop);
    };
  }, [main, ready, waiting, s.canvas.capabilities.buildInfo]);

  if (!url) return null;

  const hoverRect = point && hover ? rectOf(layout, hover.target, hover.kind) : null;

  return (
    <div className={`canvas${point ? " pointing" : ""}`} ref={areaRef} data-canvas-state={ready ? "ready" : failed ? "failed" : "connecting"} data-zoom={Math.round(zoom * 100)}>
      <div className="stage" style={{ width: frame.stageW, height: frame.stageH }}>
        <iframe
          ref={frameRef}
          title="Live preview of the site"
          className="canvas-frame"
          src={url}
          sandbox="allow-scripts allow-same-origin"
          referrerPolicy="strict-origin-when-cross-origin"
          style={{ width: frame.width, height: frame.height, transform: scale === 1 ? undefined : `scale(${scale})` }}
        />
        {!ready && (
          <div className="canvas-wait" aria-live="polite">
            {failed ? <span>The preview is not answering.</span> : <span className="spinner" />}
          </div>
        )}
        <div className="overlay" aria-hidden="true">
          {hoverRect && hover && (
            <div className="ov-box ov-hover" style={{ left: hoverRect.x * scale, top: hoverRect.y * scale, width: hoverRect.w * scale, height: hoverRect.h * scale }}>
              <span className="ov-tag">{labelOf(hover, blocks, pageId)}</span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
