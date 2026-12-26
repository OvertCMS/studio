/**
 * Studio's own dropdowns: never the browser's native select or datalist. A Select is a button
 * that opens a list in a Popover, built from the rows of Studio's other menus (30px; an optional
 * icon, the label, muted meta, a check on the chosen one), with group headers, separators and
 * disabled rows. Longer lists (time zones, languages) get a search field. A Combobox is a text
 * field with suggestions in the same list.
 *
 * Keyboard: ↑ ↓ Home End PageUp PageDown move, typing jumps to a row (or searches), Enter or
 * Space chooses, Esc closes and gives the focus back, Tab closes. ARIA: the button is a
 * select-only combobox (aria-haspopup="listbox", aria-expanded) and the list a listbox of options
 * (aria-selected), the active one named by aria-activedescendant. Styles: styles/shell.css.
 */
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Popover, cx } from "./controls";
import { Icon } from "./Icon";
import { PAGE, SEARCH_ABOVE, edge, filterItems, optionsOf, printable, step, typeAhead, type SelectItem, type SelectOption } from "./listbox";
import { scaled } from "./scale";

export type { SelectItem, SelectOption } from "./listbox";

/** data-* attributes, passed on to the element people click (for tests and styles). */
export type DataProps = { [key: `data-${string}`]: string | number | boolean | undefined };

export function dataOf(rest: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(rest).filter(([k]) => k.startsWith("data-")));
}

export interface SelectProps<T extends string> extends DataProps {
  value: T | "" | undefined;
  options: readonly SelectItem<T>[];
  onChange: (value: T) => void;
  /** "field": boxed, for forms and dialogs (the default). "inline": text and a chevron, boxed on hover only, for Settings rows. */
  look?: "field" | "inline";
  size?: "sm" | "md";
  /** The button's id, for a `<label htmlFor>`. */
  id?: string;
  /** The accessible name when no `<label htmlFor>` names it. */
  label?: string;
  /** Shown while nothing is chosen. Default "Select". */
  placeholder?: string;
  disabled?: boolean;
  /** A search field above the list. Default: on above 10 options. */
  search?: boolean;
  searchPlaceholder?: string;
  /** A row for what was typed in the search field, when it is not an option already (free entry). */
  extra?: (query: string) => SelectOption<T> | null;
  /** What the closed button shows instead of the chosen option's label ("Add language"). */
  display?: ReactNode;
  /** An icon before the button's text. */
  icon?: string;
  /** The chevron after the button's text. Default true; off for an action such as "+ Add language". */
  chevron?: boolean;
  /** Where the list opens. Default: under the button's left edge (field), or its right edge (inline). */
  placement?: "bottom-start" | "bottom-end";
  /** The list's least width; it is never narrower than the button. */
  panelWidth?: number;
  className?: string;
  /** Said when a search keeps no row. Default "No matches". */
  empty?: string;
}

/** The rows a query keeps, and the free-entry row after them. */
function rowsFor<T extends string>(options: readonly SelectItem<T>[], query: string, extra?: (query: string) => SelectOption<T> | null): SelectItem<T>[] {
  const kept = filterItems(options, query);
  const more = query.trim() && extra ? extra(query.trim()) : null;
  if (more && !optionsOf(options).some((o) => o.value === more.value)) kept.push(more);
  return kept;
}

