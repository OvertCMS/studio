/** Small, plain building blocks of Studio's interface. Styles live in styles/shell.css. */
import { Suspense, lazy, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { onDesktopEvent } from "../desktop/browser";
import { isDesktop } from "../desktop/desktop";
import { Icon } from "./Icon";
import { scaled } from "./scale";

// Studio's own dropdown (ui/Select.tsx) loads with the first screen that has one (Settings, the
// AI settings), not with Studio.
const Select = lazy(() => import("./Select").then((m) => ({ default: m.Select })));

export function cx(...names: (string | false | null | undefined)[]): string {
  return names.filter(Boolean).join(" ");
}

export function Button({
  children,
  onClick,
  kind = "ghost",
  size = "md",
  icon,
  title,
  disabled,
  type = "button",
  form,
  className,
  ...rest
}: {
  children?: ReactNode;
  onClick?: (event: React.MouseEvent<HTMLButtonElement>) => void;
  kind?: "primary" | "ghost" | "outline" | "danger" | "quiet";
  /** "md" matches inputs, filters and segmented controls; "sm" is for quiet actions inside a row. */
  size?: "sm" | "md";
  icon?: string;
  title?: string;
  disabled?: boolean;
  type?: "button" | "submit";
  /** The id of the form a submit button outside it sends (a dialog's footer). */
  form?: string;
  className?: string;
  "aria-haspopup"?: "menu" | "dialog";
  "aria-expanded"?: boolean;
  [key: `data-${string}`]: string | undefined;
}) {
  return (
    <button
      type={type}
      form={form}
      className={cx("btn", `btn-${kind}`, `btn-${size}`, !children && "btn-icon", className)}
      onClick={onClick}
      data-tip={title}
      aria-label={!children ? title : undefined}
      disabled={disabled}
      {...rest}
    >
      {icon && <Icon name={icon} size={size === "sm" ? 14 : 16} />}
      {children}
    </button>
  );
}

/** Copies text, and says so for a moment. */
export function useCopied(): [copied: boolean, copy: (text: string) => void] {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = (text: string) =>
    void navigator.clipboard?.writeText(text).then(
      () => {
        setCopied(true);
        clearTimeout(timer.current);
        timer.current = setTimeout(() => setCopied(false), 1400);
      },
      () => undefined,
    );
  return [copied, copy];
}

/**
 * A link that opens outside Studio, always with the outside arrow: inside a sentence or a row as
 * text, or as a button (`kind`). The desktop app hands it to the system browser.
 */
export function ExternalLink({ href, children, kind, className, label, ...data }: { href: string; children: ReactNode; kind?: "primary" | "outline" | "ghost"; className?: string; label?: string } & { [key: `data-${string}`]: string | undefined }) {
  return (
    <a className={cx(kind ? `btn btn-${kind} btn-md` : "ext-link", className)} href={href} target="_blank" rel="noopener noreferrer" aria-label={label} {...data}>
      {kind ? children : <span className="ext-link-text">{children}</span>}
      <Icon name="external" size={kind ? 14 : 12} />
    </a>
  );
}

export function Switch({ checked, onChange, label, id, disabled }: { checked: boolean; onChange: (value: boolean) => void; label?: string; id?: string; disabled?: boolean }) {
  return (
    <button type="button" role="switch" id={id} aria-checked={checked} aria-label={label} className={cx("switch", checked && "on")} disabled={disabled} onClick={() => onChange(!checked)}>
      <span className="switch-knob" />
    </button>
  );
}

type SegmentedOption<T extends string> = { value: T; label: ReactNode; title?: string };

/** How many characters a segment's label takes (an icon counts as two). */
const labelLength = (o: { label: ReactNode; title?: string }) => (typeof o.label === "string" || typeof o.label === "number" ? String(o.label).length : 2);

/**
 * Whether a segmented control would crowd a narrow panel: more than three options, or labels
 * longer than 26 characters together. Such a control is a Select (ui/Select.tsx) instead.
 */
export function segmentedAsSelect(options: readonly { label: ReactNode; title?: string }[]): boolean {
  return options.length > 3 || options.reduce((n, o) => n + labelLength(o), 0) > 26;
}

const optionText = (o: { value: string; label: ReactNode; title?: string }) => (typeof o.label === "string" || typeof o.label === "number" ? String(o.label) : (o.title ?? o.value));

/** A few mutually exclusive choices side by side; a Select when they would not fit. */
export function Segmented<T extends string>({
  value,
  options,
  onChange,
  label,
  size = "md",
  id,
}: {
  value: T | undefined;
  options: SegmentedOption<T>[];
  onChange: (value: T) => void;
  label?: string;
  size?: "sm" | "md";
  id?: string;
}) {
  if (segmentedAsSelect(options)) {
    return (
      <Suspense fallback={<span className={cx("select-trigger", "select-field", size === "sm" && "select-sm")} />}>
        <Select id={id} value={value} size={size} label={id ? undefined : label} onChange={(v: string) => onChange(v as T)} options={options.map((o) => ({ value: o.value as string, label: optionText(o) }))} data-segmented-select="" />
      </Suspense>
    );
  }
  return (
    <div id={id} className={cx("segmented", `segmented-${size}`)} role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <button key={o.value} type="button" role="radio" aria-checked={value === o.value} data-tip={o.title} aria-label={typeof o.label === "string" ? undefined : (o.title ?? o.value)} className={cx(value === o.value && "on")} onClick={() => onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

/**
 * Instructions, behind a small "?" beside a label. The text shows on hover and on keyboard focus,
 * stays while the pointer is over it, and Esc hides it (WCAG 1.4.13). The button is described by
 * the text, so screen readers read it too.
 */
export function HelpTip({ children, label = "Help" }: { children: ReactNode; label?: string }) {
  const id = useId();
  const ref = useRef<HTMLButtonElement>(null);
  const tip = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number; above: boolean } | null>(null);
  const closing = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const show = () => {
    clearTimeout(closing.current);
    setOpen(true);
  };
  const hide = () => {
    clearTimeout(closing.current);
    closing.current = setTimeout(() => setOpen(false), 120);
  };
  useEffect(() => () => clearTimeout(closing.current), []);
  useDismiss(null, () => setOpen(false), open);
  useLayoutEffect(() => {
    if (!open || !ref.current) return;
    const r = ref.current.getBoundingClientRect();
    const width = tip.current?.offsetWidth || 264;
    const height = tip.current?.offsetHeight || 120;
    const left = Math.max(8, Math.min(r.left + r.width / 2 - width / 2, window.innerWidth - width - 8));
    const above = r.bottom + 6 + height + 8 > window.innerHeight;
    setPos({ left, top: above ? r.top - 6 : r.bottom + 6, above });
  }, [open]);
  return (
    <>
      <button
        ref={ref}
        type="button"
        className={cx("helptip", open && "on")}
        aria-label={label}
        aria-describedby={id}
        onMouseEnter={show}
        onMouseLeave={hide}
        onFocus={show}
        onBlur={() => {
          // Keyboard focus moving on closes it at once, so the next Esc reaches the dialog behind.
          clearTimeout(closing.current);
          setOpen(false);
        }}
        onClick={(e) => {
          e.preventDefault();
          setOpen((o) => !o);
        }}
        data-helptip
      >
        ?
      </button>
      {createPortal(
        <span
          ref={tip}
          id={id}
          role="tooltip"
          className={cx("helptip-text", pos?.above && "above")}
          hidden={!open}
          style={pos ? { left: pos.left, top: pos.top } : undefined}
          onMouseEnter={show}
          onMouseLeave={hide}
        >
          {children}
        </span>,
        document.body,
      )}
    </>
  );
}

/**
 * A labelled field, with any error from Core under it. Help (the schema's instruction) is never
 * prose under the input: it sits behind a "?" beside the label.
 */
export function FieldShell({
  label,
  help,
  helpLabel,
  error,
  htmlFor,
  aside,
  children,
  inline,
  dataKey,
  className,
}: {
  className?: string;
  label?: ReactNode;
  help?: ReactNode;
  /** The help button's name, when the label is not plain text. */
  helpLabel?: string;
  error?: string;
  htmlFor?: string;
  aside?: ReactNode;
  children: ReactNode;
  inline?: boolean;
  dataKey?: string;
}) {
  return (
    <div className={cx("field", inline && "field-inline", error && "has-error", className)} data-key={dataKey}>
      {(label || aside || help) && (
        <div className="field-head">
          {label && (
            <label className="field-label" htmlFor={htmlFor}>
              {label}
            </label>
          )}
          {help && <HelpTip label={helpLabel ?? (typeof label === "string" ? `About ${label}` : "About this field")}>{help}</HelpTip>}
          {aside && <span className="field-aside">{aside}</span>}
        </div>
      )}
      {children}
      {error && <p className="field-error">{error}</p>}
    </div>
  );
}

/** A text input that edits a store value as you type. Empty means "no value". */
export function TextInput({
  value,
  onChange,
  placeholder,
  maxLength,
  id,
  type = "text",
  prefix,
  autoFocus,
  onBlur,
  onKeyDown,
  className,
}: {
  value: string | undefined;
  onChange: (value: string | undefined) => void;
  placeholder?: string;
  maxLength?: number;
  id?: string;
  type?: string;
  prefix?: string;
  autoFocus?: boolean;
  onBlur?: () => void;
  onKeyDown?: (event: React.KeyboardEvent<HTMLInputElement>) => void;
  className?: string;
}) {
  const input = (
    <input
      id={id}
      className={cx("input", className)}
      type={type}
      value={value ?? ""}
      placeholder={placeholder}
      maxLength={maxLength}
      autoFocus={autoFocus}
      spellCheck={type === "text"}
      onChange={(e) => onChange(e.target.value === "" ? undefined : e.target.value)}
      onBlur={onBlur}
      onKeyDown={onKeyDown}
    />
  );
  if (!prefix) return input;
  return (
    <div className="input-group">
      <span className="input-prefix">{prefix}</span>
      {input}
    </div>
  );
}

/**
 * Open layers (modals, popovers, tooltips), oldest first. Only the topmost answers Esc and clicks
 * outside it, so closing a menu inside a dialog, or the step-up check over a dialog, leaves the
 * dialog open.
 */
const layers: object[] = [];

/**
 * Closes on Escape, and on clicks outside `ref` (when given), while this is the topmost layer.
 * Clicks inside `within` (the button that opened a panel, which toggles it itself) are not outside.
 */
export function useDismiss(ref: React.RefObject<HTMLElement | null> | null, onClose: () => void, active = true, within?: React.RefObject<HTMLElement | null>) {
  const latest = useRef(onClose);
  latest.current = onClose;
  useEffect(() => {
    if (!active) return;
    const me = {};
    layers.push(me);
    const top = () => layers[layers.length - 1] === me;
    const onDown = (e: PointerEvent) => {
      if (ref && top() && ref.current && !ref.current.contains(e.target as Node) && !within?.current?.contains(e.target as Node)) latest.current();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !top()) return;
      e.stopImmediatePropagation();
      latest.current();
    };
    const t = setTimeout(() => document.addEventListener("pointerdown", onDown), 0);
    document.addEventListener("keydown", onKey, true);
    return () => {
      layers.splice(layers.indexOf(me), 1);
      clearTimeout(t);
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [ref, active, within]);
}

/**
 * A floating panel next to an anchor rectangle, kept inside the window: below it, or above when
 * there is no room below. At least `minWidth` wide (a list under its field).
 */
export function Popover({
  anchor,
  onClose,
  children,
  className,
  placement = "bottom-start",
  width,
  minWidth,
  label,
  role = "dialog",
  within,
}: {
  anchor: { x: number; y: number; w?: number; h?: number };
  /** "frame" when it closes because the site's preview (an iframe) was clicked: leave the focus there. */
  onClose: (reason?: "frame") => void;
  children: ReactNode;
  className?: string;
  placement?: "bottom-start" | "bottom-end" | "right-start" | "bottom-center" | "top-start" | "top-end";
  width?: number;
  minWidth?: number;
  /** The panel's accessible name. */
  label?: string;
  /** "presentation" when the panel only wraps a listbox (a Select's). */
  role?: "dialog" | "presentation";
  /** The element that opened the panel: clicks on it toggle the panel rather than close it. */
  within?: React.RefObject<HTMLElement | null>;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  useDismiss(ref, onClose, true, within);
  // A click inside an iframe (the site's preview) never reaches this document's pointerdown: close
  // when the focus moves into a frame, or when the canvas reports a press (its bridge message).
  const latest = useRef(onClose);
  latest.current = onClose;
  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | undefined;
    const onBlur = () => {
      t = setTimeout(() => {
        if (document.activeElement instanceof HTMLIFrameElement) latest.current("frame");
      }, 0);
    };
    const onMessage = (e: MessageEvent) => {
      const data = e.data as { type?: unknown; studio?: unknown } | null;
      if (data?.type === "pointerdown" && data.studio && [...document.querySelectorAll("iframe")].some((f) => f.contentWindow === e.source)) latest.current("frame");
    };
    window.addEventListener("blur", onBlur);
    window.addEventListener("message", onMessage);
    // The desktop app's Canvas is a view of its own: the app says when it was clicked.
    const offDesktop = isDesktop() ? onDesktopEvent((e) => e.type === "page-focus" && latest.current("frame")) : undefined;
    return () => {
      offDesktop?.();
      clearTimeout(t);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("message", onMessage);
    };
  }, []);
  // Closed with focus inside (Esc, a choice): focus goes back to what opened it.
  const [opener] = useState(() => (document.activeElement instanceof HTMLElement ? document.activeElement : null));
  useEffect(() => {
    const box = ref.current;
    return () => {
      const at = document.activeElement;
      if (opener?.isConnected && (!at || at === document.body || box?.contains(at))) opener.focus();
    };
  }, [opener]);
  // A panel whose content changes size (a search narrowing a list) is placed again: one opened
  // above its anchor keeps its bottom edge there instead of floating off.
  const [size, setSize] = useState("");
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setSize(`${el.offsetWidth}x${el.offsetHeight}`));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const aw = anchor.w ?? 0;
    const ah = anchor.h ?? 0;
    let left = anchor.x;
    let top = anchor.y + ah + 6;
    if (placement === "bottom-end") left = anchor.x + aw - w;
    if (placement === "bottom-center") left = anchor.x + aw / 2 - w / 2;
    if (placement === "right-start") {
      left = anchor.x + aw + 8;
      top = anchor.y;
    }
    if (placement === "top-start" || placement === "top-end") top = anchor.y - h - 6;
    if (placement === "top-end") left = anchor.x + aw - w;
    left = Math.max(8, Math.min(left, window.innerWidth - w - 8));
    top = Math.max(8, top);
    if (top + h > window.innerHeight - 8) top = Math.max(8, (placement === "right-start" ? window.innerHeight : anchor.y) - h - 6);
    setPos({ left, top });
  }, [anchor.x, anchor.y, anchor.w, anchor.h, placement, size]);
  return createPortal(
    <div ref={ref} className={cx("popover", className)} style={{ left: pos?.left ?? -9999, top: pos?.top ?? -9999, width, minWidth }} role={role} aria-label={role === "dialog" ? label : undefined} onKeyDown={menuKeys}>
      {children}
    </div>,
    document.body,
  );
}

