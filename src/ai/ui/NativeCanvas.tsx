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
import { canvasApi, freshStart, onCanvasNavigate, onDesktopEvent, setViewFailure, setViewOpen, setViewRect, type Bounds } from "../../desktop/browser";
import { Button } from "../../ui/controls";
import { Icon } from "../../ui/Icon";

/** Studio's layers that sit over the page: menus, dialogs, the slide-over sidebar and its scrim, help tips. */
const OVER = ".popover, .modal-backdrop, .auth-overlay, .scrim, .app.narrow .sidebar, .helptip-text:not([hidden]), .plang-missing, .lightbox-backdrop, .quote-popover, .quote-comment-pop";
/** Room beside the view for toasts to move there; one still too wide covers the view like a menu. */
const TOAST_ROOM = 380;
/** How long a menu waits for a fresh picture of the page before the view steps aside without one. */
const PICTURE_WAIT = 250;

const meets = (a: DOMRect, b: DOMRect) => a.width > 0 && a.height > 0 && a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

/**
 * A screenshot as a pre-decoded blob URL. Should decoding ever fail, the URL is revoked here
 * rather than left behind.
 */
async function decodedUrl(blob: Blob): Promise<string> {
  const u = URL.createObjectURL(blob);
  try {
    await decodeImage(u);
    return u;
  } catch (err) {
    URL.revokeObjectURL(u);
    throw err;
  }
}

/** Pre-decodes a cover blob URL so WebKit paints it on the very first frame with zero blank flash. */
function decodeImage(url: string): Promise<void> {
  return new Promise((resolve) => {
    const img = new Image();
    img.src = url;
    if (typeof img.decode === "function") {
      void img.decode().then(resolve, resolve);
    } else {
      img.onload = () => resolve();
      img.onerror = () => resolve();
    }
  });
}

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
const placeToasts = (room: number | null) => {
  const root = document.documentElement.style;
  if (room === null) {
    root.removeProperty("--toasts-left");
    root.removeProperty("--toasts-max");
  } else {
    root.setProperty("--toasts-left", `${Math.round(room / 2)}px`);
    root.setProperty("--toasts-max", `${Math.round(room - 24)}px`);
  }
};

/** The address Studio last asked each view for, while the app runs: a hidden view comes back where it was. */
const asked = new Map<string, string>();

const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return "The page";
  }
};

