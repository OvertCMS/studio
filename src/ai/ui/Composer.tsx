/**
 * The composer, the same on a new chat and in a conversation: one raised card (radius 12, a 1px
 * edge). A row of chips above the text appears only when something is attached (a file, an entry,
 * or a part of the page picked with "Point to ask"), each chip dismissible. The text grows from 28
 * to 200px. Its toolbar has Attach (+) on the left and Send (↵, the site's accent) or Stop on the
 * right. Under the card, a quiet line: the site on the left, the model on the right (or "Connect
 * AI key"). Images dropped or pasted onto it are uploaded to Media and attached.
 */
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { mediaSrc } from "../../lib/api";
import { store, useStore } from "../../lib/store";
import { follow } from "../../router";
import { Popover, SearchBox, cx } from "../../ui/controls";
import { Icon } from "../../ui/Icon";
import { activeConfig, configuredProviders, keysVersion, modelLabel, providerInfo, readSettings, subscribeKeys, writeSettings } from "../keys";
import type { Attachment } from "../types";
import { agentsAvailable } from "../agents";
import { scaled } from "../../ui/scale";

/** The AI provider and model in use, live. */
export function useActiveConfig() {
  useSyncExternalStore(subscribeKeys, keysVersion);
  return activeConfig();
}

type Anchor = { x: number; y: number; w: number; h: number };
function anchorOf(el: HTMLElement): Anchor {
  const r = el.getBoundingClientRect();
  return { x: r.left, y: r.top, w: r.width, h: r.height };
}

const Loading = () => (
  <div className="loading" role="status" aria-label="Loading">
    <span className="spinner" />
  </div>
);

// The model ------------------------------------------------------------------------------------------

/** A quiet, borderless model selector; "Connect AI key" when there is none. */
export function ModelSelect({ onConnect }: { onConnect: () => void }) {
  const cfg = useActiveConfig();
  const [at, setAt] = useState<Anchor | null>(null);
  if (!cfg)
    return (
      <button type="button" className="ghost-pill" onClick={onConnect} data-connect-ai="">
        <Icon name={agentsAvailable() ? "plug" : "key"} size={14} />
        <span>{agentsAvailable() ? "Connect AI" : "Connect AI key"}</span>
      </button>
    );
  const settings = readSettings();
  return (
    <>
      <button type="button" className="ghost-pill" onClick={(e) => setAt(anchorOf(e.currentTarget))} aria-haspopup="dialog" data-model-pill={cfg.provider} data-tip={`${providerInfo(cfg.provider).label} · ${cfg.model}`}>
        <span>{modelLabel(cfg.model)}</span>
        <Icon name="chevron-down" size={12} />
      </button>
      {at && (
        <Popover anchor={at} onClose={() => setAt(null)} className="menu picker" width={scaled(280)} placement="top-end" label="Model">
          <p className="menu-label">Model</p>
          {configuredProviders().map((id) => {
            const model = settings.providers[id]?.model || providerInfo(id).defaultModel;
            const on = id === cfg.provider;
            return (
              <button
                key={id}
                type="button"
                role="menuitemradio"
                aria-checked={on}
                className="menu-item"
                onClick={() => {
                  writeSettings({ active: id });
                  setAt(null);
                }}
                data-model-pick={id}
              >
                <span>{providerInfo(id).label}</span>
                <span className="menu-meta">{modelLabel(model)}</span>
                <span className="menu-check" aria-hidden="true">
                  {on && <Icon name="check" size={16} />}
                </span>
              </button>
            );
          })}
          <div className="menu-sep" />
          <button
            type="button"
            className="menu-item"
            onClick={() => {
              setAt(null);
              onConnect();
            }}
          >
            <Icon name={agentsAvailable() ? "plug" : "key"} size={16} />
            <span>{agentsAvailable() ? "Connect another AI" : "Connect another key"}</span>
          </button>
          <a className="menu-item" href="/settings/ai" onClick={follow}>
            <Icon name="settings" size={16} />
            <span>AI settings</span>
          </a>
        </Popover>
      )}
    </>
  );
}

// Attach ---------------------------------------------------------------------------------------------