/** Arrow keys, Home and End move between a menu's items (none when the focus is in a field). */
export function menuKeys(e: React.KeyboardEvent<HTMLElement>) {
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
  if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || (e.target as HTMLElement).closest?.('[role="listbox"]')) return;
  const items = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled), [role="menuitemradio"]:not(:disabled), .menu-item:not(:disabled)')];
  if (!items.length) return;
  e.preventDefault();
  const at = items.indexOf(document.activeElement as HTMLElement);
  const next = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1 : e.key === "ArrowDown" ? (at + 1) % items.length : at <= 0 ? items.length - 1 : at - 1;
  items[next]!.focus();
}

export interface MenuItem {
  label: string;
  icon?: string;
  onSelect?: () => void;
  /** An address outside Studio: the row is a real link, with the outside arrow. */
  href?: string;
  danger?: boolean;
  disabled?: boolean;
  hint?: string;
  /** data-* attributes for the row. */
  data?: Record<`data-${string}`, string | undefined>;
}

/** A button that opens a small menu. */
export function MenuButton({ items, title, icon = "more", label, kind = "ghost", size = "sm", placement = "bottom-end" }: { items: (MenuItem | "-")[]; title: string; icon?: string; label?: ReactNode; kind?: "ghost" | "quiet" | "outline"; size?: "sm" | "md"; placement?: "bottom-start" | "bottom-end" }) {
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  return (
    <>
      <Button
        kind={kind}
        size={size}
        icon={icon}
        title={title}
        aria-haspopup="menu"
        aria-expanded={Boolean(anchor)}
        onClick={(e) => {
          e.stopPropagation();
          opener.current = e.currentTarget;
          setAnchor(anchor ? null : e.currentTarget.getBoundingClientRect());
        }}
      >
        {label}
      </Button>
      {anchor && (
        <Popover anchor={{ x: anchor.left, y: anchor.top, w: anchor.width, h: anchor.height }} onClose={() => setAnchor(null)} within={opener} placement={placement} className="menu" label={title}>
          {items.map((item, i) =>
            item === "-" ? (
              <div key={i} className="menu-sep" />
            ) : item.href ? (
              <a
                key={i}
                className="menu-item"
                href={item.href}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(e) => {
                  e.stopPropagation();
                  setAnchor(null);
                  item.onSelect?.();
                }}
                {...item.data}
              >
                {item.icon && <Icon name={item.icon} size={14} />}
                <span>{item.label}</span>
                <Icon name="external" size={14} className="menu-chevron" />
              </a>
            ) : (
              <button
                key={i}
                type="button"
                className={cx("menu-item", item.danger && "danger")}
                disabled={item.disabled}
                onClick={(e) => {
                  e.stopPropagation();
                  setAnchor(null);
                  item.onSelect?.();
                }}
                {...item.data}
              >
                {item.icon && <Icon name={item.icon} size={14} />}
                <span>{item.label}</span>
                {item.hint && <kbd>{item.hint}</kbd>}
              </button>
            ),
          )}
        </Popover>
      )}
    </>
  );
}