/** The list's rows: options under their group headers, and separators. `checks` keeps the check column, for a list with a chosen option. */
function Rows<T extends string>({ items, active, chosen, checks, base, onHover, onChoose }: { items: readonly SelectItem<T>[]; active: number; chosen: string | undefined; checks: boolean; base: string; onHover: (i: number) => void; onChoose: (o: SelectOption<T>) => void }) {
  let n = 0;
  const row = (o: SelectOption<T>) => {
    const i = n++;
    return (
      <div
        key={`o:${o.value}`}
        id={`${base}-o${i}`}
        role="option"
        aria-selected={o.value === chosen}
        aria-disabled={o.disabled || undefined}
        className={cx("menu-item", "select-option", i === active && "active")}
        onPointerMove={(e) => {
          // Only a pointer that moves: the list scrolling under a still one leaves the row alone.
          if ((e.movementX || e.movementY) && !o.disabled && i !== active) onHover(i);
        }}
        onClick={() => onChoose(o)}
        data-value={o.value}
      >
        {o.icon && <Icon name={o.icon} size={16} />}
        <span>{o.label}</span>
        {o.meta && <span className="menu-meta">{o.meta}</span>}
        {checks && <span className="menu-check">{o.value === chosen && <Icon name="check" size={14} />}</span>}
      </div>
    );
  };
  const out: ReactNode[] = [];
  for (let k = 0; k < items.length; ) {
    const item = items[k]!;
    if (item === "-") {
      if (k > 0 && k < items.length - 1) out.push(<div key={`s${k}`} className="menu-sep" role="presentation" />);
      k++;
      continue;
    }
    if (!item.group) {
      out.push(row(item));
      k++;
      continue;
    }
    const start = k;
    const group: ReactNode[] = [];
    for (; k < items.length && items[k] !== "-" && (items[k] as SelectOption<T>).group === item.group; k++) group.push(row(items[k] as SelectOption<T>));
    out.push(
      <div key={`g${start}`} role="group" aria-labelledby={`${base}-g${start}`}>
        <div id={`${base}-g${start}`} className="menu-label">
          {item.group}
        </div>
        {group}
      </div>,
    );
  }
  return <>{out}</>;
}

/** Scrolls the active row into view: centred when the list opens, the least distance after. */
function useActiveInView(list: React.RefObject<HTMLDivElement | null>, base: string, open: boolean, active: number, centre: React.RefObject<boolean>, deps: unknown[]) {
  useLayoutEffect(() => {
    const box = list.current;
    if (!open || !box || active < 0) return;
    const el = document.getElementById(`${base}-o${active}`);
    if (!el) return;
    if (centre.current) {
      centre.current = false;
      box.scrollTop = Math.max(0, el.offsetTop - box.clientHeight / 2 + el.offsetHeight / 2);
    } else if (el.offsetTop < box.scrollTop) box.scrollTop = el.offsetTop;
    else if (el.offsetTop + el.offsetHeight > box.scrollTop + box.clientHeight) box.scrollTop = el.offsetTop + el.offsetHeight - box.clientHeight;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, active, ...deps]);
}