/** Upload images to Media, or name a page, an entry, a component or a file of the site. */
function AttachButton({ site, onPick, onFiles, canUpload }: { site: string; onPick: (a: Attachment) => void; onFiles: (files: File[]) => void; canUpload: boolean }) {
  const s = useStore();
  const [at, setAt] = useState<Anchor | null>(null);
  const [q, setQ] = useState("");
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (at && (s.slug !== site || !s.ready)) void store.openSite(site);
  }, [at, site, s.slug, s.ready]);
  const ready = s.ready && s.slug === site;
  const items: (Attachment & { group: string })[] = [];
  if (at && ready) {
    for (const pt of s.schema.postTypes) {
      const list = pt.kind === "singleton" ? [s.singleton(pt.slug)].filter(Boolean) : s.list(pt.slug).slice(0, 60);
      for (const e of list) items.push({ kind: "entry", id: e!.id, label: s.label(e!), group: pt.kind === "singleton" ? "Site" : pt.pluralName });
    }
    for (const c of s.schema.components) items.push({ kind: "component", id: c.slug, label: c.label, group: "Sections" });
    for (const a of s.assets.slice(0, 60)) items.push({ kind: "media", id: a.id, label: a.filename, group: "Media" });
  }
  const shown = items.filter((i) => !q || i.label.toLowerCase().includes(q.toLowerCase())).slice(0, 80);
  const groups = [...new Set(shown.map((i) => i.group))];
  return (
    <>
      <button type="button" className="composer-icon" data-tip="Attach" aria-label="Attach" aria-haspopup="dialog" onClick={(e) => setAt(anchorOf(e.currentTarget))} data-attach="">
        <Icon name="plus" size={16} />
      </button>
      <input
        ref={input}
        type="file"
        accept="image/*"
        multiple
        hidden
        onChange={(e) => {
          const files = [...(e.target.files ?? [])];
          e.target.value = "";
          if (files.length) onFiles(files);
        }}
        data-attach-file=""
      />
      {at && (
        <Popover anchor={at} onClose={() => setAt(null)} className="menu attach-pop" placement="top-start" width={scaled(300)} label="Attach">
          {canUpload && (
            <>
              <button
                type="button"
                className="menu-item"
                onClick={() => {
                  setAt(null);
                  input.current?.click();
                }}
                data-attach-upload=""
              >
                <Icon name="paperclip" size={14} />
                <span>Upload images</span>
              </button>
              <div className="menu-sep" />
            </>
          )}
          <div className="attach-search">
            <SearchBox value={q} onChange={setQ} placeholder="Find a page, entry or file" autoFocus />
          </div>
          {!ready ? (
            <Loading />
          ) : (
            <div className="attach-list">
              {groups.map((g) => (
                <div key={g}>
                  <p className="menu-label">{g}</p>
                  {shown
                    .filter((i) => i.group === g)
                    .map((i) => (
                      <button
                        key={`${i.kind}:${i.id}`}
                        type="button"
                        className="menu-item"
                        onClick={() => {
                          onPick({ kind: i.kind, id: i.id, label: i.label });
                          setAt(null);
                        }}
                        data-attach-item={i.id}
                      >
                        <Icon name={i.kind === "media" ? "image" : i.kind === "component" ? "component" : "file"} size={14} />
                        <span>{i.label}</span>
                      </button>
                    ))}
                </div>
              ))}
              {!shown.length && <p className="menu-label">Nothing found</p>}
            </div>
          )}
        </Popover>
      )}
    </>
  );
}

// The composer ---------------------------------------------------------------------------------------

const chipIcon = (a: Attachment) => (a.kind === "media" ? "image" : a.kind === "component" ? "component" : a.kind === "block" ? "cursor" : a.kind === "element" ? "crosshair" : "file");
const sameAttachment = (a: Attachment, b: Attachment) => a.kind === b.kind && a.id === b.id && a.path === b.path;

/** Adds `a` to `list` unless it is there already. */
export function withAttachment(list: Attachment[], a: Attachment): Attachment[] {
  return list.some((x) => sameAttachment(x, a)) ? list : [...list, a];
}

