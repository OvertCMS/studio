/**
 * One canvas as a real browser view (the desktop app: src/desktop/browser.ts). This component is
 * the view's place in the page: an empty stage the app lays the native view over, kept on it every
 * frame (resizing the split, the window, Desktop or Mobile), hidden whenever the stage is not on
 * screen (another tab, Changes, a narrow window showing the chat).
 *
 * Nothing of Studio's can draw over a native view, so when a menu, dialog or toast of Studio's
 * opens over it, the stage shows a picture of the page (taken a moment before) and the view steps
 * aside until it closes. Tooltips keep out of its way, and toasts move beside it when there is room.
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { frameOf } from "../../canvas/Canvas";
import { canvasApi, freshStart, onDesktopEvent, setViewOpen, setViewRect, type Bounds } from "../../desktop/browser";

/** Studio's layers that sit over the page: menus, dialogs, the slide-over sidebar's scrim, help tips. */
const OVER = ".popover, .modal-backdrop, .auth-overlay, .scrim, .helptip-text:not([hidden]), .plang-missing";
/** Room beside the view for toasts (else they cover it like a menu). */
const TOAST_ROOM = 380;

const meets = (a: DOMRect, b: DOMRect) => a.width > 0 && a.height > 0 && a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

/** The same page: the same origin and path (a query, a hash, a trailing slash aside). */
export function samePage(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  try {
    const x = new URL(a);
    const y = new URL(b);
    const p = (u: URL) => u.pathname.replace(/\/+$/, "") || "/";
    const host = (u: URL) => u.host.replace(/^127\.0\.0\.1(?=:|$)/, "localhost");
    return x.protocol === y.protocol && host(x) === host(y) && p(x) === p(y);
  } catch {
    return a === b;
  }
}

let toastOwner: string | null = null;