/** One choice from a list, in Studio's own menu (see the file's comment). */
export function Select<T extends string>(props: SelectProps<T>) {
  const { value, options, onChange, look = "field", size = "md", id, label, placeholder = "Select", disabled, search, searchPlaceholder = "Search", extra, display, icon, chevron = true, placement, panelWidth, className, empty = "No matches", ...rest } = props;
  const base = useId();
  const listId = `${base}-list`;
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(-1);
  const [height, setHeight] = useState<number | undefined>();
  const [name, setName] = useState<string | undefined>();
  const typed = useRef({ text: "", at: 0 });
  const centre = useRef(false);
  const open = anchor !== null;
  const all = optionsOf(options);
  const chosen = all.find((o) => o.value === value);
  const searchable = search ?? all.length > SEARCH_ABOVE;
  const items = rowsFor(options, query, extra);
  const shown = optionsOf(items);

  /** Where the list starts: on the chosen option, else the first one that can be chosen. */
  const startAt = (rows: SelectOption<T>[], q: string) => {
    const at = q.trim() ? -1 : rows.findIndex((o) => o.value === value && !o.disabled);
    return at >= 0 ? at : edge(rows, 1);
  };
  const openList = (seed = "") => {
    const el = trigger.current;
    if (disabled || !el) return;
    setAnchor(el.getBoundingClientRect());
    setQuery(seed);
    setHeight(undefined);
    setName(label ?? el.labels?.[0]?.textContent?.trim() ?? placeholder);
    setActive(startAt(optionsOf(rowsFor(options, seed, extra)), seed));
    centre.current = true;
  };
  const close = (refocus = true) => {
    setAnchor(null);
    setQuery("");
    typed.current.text = "";
    if (refocus) trigger.current?.focus({ preventScroll: true });
  };
  const choose = (o: SelectOption<T>) => {
    if (o.disabled) return;
    close();
    if (o.value !== value) onChange(o.value);
  };
  /** Type-ahead: letters typed within 0.7s add up ("new y" → New York). */
  const ahead = (key: string, rows: SelectOption<T>[], from: number) => {
    const t = typed.current;
    const now = Date.now();
    t.text = now - t.at < 700 ? t.text + key : key;
    t.at = now;
    const at = typeAhead(rows, from, t.text);
    if (at >= 0) setActive(at);
  };

  const onKey = (e: KeyboardEvent, inField: boolean) => {
    if (!open) {
      // Enter and Space click the button, which opens the list.
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        openList();
      } else if (printable(e) && e.key !== " ") {
        e.preventDefault();
        if (searchable) openList(e.key);
        else {
          openList();
          ahead(e.key, all, all.findIndex((o) => o.value === value));
        }
      }
      return;
    }
    switch (e.key) {
      case "ArrowDown":
        setActive(step(shown, active, 1));
        break;
      case "ArrowUp":
        setActive(step(shown, active, -1));
        break;
      case "PageDown":
        setActive(step(shown, active, PAGE));
        break;
      case "PageUp":
        setActive(step(shown, active, -PAGE));
        break;
      case "Home":
        setActive(edge(shown, 1));
        break;
      case "End":
        setActive(edge(shown, -1));
        break;
      case "Enter": {
        const o = shown[active];
        if (o) choose(o);
        else close();
        break;
      }
      case "Tab":
        // From the search field, back to the button; from the button, on to the next control.
        if (inField) {
          e.preventDefault();
          close();
        } else close(false);
        return;
      case " ": {
        if (inField) return;
        if (typed.current.text && Date.now() - typed.current.at < 700) {
          ahead(" ", shown, active);
          break;
        }
        const o = shown[active];
        if (o) choose(o);
        break;
      }
      default:
        if (inField || !printable(e)) return;
        ahead(e.key, shown, active);
    }
    e.preventDefault();
  };

  useActiveInView(list, base, open, active, centre, [query]);
  // A searchable list that opened above its button keeps its height, so the search field does not
  // move away from the button while typing (below the button, it may shrink).
  useEffect(() => {
    if (!open || !searchable) return;
    // After the panel has been placed (the Popover places it once it knows its size).
    const frame = requestAnimationFrame(() => {
      const box = list.current;
      const el = trigger.current;
      if (box && el && box.getBoundingClientRect().top < el.getBoundingClientRect().top) setHeight(box.offsetHeight);
    });
    return () => cancelAnimationFrame(frame);
  }, [open, searchable]);
  useEffect(() => {
    if (open && searchable) field.current?.focus({ preventScroll: true });
  }, [open, searchable]);

  return (
    <>
      <button
        ref={trigger}
        type="button"
        id={id}
        className={cx("select-trigger", look === "inline" ? "select-inline" : "select-field", size === "sm" && "select-sm", !chosen && display === undefined && "unset", className)}
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open && !searchable && active >= 0 ? `${base}-o${active}` : undefined}
        aria-label={label}
        disabled={disabled}
        onClick={() => (open ? close() : openList())}
        onKeyDown={(e) => onKey(e, false)}
        {...dataOf(rest)}
      >
        {icon && <Icon name={icon} size={14} />}
        <span className="select-value">{display ?? chosen?.label ?? placeholder}</span>
        {chevron && <Icon name="chevron-down" size={look === "inline" ? 12 : 14} className="select-chevron" />}
      </button>
      {anchor && (
        <Popover
          anchor={{ x: anchor.left, y: anchor.top, w: anchor.width, h: anchor.height }}
          onClose={(why) => close(why !== "frame")}
          className="menu picker select-menu"
          placement={placement ?? (look === "inline" ? "bottom-end" : "bottom-start")}
          minWidth={Math.max(anchor.width, scaled(panelWidth ?? 180))}
          role="presentation"
          within={trigger}
        >
          {searchable && (
            <div className="select-search">
              <Icon name="search" size={14} />
              <input
                ref={field}
                role="combobox"
                aria-expanded="true"
                aria-controls={listId}
                aria-autocomplete="list"
                aria-activedescendant={active >= 0 ? `${base}-o${active}` : undefined}
                aria-label={searchPlaceholder}
                placeholder={searchPlaceholder}
                value={query}
                autoComplete="off"
                spellCheck={false}
                onChange={(e) => {
                  const q = e.target.value;
                  setQuery(q);
                  setActive(startAt(optionsOf(rowsFor(options, q, extra)), q));
                  centre.current = !q.trim();
                }}
                onKeyDown={(e) => onKey(e, true)}
                data-select-search=""
              />
            </div>
          )}
          <div ref={list} id={listId} role="listbox" aria-label={name} className="select-list" style={height ? { height } : undefined} onMouseDown={(e) => e.preventDefault()}>
            <Rows items={items} active={active} chosen={value || undefined} checks={!!value && all.some((o) => o.value === value)} base={base} onHover={setActive} onChoose={choose} />
            {!shown.length && <div className="select-empty">{empty}</div>}
          </div>
        </Popover>
      )}
    </>
  );
}