const FOCUSABLE = 'a[href], button:not(:disabled), input:not(:disabled):not([type="hidden"]), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

/**
 * Keeps keyboard focus inside a dialog while it is open: focus moves in when it opens (to a field
 * that asked for it, else the first field, else the first control), Tab and Shift+Tab cycle within
 * it, and focus goes back to what had it before when the dialog closes.
 */
export function useFocusTrap(ref: { current: HTMLElement | null }) {
  // What had focus before the dialog, read while rendering: by the time effects run, a field
  // inside it may already have taken focus (autoFocus).
  const [opener] = useState(() => (document.activeElement instanceof HTMLElement ? document.activeElement : null));
  useEffect(() => {
    const box = ref.current;
    if (!box) return;
    const items = () => [...box.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.getClientRects().length > 0);
    if (!box.contains(document.activeElement)) {
      // The first field to type in, else the first control of the body, else the first there is
      // (never a "?" help button, whose text would pop up over the form).
      const body = box.querySelector(".modal-body");
      const shown = (sel: string) => (body ? [...body.querySelectorAll<HTMLElement>(sel)].find((el) => el.getClientRects().length > 0) : undefined);
      const first = shown("input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([disabled]):not([readonly]), textarea:not([disabled]):not([readonly])") ?? shown(`${FOCUSABLE.split(",").map((x) => `${x.trim()}:not(.helptip)`).join(",")}`) ?? items()[0];
      first?.focus();
    }
    const onKey = (e: KeyboardEvent) => {
      // A panel over the dialog (a Select's list, a calendar) handles its own Tab.
      if (e.key !== "Tab" || document.activeElement?.closest(".popover")) return;
      const list = items();
      if (!list.length) return;
      const first = list[0]!;
      const last = list[list.length - 1]!;
      const at = document.activeElement;
      if (e.shiftKey && (at === first || !box.contains(at))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (at === last || !box.contains(at))) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      if (opener?.isConnected && (!document.activeElement || document.activeElement === document.body || box.contains(document.activeElement))) opener.focus();
    };
  }, [ref, opener]);
}

