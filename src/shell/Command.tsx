/**
 * ⌘K: find a chat, a site, a page of the site (shown on the canvas), Media, Forms, a settings
 * tab or an action and go there; and the keyboard shortcuts sheet.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { isLocalCore } from "../desktop/desktop";
import { listThreads, searchChats, type ChatSearchHit } from "../ai/threads";
import { activeCloudProject, isCloudMode } from "../lib/cloud";
import { allows } from "../lib/permissions";
import { siteRoutes } from "../lib/routes";
import { SHORTCUTS } from "../lib/shortcuts";
import { store, useStore, type View } from "../lib/store";
import { aiSettingsFor, globalSettingsFor, siteSettingsFor } from "../lib/surfaces";
import { navigate } from "../router";
import { Modal, cx } from "../ui/controls";
import { Icon } from "../ui/Icon";
import { openPublish, publishesToCloud } from "./openPublish";
import { switchSite } from "./site";
import { setUiTheme } from "./uiTheme";

interface Command {
  id: string;
  label: string;
  hint?: string;
  icon: string;
  group: string;
  run: () => void;
  /** Found by searching only; the list without a query stays short. */
  more?: boolean;
}

export function commands(): Command[] {
  const s = store;
  const out: Command[] = [];
  const go = (fn: () => void) => () => {
    s.setUi({ commandOpen: false });
    fn();
  };
  const noCloudSite = isCloudMode() && !activeCloudProject();
  if (!noCloudSite) {
    out.push({ id: "new-chat", label: "New chat", hint: "⌘N", icon: "plus", group: "Actions", run: go(() => navigate("/")) });
    // Going online also sends code and settings, which are not in the queue: it is always offered.
    if (publishesToCloud()) out.push({ id: "publish", label: "Publish this site", hint: "⌘P", icon: "upload", group: "Actions", run: go(openPublish) });
    else if (s.ready && s.changes.length) out.push({ id: "publish", label: `Publish ${s.changes.length} ${s.changes.length === 1 ? "change" : "changes"}`, hint: "⌘P", icon: "upload", group: "Actions", run: go(openPublish) });
    if (s.slug)
      for (const t of listThreads(s.slug).slice(0, 30)) out.push({ id: `chat:${t.id}`, label: t.title, icon: "sparkle", group: "Chats", run: go(() => navigate(`/chat/${encodeURIComponent(t.id)}`)) });
    // A page of the site, on the canvas: beside the open chat, else beside a new one.
    if (s.ready) {
      const open = (view: View) => () => {
        const inChat = /^\/chat\/[^/]+$/.test(location.pathname);
        s.setUi(inChat ? { view } : { view, preview: true });
        if (!/^\/(chat\/[^/]+)?$/.test(location.pathname)) navigate("/");
      };
      siteRoutes(s)
        .slice(0, 60)
        .forEach((r, i) => out.push({ id: `page:${r.key}`, label: r.label, hint: r.path, icon: r.group === "Pages" ? "pages" : "file", group: "Open on the canvas", run: go(open(r.view)), more: i >= 5 }));
    }
    for (const site of s.sites) {
      if (site.slug === s.slug) continue;
      out.push({ id: `site:${site.slug}`, label: `Switch to ${site.name || site.slug}`, hint: site.slug, icon: "globe", group: "Sites", run: go(() => void switchSite(site.slug)) });
    }
  }
  out.push({ id: "sites", label: "All sites", icon: "grid", group: "Go to", run: go(() => navigate("/sites")) });
  if (!noCloudSite) {
    out.push({ id: "media", label: "Media", icon: "media", group: "Go to", run: go(() => navigate("/media")) });
    if (allows(s.user, "forms.read")) out.push({ id: "forms", label: "Forms", icon: "forms", group: "Go to", run: go(() => navigate("/forms")) });
    for (const sec of [...siteSettingsFor(s.user, isLocalCore()), ...aiSettingsFor(s.user), ...globalSettingsFor(s.user, isLocalCore())]) out.push({ id: `settings:${sec.id}`, label: sec.label, hint: "Settings", icon: sec.icon, group: "Settings", run: go(() => navigate(`/settings/${sec.id}`)) });
  }
  out.push({ id: "theme:light", label: "Light theme", icon: "sun", group: "Look", run: go(() => setUiTheme("light")) });
  out.push({ id: "theme:dark", label: "Dark theme", icon: "moon", group: "Look", run: go(() => setUiTheme("dark")) });
  out.push({ id: "theme:system", label: "System theme", icon: "monitor", group: "Look", run: go(() => setUiTheme("system")) });
  out.push({ id: "help", label: "Keyboard shortcuts", hint: "?", icon: "keyboard", group: "Look", run: go(() => s.setUi({ helpOpen: true })) });
  return out;
}