export function NativeCanvas({ id, url, front, device, zoom, mobile, theme, reloadKey }: { id: string; url: string | null; front: boolean; device: number | "fill"; zoom: number; mobile: boolean; theme: "dark" | "light" | null; reloadKey: number }) {
  const area = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const [pane, setPane] = useState({ w: 800, h: 600 });
  const [cover, setCover] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const live = useRef({ front, url, cover: false, opened: false, opening: false, last: "", sending: false, pending: null as null | { b: Bounds; v: boolean }, cache: null as string | null, cacheAt: 0, shown: null as string | null });
  live.current.front = front;
  live.current.url = url;

  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    const measure = () => {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) setPane((p) => (Math.abs(p.w - r.width) < 0.5 && Math.abs(p.h - r.height) < 0.5 ? p : { w: r.width, h: r.height }));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Pictures of the page (blob URLs): the latest is kept, the one on screen until it goes.
  const keep = (u: string) => {
    const L = live.current;
    const old = L.cache;
    L.cache = u;
    L.cacheAt = Date.now();
    if (old && old !== u && old !== L.shown) URL.revokeObjectURL(old);
  };
  const showCover = (u: string | null) => {
    const L = live.current;
    const old = L.shown;
    L.shown = u;
    setCover(u);
    if (old && old !== u && old !== L.cache) setTimeout(() => URL.revokeObjectURL(old), 1000);
  };
  // A picture of the page, kept fresh while the pointer is on Studio (it is about to open something).
  const picture = async () => {
    const L = live.current;
    if (!L.opened || L.cover) return;
    try {
      const res = await fetch(`/desktop-api/v1/canvas/${encodeURIComponent(id)}/screenshot?quality=0.72`, { credentials: "same-origin" });
      if (!res.ok) return;
      keep(URL.createObjectURL(await res.blob()));
    } catch {
      // No picture: the stage shows its own background under a menu.
    }
  };

  // Keeps the view on the stage, every frame: placed, shown or hidden, covered or not.
  useEffect(() => {
    let raf = 0;
    let alive = true;
    const L = live.current;
    const send = (b: Bounds, v: boolean) => {
      if (L.sending) {
        L.pending = { b, v };
        return;
      }
      L.sending = true;
      void canvasApi
        .place(id, b, v)
        .catch(() => undefined)
        .finally(() => {
          L.sending = false;
          const p = L.pending;
          L.pending = null;
          if (p && alive) send(p.b, p.v);
        });
    };
    const tick = () => {
      raf = requestAnimationFrame(tick);
      const el = stage.current;
      if (!el || !L.opened) return;
      const r = el.getBoundingClientRect();
      const shown = L.front && el.isConnected && r.width > 4 && r.height > 4 && !el.closest("[inert]") && (typeof el.checkVisibility !== "function" || el.checkVisibility({ visibilityProperty: true } as CheckVisibilityOptions)) && document.visibilityState === "visible";
      // Toasts: beside the view when there is room, else they cover it like a menu.
      let toastsOver = false;
      if (shown) {
        const room = r.left;
        if (room >= TOAST_ROOM) {
          toastOwner = id;
          document.documentElement.style.setProperty("--toasts-left", `${Math.round(room / 2)}px`);
        } else {
          if (toastOwner === id) document.documentElement.style.removeProperty("--toasts-left");
          for (const t of document.querySelectorAll(".toasts .toast")) if (meets(t.getBoundingClientRect(), r)) toastsOver = true;
        }
      } else if (toastOwner === id) {
        toastOwner = null;
        document.documentElement.style.removeProperty("--toasts-left");
      }
      let over = toastsOver;
      if (shown && !over) for (const o of document.querySelectorAll(OVER)) if (meets(o.getBoundingClientRect(), r)) over = true;
      const b = { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
      setViewRect(id, shown && !over ? r : null);
      if (shown && over && !L.cover) {
        // Under a menu: the picture, then the view steps aside (at once with a recent picture,
        // else once a new one is taken).
        L.cover = true;
        L.last = "covered";
        if (L.cache && Date.now() - L.cacheAt < 4000) {
          showCover(L.cache);
          send(b, false);
          return;
        }
        if (L.cache) showCover(L.cache);
        void canvasApi.cover(id).then((u) => {
          if (!u) return;
          keep(u);
          if (!L.cover) return;
          const img = new Image();
          img.onload = () => L.cover && showCover(u);
          img.src = u;
        });
        return;
      }
      if (L.cover && (!over || !shown)) {
        L.cover = false;
        // The view first, the picture after it (no blink between them).
        setTimeout(() => !L.cover && showCover(null), 160);
      }
      if (L.cover) return;
      const key = shown ? `${b.x},${b.y},${b.w},${b.h}` : "hidden";
      if (key === L.last) return;
      L.last = key;
      send(b, shown);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      alive = false;
      cancelAnimationFrame(raf);
      setViewRect(id, null);
      if (toastOwner === id) {
        toastOwner = null;
        document.documentElement.style.removeProperty("--toasts-left");
      }
      // Leaving the screen (Settings, another site's page): hidden, kept with its history.
      if (L.opened) void canvasApi.place(id, { x: 0, y: 0, w: 1, h: 1 }, false).catch(() => undefined);
      L.last = "";
      L.cover = false;
      for (const u of new Set([L.cache, L.shown])) if (u) URL.revokeObjectURL(u);
      L.cache = L.shown = null;
    };
  }, [id]);

  // Opens the view the first time there is somewhere to go.
  useEffect(() => {
    const L = live.current;
    if (!url || L.opened || L.opening) return;
    L.opening = true;
    let cancelled = false;
    void (async () => {
      await freshStart();
      const el = stage.current;
      const r = el?.getBoundingClientRect();
      const b = r ? { x: Math.round(r.left), y: Math.round(r.top), w: Math.max(1, Math.round(r.width)), h: Math.max(1, Math.round(r.height)) } : { x: 0, y: 0, w: 1, h: 1 };
      try {
        const r = await canvasApi.open(id, url, b, false);
        if (cancelled) return;
        L.opened = true;
        L.last = "";
        setViewOpen(id, true);
        setOpen(true);
        // A view kept from before (Studio's page reloaded) goes where Studio is now.
        if (r.existing)
          void canvasApi
            .state(id)
            .then((st) => {
              const want = live.current.url;
              if (want && !samePage(st.url, want)) return canvasApi.navigate(id, want);
            })
            .catch(() => undefined);
      } catch {
        L.opening = false;
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [id, url]);

  // Goes where Studio says (a page picked in the address bar, a tool, a link in the chat), unless it is there.
  const lastUrl = useRef<string | null>(null);
  useEffect(() => {
    if (!open || !url) return;
    if (lastUrl.current === null) {
      lastUrl.current = url;
      return;
    }
    if (url === lastUrl.current) return;
    lastUrl.current = url;
    void canvasApi
      .state(id)
      .then((st) => {
        if (!samePage(st.url, url)) return canvasApi.navigate(id, url);
      })
      .catch(() => canvasApi.navigate(id, url).catch(() => undefined));
  }, [open, id, url]);

  const frame = frameOf(pane, device, zoom);
  useEffect(() => {
    if (open) void canvasApi.zoom(id, frame.scale).catch(() => undefined);
  }, [open, id, frame.scale]);
  const firstDevice = useRef(true);
  useEffect(() => {
    if (!open) return;
    void canvasApi
      .device(id, mobile)
      .then(() => {
        // The page sees the new device when it loads again (its user agent, its media queries).
        if (!firstDevice.current || mobile) void canvasApi.reload(id);
        firstDevice.current = false;
      })
      .catch(() => undefined);
  }, [open, id, mobile]);
  useEffect(() => {
    if (open) void canvasApi.theme(id, theme).catch(() => undefined);
  }, [open, id, theme]);
  const firstReload = useRef(reloadKey);
  useEffect(() => {
    if (!open || reloadKey === firstReload.current) return;
    firstReload.current = reloadKey;
    void canvasApi.reload(id).catch(() => undefined);
  }, [open, id, reloadKey]);

  // A fresh picture: when the pointer is on Studio (about to open a menu) and after each load.
  useEffect(() => {
    if (!open) return;
    let last = 0;
    const onMove = () => {
      const now = Date.now();
      if (!live.current.front || now - last < 2000) return;
      last = now;
      void picture();
    };
    window.addEventListener("pointermove", onMove, { passive: true });
    const off = onDesktopEvent((e) => {
      if (e.type === "load" && e.canvas === id && e.finished) setTimeout(() => void picture(), 500);
    });
    return () => {
      window.removeEventListener("pointermove", onMove);
      off();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, id]);

  const fill = device === "fill";
  return (
    <div className="canvas native-canvas" ref={area} data-native-canvas={id} data-zoom={Math.round(zoom * 100)}>
      <div className="stage" ref={stage} style={fill ? { width: "100%", height: "100%" } : { width: frame.stageW, height: frame.stageH }}>
        {cover && <img className="native-cover" src={cover} alt="" draggable={false} />}
        {!open && (
          <div className="canvas-wait" aria-live="polite">
            <span className="spinner" />
          </div>
        )}
      </div>
    </div>
  );
}