/** `keep`: only its own buttons close it, never Esc or a click outside (a secret shown once, a save under way). */
export function Modal({ title, onClose, children, footer, width = 520, keep = false }: { title: ReactNode; onClose: () => void; keep?: boolean; children: ReactNode; footer?: ReactNode; width?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  useDismiss(keep ? null : ref, keep ? () => undefined : onClose);
  useFocusTrap(ref);
  return createPortal(
    <div className="modal-backdrop">
      <div ref={ref} className="modal" style={{ width: scaled(width) }} role="dialog" aria-modal="true" aria-label={typeof title === "string" ? title : undefined}>
        <div className="modal-head">
          <h2>{title}</h2>
          <Button kind="quiet" size="sm" icon="x" title="Close" onClick={onClose} />
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}

export function Badge({ tone = "neutral", children }: { tone?: "neutral" | "draft" | "live" | "changed" | "danger" | "info"; children: ReactNode }) {
  return <span className={cx("badge", `badge-${tone}`)}>{children}</span>;
}

/** An empty state: a short title (2–5 words) and one action. `children`, if any, is one short line. */
export function Empty({ icon, title, children, action }: { icon: string; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty">
      <span className="empty-icon">
        <Icon name={icon} size={18} />
      </span>
      <p className="empty-title">{title}</p>
      {children && <p className="empty-text">{children}</p>}
      {action}
    </div>
  );
}

/** A search or a filter that keeps nothing: say so, and offer the way back. */
export function NoMatch({ title = "Nothing matches", onClear }: { title?: string; onClear: () => void }) {
  return (
    <Empty
      icon="search"
      title={title}
      action={
        <Button kind="outline" onClick={onClear} data-clear-filters="">
          Clear filters
        </Button>
      }
    />
  );
}

/** A placeholder in the shape of what is loading: list rows, or cards in the grid `className` lays out. */
export function Skeleton({ rows = 4, cards = false, className }: { rows?: number; cards?: boolean; className?: string }) {
  return (
    <div className={cx("skel", cards ? "skel-cards" : "skel-rows", className)} role="status" aria-label="Loading">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="skel-item" aria-hidden="true">
          <span className="skel-bar" />
          <span className="skel-bar short" />
        </div>
      ))}
    </div>
  );
}

/** A search box for lists. */
export function SearchBox({ value, onChange, placeholder = "Search", autoFocus }: { value: string; onChange: (value: string) => void; placeholder?: string; autoFocus?: boolean }) {
  return (
    <label className="search">
      <Icon name="search" size={14} />
      <input value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} aria-label={placeholder} autoFocus={autoFocus} />
      {value && (
        <button type="button" className="search-clear" onClick={() => onChange("")} aria-label="Clear search">
          <Icon name="x" size={12} />
        </button>
      )}
    </label>
  );
}