export interface ComboboxProps extends DataProps {
  value: string;
  onChange: (value: string) => void;
  /** What the list offers; anything else can be typed. */
  suggestions: readonly (string | SelectOption)[];
  id?: string;
  label?: string;
  placeholder?: string;
  disabled?: boolean;
  /** Classes for the text field ("mono"). */
  className?: string;
}

/**
 * Free text with suggestions in Studio's own list (the model field of the AI settings): typing
 * filters the list, ↓ or the chevron shows all of it, Enter takes the active suggestion and Esc
 * closes the list only. The focus stays in the field.
 */
export function Combobox(props: ComboboxProps) {
  const { value, onChange, suggestions, id, label, placeholder, disabled, className, ...rest } = props;
  const base = useId();
  const listId = `${base}-list`;
  const wrap = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const centre = useRef(false);
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const [filtering, setFiltering] = useState(false);
  const [active, setActive] = useState(-1);
  const open = anchor !== null;
  const options: SelectOption[] = suggestions.map((s) => (typeof s === "string" ? { value: s, label: s } : s));
  const shown = optionsOf(filtering ? filterItems(options, value) : options);

  const show = (filter: boolean, text = value) => {
    const rows = optionsOf(filter ? filterItems(options, text) : options);
    if (!rows.length || !wrap.current) {
      setAnchor(null);
      return;
    }
    setAnchor(wrap.current.getBoundingClientRect());
    setFiltering(filter);
    const at = filter ? -1 : rows.findIndex((o) => o.value === text);
    setActive(at);
    centre.current = at >= 0;
  };
  const close = () => setAnchor(null);
  const choose = (o: SelectOption) => {
    onChange(o.value);
    close();
    input.current?.focus({ preventScroll: true });
  };
  useActiveInView(list, base, open, active, centre, [filtering]);

  return (
    <div ref={wrap} className={cx("combo", disabled && "disabled")}>
      <input
        ref={input}
        id={id}
        className={cx("input", "combo-input", className)}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open && active >= 0 ? `${base}-o${active}` : undefined}
        aria-label={label}
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        autoComplete="off"
        spellCheck={false}
        onChange={(e) => {
          onChange(e.target.value);
          show(true, e.target.value);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            if (!open) show(false);
            else setActive(e.key === "ArrowDown" ? step(shown, active, 1) : step(shown, active, -1));
          } else if (open && (e.key === "PageDown" || e.key === "PageUp")) {
            e.preventDefault();
            setActive(step(shown, active, e.key === "PageDown" ? PAGE : -PAGE));
          } else if (open && e.key === "Enter" && shown[active]) {
            e.preventDefault();
            choose(shown[active]!);
          } else if (e.key === "Tab") close();
        }}
        {...dataOf(rest)}
      />
      <button
        type="button"
        className="combo-toggle"
        tabIndex={-1}
        aria-label={open ? "Hide suggestions" : "Show suggestions"}
        disabled={disabled || !options.length}
        onClick={() => {
          if (open) close();
          else show(false);
          input.current?.focus({ preventScroll: true });
        }}
        data-combo-toggle=""
      >
        <Icon name="chevron-down" size={14} />
      </button>
      {anchor && (
        <Popover anchor={{ x: anchor.left, y: anchor.top, w: anchor.width, h: anchor.height }} onClose={close} className="menu picker select-menu" placement="bottom-start" minWidth={anchor.width} role="presentation" within={wrap}>
          <div ref={list} id={listId} role="listbox" aria-label={label ?? input.current?.labels?.[0]?.textContent?.trim() ?? "Suggestions"} className="select-list" onMouseDown={(e) => e.preventDefault()}>
            <Rows items={shown} active={active} chosen={value} checks={options.some((o) => o.value === value)} base={base} onHover={setActive} onChoose={choose} />
          </div>
        </Popover>
      )}
    </div>
  );
}