export function CommandPalette() {
  const s = useStore();
  const open = s.ui.commandOpen;
  const [q, setQ] = useState("");
  const [index, setIndex] = useState(0);
  const [chatHits, setChatHits] = useState<ChatSearchHit[]>([]);
  const listRef = useRef<HTMLUListElement>(null);
  const all = useMemo(() => (open ? commands() : []), [open, s.getTick()]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!open || !q.trim()) {
      setChatHits([]);
      return;
    }
    let alive = true;
    const timer = setTimeout(() => {
      void searchChats(q.trim(), s.slug || undefined).then((hits) => {
        if (alive) setChatHits(hits);
      });
    }, 120);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [open, q, s.slug]);
  const query = q.trim().toLowerCase();
  const baseShown = query ? all.filter((c) => `${c.label} ${c.hint ?? ""} ${c.group}`.toLowerCase().includes(query)) : all.filter((c) => !c.more);
  const seenChatIds = new Set(baseShown.filter((c) => c.id.startsWith("chat:")).map((c) => c.id.slice(5)));
  const extraChatCmds: Command[] = query
    ? chatHits
        .filter((h) => !seenChatIds.has(h.id))
        .map((h) => ({
          id: `chat:${h.id}`,
          label: h.title,
          hint: h.snippet ? h.snippet.slice(0, 56) : undefined,
          icon: "sparkle",
          group: "Chats",
          run: () => {
            store.setUi({ commandOpen: false });
            navigate(`/chat/${encodeURIComponent(h.id)}`);
          },
        }))
    : [];
  const shown = [...baseShown, ...extraChatCmds].slice(0, 80);
  useEffect(() => {
    setQ("");
    setIndex(0);
  }, [open]);
  useEffect(() => setIndex(0), [q]);
  useEffect(() => {
    listRef.current?.querySelector(`[data-index="${index}"]`)?.scrollIntoView({ block: "nearest" });
  }, [index]);
  if (!open) return null;
  const close = () => s.setUi({ commandOpen: false });
  let lastGroup = "";
  return (
    <Modal title="Find anything" onClose={close} width={560}>
      <div className="command" data-command>
        <input
          className="input command-input"
          autoFocus
          placeholder="Chats, sites, settings, actions…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          aria-label="Search"
          aria-controls="command-list"
          aria-activedescendant={shown[index] ? `cmd-${index}` : undefined}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setIndex((i) => Math.min(shown.length - 1, i + 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setIndex((i) => Math.max(0, i - 1));
            } else if (e.key === "Enter") {
              e.preventDefault();
              shown[index]?.run();
            }
          }}
        />
        <ul className="command-list" id="command-list" role="listbox" aria-label="Results" ref={listRef}>
          {shown.length === 0 && <li className="muted pad">Nothing matches.</li>}
          {shown.map((c, i) => {
            const head = c.group !== lastGroup ? c.group : null;
            lastGroup = c.group;
            return (
              <li key={c.id} role="presentation">
                {head && <p className="menu-label">{head}</p>}
                <button type="button" role="option" id={`cmd-${i}`} aria-selected={i === index} data-index={i} className={cx("menu-item", i === index && "on")} onMouseEnter={() => setIndex(i)} onClick={c.run}>
                  <Icon name={c.icon} size={16} />
                  <span>{c.label}</span>
                  {c.hint && <kbd>{c.hint}</kbd>}
                </button>
              </li>
            );
          })}
        </ul>
      </div>
    </Modal>
  );
}

export function HelpSheet() {
  const s = useStore();
  if (!s.ui.helpOpen) return null;
  return (
    <Modal title="Keyboard shortcuts" onClose={() => s.setUi({ helpOpen: false })} width={480}>
      <dl className="shortcuts" data-help>
        {SHORTCUTS.map((k) => (
          <div key={k.keys}>
            <dt>
              <kbd>{k.keys}</kbd>
            </dt>
            <dd>{k.what}</dd>
          </div>
        ))}
      </dl>
      <p className="muted small">Ctrl for ⌘ on Windows and Linux.</p>
    </Modal>
  );
}