export function Composer({
  site,
  value,
  onChange,
  onSend,
  onStop,
  running = false,
  attachments,
  onAttachments,
  onConnect,
  placeholder = "Describe a change, a new page, or a section…",
  autoFocus,
  textareaRef,
  onIntent,
  children,
}: {
  site: string | null;
  value: string;
  onChange: (v: string) => void;
  onSend: () => void;
  onStop?: () => void;
  running?: boolean;
  attachments: Attachment[];
  onAttachments: (fn: (list: Attachment[]) => Attachment[]) => void;
  /** Opens the key setup. */
  onConnect: () => void;
  placeholder?: string;
  autoFocus?: boolean;
  textareaRef?: React.RefObject<HTMLTextAreaElement | null>;
  /** The person started writing (the chat's code can load ahead of Send). */
  onIntent?: () => void;
  children?: ReactNode;
}) {
  const s = useStore();
  const own = useRef<HTMLTextAreaElement>(null);
  const ref = textareaRef ?? own;
  const [uploading, setUploading] = useState<string[]>([]);
  const [drag, setDrag] = useState(false);
  const depth = useRef(0);
  const canUpload = Boolean(site && s.slug === site && s.ready && s.can("media:upload"));
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.max(28, Math.min(el.scrollHeight, 200))}px`;
  }, [value, ref]);

  /** Uploads images to the site's Media and attaches each as it lands. */
  const upload = async (files: File[]) => {
    const images = files.filter((f) => f.type.startsWith("image/"));
    if (!images.length) {
      s.toast("Only images can be attached here.", "info");
      return;
    }
    if (!canUpload) {
      s.toast("This account cannot upload files to this site.", "error");
      return;
    }
    for (const f of images) {
      setUploading((u) => [...u, f.name]);
      try {
        const asset = await store.upload(f);
        onAttachments((list) => withAttachment(list, { kind: "media", id: asset.id, label: asset.filename }));
      } catch (err) {
        s.toast(`${f.name}: ${err instanceof Error ? err.message : "not uploaded"}`, "error");
      } finally {
        setUploading((u) => {
          const i = u.indexOf(f.name);
          return i < 0 ? u : [...u.slice(0, i), ...u.slice(i + 1)];
        });
      }
    }
    ref.current?.focus();
  };
  const hasFiles = (e: React.DragEvent) => [...e.dataTransfer.types].includes("Files");

  return (
    <div className="composer-wrap">
      <div
        className={cx("composer", drag && "dragging")}
        data-composer=""
        onDragEnter={(e) => {
          if (!hasFiles(e)) return;
          e.preventDefault();
          depth.current++;
          setDrag(true);
        }}
        onDragOver={(e) => {
          if (!hasFiles(e)) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "copy";
        }}
        onDragLeave={(e) => {
          if (!hasFiles(e)) return;
          depth.current = Math.max(0, depth.current - 1);
          if (!depth.current) setDrag(false);
        }}
        onDrop={(e) => {
          if (!hasFiles(e)) return;
          e.preventDefault();
          depth.current = 0;
          setDrag(false);
          void upload([...e.dataTransfer.files]);
        }}
      >
        {(attachments.length > 0 || uploading.length > 0) && (
          <div className="composer-chips">
            {attachments.map((a) => {
              // An image from Media shows itself; everything else is a chip with its name.
              const image = a.kind === "media" && s.slug === site && s.assets.some((x) => x.id === a.id && x.kind === "image");
              return (
                <span key={`${a.kind}:${a.id}:${a.path ?? ""}`} className={cx("ctx-chip", image && "ctx-thumb")} data-tip={image ? a.label : undefined} data-attached={a.path ? `${a.id}:${a.path}` : a.id} data-attached-kind={a.kind}>
                  {image ? <img src={mediaSrc(a.id)} alt="" /> : <Icon name={chipIcon(a)} size={12} />}
                  <span className={cx(image && "sr-only")}>{a.label}</span>
                  <button type="button" aria-label={`Remove ${a.label}`} onClick={() => onAttachments((list) => list.filter((x) => !sameAttachment(x, a)))}>
                    <Icon name="x" size={11} />
                  </button>
                </span>
              );
            })}
            {uploading.map((name, i) => (
              <span key={`up:${name}:${i}`} className="ctx-chip uploading" data-uploading="">
                <span className="spinner" />
                <span>{name}</span>
              </span>
            ))}
          </div>
        )}
        <textarea
          ref={ref}
          className="composer-input"
          rows={1}
          value={value}
          placeholder={placeholder}
          aria-label="Message"
          autoFocus={autoFocus}
          onFocus={onIntent}
          onChange={(e) => {
            onChange(e.target.value);
            onIntent?.();
          }}
          onPaste={(e) => {
            const files = [...e.clipboardData.files].filter((f) => f.type.startsWith("image/"));
            if (!files.length) return;
            e.preventDefault();
            void upload(files);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              if (!running) onSend();
            }
          }}
          data-prompt=""
        />
        <div className="composer-bar">
          <div className="composer-left">
            {site && <AttachButton site={site} onPick={(a) => onAttachments((list) => withAttachment(list, a))} onFiles={(f) => void upload(f)} canUpload={canUpload} />}
            {children}
          </div>
          <div className="composer-right">
            {running ? (
              <button type="button" className="send-btn stop" onClick={onStop} data-tip="Stop" aria-label="Stop" data-stop="">
                <Icon name="stop" size={14} />
              </button>
            ) : (
              <button type="button" className="send-btn" onClick={onSend} disabled={!value.trim() || uploading.length > 0} data-tip="Send" data-tip-kbd="↵" aria-label="Send" data-send="">
                <Icon name="return" size={16} />
              </button>
            )}
          </div>
        </div>
        {drag && (
          <div className="composer-drop" aria-hidden="true">
            <Icon name="image" size={16} />
            <span>Drop images to attach</span>
          </div>
        )}
      </div>
      <div className="composer-foot">
        {site && (
          <span className="composer-site" data-tip={s.site?.baseUrl || undefined}>
            <Icon name="globe" size={14} />
            <span>{(s.slug === site && s.site?.name) || site}</span>
          </span>
        )}
        <span className="composer-foot-fill" />
        <ModelSelect onConnect={onConnect} />
      </div>
    </div>
  );
}