export function NativeCanvas({ id, url, front, device, zoom, mobile, theme, reloadKey }: { id: string; url: string | null; front: boolean; device: number | "fill"; zoom: number; mobile: boolean; theme: "dark" | "light" | null; reloadKey: number }) {
  const area = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const [pane, setPane] = useState({ w: 800, h: 600 });
  const [cover, setCover] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  // Why the page is not on screen (the view did not open, or its first page did not load).
  const [failed, setFailed] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [lookSeq, setLookSeq] = useState(0);
  const [navUrl, setNavUrl] = useState<string | null>(url);
  const live = useRef({ front, url, navUrl: url, cover: false, coverGen: 0, picturing: false, opened: false, opening: false, failed: false, last: "", sending: false, pending: null as null | { b: Bounds; v: boolean }, cache: null as string | null, cacheAt: 0, shown: null as string | null, epoch: 0 });
  live.current.front = front;
  live.current.url = url;
  live.current.navUrl = navUrl;
  live.current.failed = failed !== null;
  const prevIdRef = useRef(id);
  const prevUrlRef = useRef(url);
  useEffect(() => {
    if (prevIdRef.current !== id) {
      prevIdRef.current = id;
      prevUrlRef.current = url;
      setNavUrl(url);
    } else if (prevUrlRef.current !== url) {
      prevUrlRef.current = url;
      setNavUrl((cur) => (cur && url && samePage(cur, url) ? cur : url));
    }
  }, [id, url]);
  useEffect(() => {
    const offNav = onCanvasNavigate((targetId, targetUrl) => {
      if (targetId !== id) return;
      setFailed(null);
      setNavUrl(targetUrl);
      live.current.navUrl = targetUrl;
      setLookSeq((n) => n + 1);
      if (!live.current.opened && !live.current.opening) {
        setAttempt((n) => n + 1);
      }
    });
    const offEvt = onDesktopEvent((e) => {
      if (!("canvas" in e) || e.canvas !== id) return;
      if ((e.type === "load" || e.type === "state" || e.type === "page-nav") && e.url && e.url !== "about:blank") {
        setNavUrl(e.url);
      }
    });
    return () => {
      offNav();
      offEvt();
    };
  }, [id]);
  useEffect(() => {
    setViewFailure(id, failed);
    return () => setViewFailure(id, null);
  }, [id, failed]);

  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    const measure = () => {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        setPane((p) => {
          if (Math.abs(p.w - r.width) < 0.5 && Math.abs(p.h - r.height) < 0.5) return p;
          live.current.cacheAt = 0;
          return { w: r.width, h: r.height };
        });
      }
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Pictures of the page (blob URLs): the latest is kept, the one on screen until it goes. One that
  // arrives after the stage let go of its pictures (`epoch` moved on: unmounted, another view) is
  // revoked at once instead, as nothing would ever revoke it.
  const keep = (u: string, epoch: number): boolean => {
    const L = live.current;
    if (epoch !== L.epoch) {
      URL.revokeObjectURL(u);
      return false;
    }
    const old = L.cache;
    L.cache = u;
    L.cacheAt = Date.now();
    if (old && old !== u && old !== L.shown) URL.revokeObjectURL(old);
    return true;
  };
  const showCover = (u: string | null) => {
    const L = live.current;
    const old = L.shown;
    L.shown = u;
    setCover(u);
    if (old && old !== u && old !== L.cache) setTimeout(() => URL.revokeObjectURL(old), 1000);
  };
  // A picture of the page, pre-decoded and kept fresh while the pointer is on Studio (about to open a menu).
  const picture = async (quality = 0.82): Promise<string | null> => {
    const L = live.current;
    if (!L.opened || L.picturing) return null;
    L.picturing = true;
    const epoch = L.epoch;
    try {
      const res = await fetch(`/desktop-api/v1/canvas/${encodeURIComponent(id)}/screenshot?quality=${quality}`, { credentials: "same-origin" });
      if (!res.ok) return null;
      const u = await decodedUrl(await res.blob());
      return keep(u, epoch) ? u : null;
    } catch {
      // No picture: the stage shows its own background under a menu.
      return null;
    } finally {
      L.picturing = false;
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
    // Wait two animation frames after React renders the cover <img> so WebKit composites it
    // before the native WKWebView hides, preventing any blank-frame blink.
    const hideAfterPaint = (b: Bounds, gen: number) => {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          if (alive && L.cover && L.coverGen === gen) send(b, false);
        });
      });
    };
    const tick = () => {
      raf = requestAnimationFrame(tick);
      const el = stage.current;
      if (!el || !L.opened) return;
      const r = el.getBoundingClientRect();
      const shown = L.front && !L.failed && el.isConnected && r.width > 4 && r.height > 4 && !el.closest("[inert]") && (typeof el.checkVisibility !== "function" || el.checkVisibility({ visibilityProperty: true } as CheckVisibilityOptions)) && document.visibilityState === "visible";
      // Toasts: beside the view when there is room, else they cover it like a menu.
      let toastsOver = false;
      if (shown) {
        const room = r.left;
        if (room >= TOAST_ROOM) {
          toastOwner = id;
          placeToasts(room);
        } else if (toastOwner === id) placeToasts(null);
        for (const t of document.querySelectorAll(".toasts .toast")) if (meets(t.getBoundingClientRect(), r)) toastsOver = true;
      } else if (toastOwner === id) {
        toastOwner = null;
        placeToasts(null);
      }
      let over = toastsOver;
      if (shown && !over) for (const o of document.querySelectorAll(OVER)) if (meets(o.getBoundingClientRect(), r)) over = true;
      const b = { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
      setViewRect(id, shown && !over ? r : null);
      if (shown && over && !L.cover) {
        // Under a menu: paint a pre-decoded picture first, wait for WebKit to composite it,
        // and only then hide the native view so there is zero blink.
        L.cover = true;
        L.last = "covered";
        const gen = ++L.coverGen;
        if (L.cache && Date.now() - L.cacheAt < 15_000) {
          showCover(L.cache);
          hideAfterPaint(b, gen);
          return;
        }
        if (L.cache) showCover(L.cache);
        const epoch = L.epoch;
        // A busy page can take seconds to give its picture: the menu does not wait under it.
        setTimeout(() => {
          if (alive && L.cover && L.coverGen === gen) send(b, false);
        }, PICTURE_WAIT);
        void (async () => {
          try {
            const res = await fetch(`/desktop-api/v1/canvas/${encodeURIComponent(id)}/screenshot?quality=0.86`, { credentials: "same-origin" });
            if (res.ok) {
              const u = await decodedUrl(await res.blob());
              if (!keep(u, epoch) || !alive || !L.cover || L.coverGen !== gen) return;
              showCover(u);
              hideAfterPaint(b, gen);
              return;
            }
          } catch {
            // Fall through and hide the native view so menus remain visible.
          }
          if (alive && L.cover && L.coverGen === gen) send(b, false);
        })();
        return;
      }
      if (L.cover && (!over || !shown)) {
        L.cover = false;
        const closeGen = ++L.coverGen;
        // The view first, the picture after it (no blink between them).
        setTimeout(() => {
          if (alive && !L.cover && L.coverGen === closeGen) showCover(null);
        }, 180);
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
        placeToasts(null);
      }
      // Leaving the screen (Settings, another site's page): hidden, kept with its history.
      if (L.opened) void canvasApi.place(id, { x: 0, y: 0, w: 1, h: 1 }, false).catch(() => undefined);
      L.last = "";
      L.cover = false;
      for (const u of new Set([L.cache, L.shown])) if (u) URL.revokeObjectURL(u);
      L.cache = L.shown = null;
      L.epoch++;
    };
  }, [id]);

  // Track mount lifecycle per view id so a URL change never aborts an in-flight open
  // and a view that finishes opening after unmount is closed immediately instead of leaking.
  const mountedId = useRef<string | null>(null);
  useEffect(() => {
    mountedId.current = id;
    const L = live.current;
    return () => {
      mountedId.current = null;
      L.opening = false;
      L.opened = false;
      setViewOpen(id, false);
      setOpen(false);
    };
  }, [id]);

  // Opens the view the first time there is somewhere to go (does NOT cancel on url changes).
  const hasUrl = Boolean(navUrl ?? url);
  useEffect(() => {
    const L = live.current;
    const initialUrl = L.navUrl ?? L.url;
    if (!hasUrl || !initialUrl || L.opened || L.opening) return;
    L.opening = true;
    void (async () => {
      await freshStart();
      if (mountedId.current !== id) {
        L.opening = false;
        return;
      }
      const el = stage.current;
      const r = el?.getBoundingClientRect();
      const b = r ? { x: Math.round(r.left), y: Math.round(r.top), w: Math.max(1, Math.round(r.width)), h: Math.max(1, Math.round(r.height)) } : { x: 0, y: 0, w: 1, h: 1 };
      const openUrl = L.navUrl ?? L.url ?? initialUrl;
      try {
        const res = await canvasApi.open(id, openUrl, b, false);
        if (mountedId.current !== id) {
          L.opening = false;
          // Close views that finished opening after the tab/page unmounted so they never hit the 8-view cap.
          void canvasApi.close(id).catch(() => undefined);
          return;
        }
        L.opening = false;
        L.opened = true;
        L.last = "";
        setFailed(null);
        setViewOpen(id, true);
        setOpen(true);
        // Navigate to the latest requested URL if it changed while opening, or if reusing an existing view.
        const want = live.current.navUrl ?? live.current.url;
        if (want && !samePage(openUrl, want)) {
          void canvasApi.navigate(id, want).catch(() => undefined);
        } else if (res.existing && asked.get(id) !== want) {
          // (A kept view asked for the same page as before stays where the person went from there.)
          void canvasApi
            .state(id)
            .then((st) => {
              const latestWant = live.current.navUrl ?? live.current.url;
              if (latestWant && !samePage(st.url, latestWant)) return canvasApi.navigate(id, latestWant);
            })
            .catch(() => undefined);
        }
        if (want) asked.set(id, want);
      } catch (err) {
        L.opening = false;
        if (mountedId.current === id) setFailed(err instanceof Error && err.message ? err.message : "The browser view did not open.");
      }
    })();
  }, [id, hasUrl, attempt]);

  // WebKit tells nobody when a page cannot be reached: the view stops loading with no address.
  useEffect(() => {
    if (!open || !navUrl) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    let empty = 0;
    const look = async () => {
      const st = await canvasApi.state(id).catch(() => null);
      if (!alive) return;
      if (st && st.url && st.url !== "about:blank") return setFailed(null);
      empty = st && !st.loading ? empty + 1 : 0;
      if (empty >= 3) return setFailed(`${hostOf(navUrl)} could not be reached.`);
      timer = setTimeout(() => void look(), 500);
    };
    timer = setTimeout(() => void look(), 500);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [open, id, navUrl, attempt, lookSeq]);
  const retry = () => {
    const target = live.current.navUrl ?? url;
    setFailed(null);
    setAttempt((n) => n + 1);
    if (open && target) void canvasApi.navigate(id, target).catch(() => undefined);
  };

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
    asked.set(id, url);
    void canvasApi
      .state(id)
      .then((st) => {
        if (!samePage(st.url, url)) return canvasApi.navigate(id, url);
      })
      .catch(() => canvasApi.navigate(id, url).catch(() => undefined));
  }, [open, id, url]);

  const frame = frameOf(pane, device, zoom);
  useEffect(() => {
    if (open) {
      live.current.cacheAt = 0;
      void canvasApi.zoom(id, frame.scale).catch(() => undefined);
    }
  }, [open, id, frame.scale]);
  const firstDevice = useRef(true);
  useEffect(() => {
    if (!open) return;
    live.current.cacheAt = 0;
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
    if (open) {
      live.current.cacheAt = 0;
      void canvasApi.theme(id, theme).catch(() => undefined);
    }
  }, [open, id, theme]);
  const firstReload = useRef(reloadKey);
  useEffect(() => {
    if (reloadKey === firstReload.current || (!open && !live.current.failed)) return;
    firstReload.current = reloadKey;
    live.current.cacheAt = 0;
    // A page that never loaded has nothing to load again: it is opened.
    if (live.current.failed) retry();
    else void canvasApi.reload(id).catch(() => undefined);
  }, [open, id, reloadKey]);

  // A fresh picture: when the pointer is on Studio (about to open a menu) and after each load.
  useEffect(() => {
    if (!open) return;
    let last = 0;
    const onMove = () => {
      const now = Date.now();
      if (!live.current.front || live.current.cover || now - last < 1500) return;
      last = now;
      void picture();
    };
    const onDown = () => {
      const now = Date.now();
      if (!live.current.front || live.current.cover || now - live.current.cacheAt < 1000) return;
      last = now;
      void picture();
    };
    window.addEventListener("pointermove", onMove, { passive: true });
    window.addEventListener("pointerdown", onDown, { capture: true, passive: true });
    const off = onDesktopEvent((e) => {
      if (e.type === "load" && e.canvas === id && e.finished) {
        if (e.url && e.url !== "about:blank") setFailed(null);
        live.current.cacheAt = 0;
        setTimeout(() => void picture(), 300);
      } else if (e.type === "page-nav" && e.canvas === id) {
        live.current.cacheAt = 0;
        setTimeout(() => void picture(), 250);
      }
    });
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerdown", onDown, true);
      off();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, id]);

  const fill = device === "fill";
  return (
    <div className="canvas native-canvas" ref={area} data-native-canvas={id} data-zoom={Math.round(zoom * 100)}>
      <div className="stage" ref={stage} style={fill ? { width: "100%", height: "100%" } : { width: frame.stageW, height: frame.stageH }}>
        {cover && <img className="native-cover" src={cover} alt="" draggable={false} />}
        {failed && (
          <div className="dev-state dev-error" role="alert" data-canvas-failed="">
            <Icon name="warning" size={20} />
            <p className="dev-state-title">This page did not open</p>
            <p className="dev-state-text">{failed}</p>
            <div className="dev-state-actions">
              <Button kind="primary" onClick={retry} data-canvas-retry="">
                Try again
              </Button>
            </div>
          </div>
        )}
        {!open && !failed && (
          <div className="canvas-wait" aria-live="polite">
            <span className="spinner" />
          </div>
        )}
      </div>
    </div>
  );
}
