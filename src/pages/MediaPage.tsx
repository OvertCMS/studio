/**
 * Media (`/media`): the active site's files. A top bar (Media, search, Upload), files dropped
 * anywhere on the page, and a grid of thumbnails that keep their proportions, each with its name
 * and size. On hover or focus a file offers Use in chat (the last chat, or a new one, with the
 * file attached), Copy URL and Inspect: a larger preview (click it to set the focal point, what crops
 * keep in view), where it is used, alt text, caption, title and credit; Replace and Delete are in
 * its … menu (a file still in use says where; Delete anyway removes it from there). Import from URL
 * has the server fetch a public file. Every action shows only to accounts that may take it.
 */
import { useEffect, useRef, useState } from "react";
import { lastChat, queueAttachment } from "../ai/pending";
import { listThreads } from "../ai/threads";
import { ApiError, mediaHref, mediaSrc } from "../lib/api";
import { store, useStore } from "../lib/store";
import type { MediaAsset } from "../lib/types";
import { ACCEPT, Thumb, Uploads, size, uploadAll, usedBy } from "../panels/MediaPanels";
import { navigate } from "../router";
import { Button, Empty, FieldShell, MenuButton, Modal, NoMatch, SearchBox, cx, type MenuItem } from "../ui/controls";
import { Icon } from "../ui/Icon";
import "../styles/pages.css";

/** "1600×900, 240 KB", "0:42, 3.1 MB", "PDF, 88 KB". */
function assetFacts(a: MediaAsset): string {
  const dims = a.width && a.height ? `${a.width}×${a.height}` : a.durationMs ? `${Math.floor(a.durationMs / 60000)}:${String(Math.round((a.durationMs % 60000) / 1000)).padStart(2, "0")}` : (a.mimeType.split("/")[1] ?? a.kind).toUpperCase();
  return `${dims}, ${size(a.byteSize)}`;
}

/** Opens the site's last chat (or a new one) with the file attached to its composer. */
export function openInChat(a: MediaAsset) {
  const site = store.slug;
  if (!site) return;
  queueAttachment(site, { kind: "media", id: a.id, label: a.filename });
  const last = lastChat(site);
  const open = last && listThreads(site).some((t) => t.id === last);
  navigate(open ? `/chat/${encodeURIComponent(last)}` : "/");
}

function copyUrl(a: MediaAsset) {
  void navigator.clipboard?.writeText(mediaHref(a.id)).then(
    () => store.toast("Link copied.", "success"),
    () => store.toast("Could not copy the link.", "error"),
  );
}

function MediaCard({ a, onInspect }: { a: MediaAsset; onInspect: () => void }) {
  return (
    <li className="media-card" data-asset={a.filename}>
      <div className="media-thumb">
        <button type="button" className="media-open" onClick={onInspect} aria-label={`Inspect ${a.filename}`} data-asset-open={a.id}>
          <Thumb a={a} />
        </button>
        {a.kind === "image" && !a.defaultAlt && <span className="media-flag">No alt text</span>}
        <div className="media-actions">
          <button type="button" className="media-action" onClick={() => openInChat(a)} data-tip="Use in chat" aria-label={`Use ${a.filename} in chat`} data-asset-use={a.id}>
            <Icon name="sparkle" size={14} />
            <span>Use in chat</span>
          </button>
          <button type="button" className="media-action icon" onClick={() => copyUrl(a)} data-tip="Copy URL" aria-label={`Copy the URL of ${a.filename}`} data-asset-copy={a.id}>
            <Icon name="link" size={14} />
          </button>
          <button type="button" className="media-action icon" onClick={onInspect} data-tip="Inspect" aria-label={`Inspect ${a.filename}`} data-asset-inspect={a.id}>
            <Icon name="more" size={14} />
          </button>
        </div>
      </div>
      <div className="media-meta">
        <span className="media-name" data-tip={a.filename} data-tip-overflow="">
          {a.filename}
        </span>
        <span className="media-facts num">{assetFacts(a)}</span>
      </div>
    </li>
  );
}

type Focal = { x: number; y: number } | null;
const sameFocal = (a: Focal | undefined, b: Focal | undefined) => (a ?? null) === (b ?? null) || (!!a && !!b && Math.abs(a.x - b.x) < 0.001 && Math.abs(a.y - b.y) < 0.001);
const pct = (n: number) => `${Math.round(n * 100)}%`;

/** What still uses a file, as the server lists it. */
type InUse = { entryId: string }[];

/**
 * A file up close: a large preview (a click on an image sets its focal point), where it is used,
 * alt text, caption, title and credit, Replace and Delete.
 */
function MediaInspect({ a, onClose }: { a: MediaAsset; onClose: () => void }) {
  const s = useStore();
  const [alt, setAlt] = useState(a.defaultAlt ?? "");
  const [caption, setCaption] = useState(a.defaultCaption ?? "");
  const [title, setTitle] = useState(a.defaultTitle ?? "");
  const [credit, setCredit] = useState(a.credit ?? "");
  const [focal, setFocal] = useState<Focal>(a.focalPoint ?? null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [inUse, setInUse] = useState<InUse | null>(null);
  const replaceRef = useRef<HTMLInputElement>(null);
  const used = usedBy(a.id);
  const editable = s.can("media:upload");
  const dirty = alt.trim() !== (a.defaultAlt ?? "") || caption.trim() !== (a.defaultCaption ?? "") || title.trim() !== (a.defaultTitle ?? "") || credit.trim() !== (a.credit ?? "") || !sameFocal(focal, a.focalPoint);
  const save = async () => {
    setBusy(true);
    try {
      await s.updateAsset(a.id, { alt: alt.trim(), caption: caption.trim(), title: title.trim(), credit: credit.trim(), ...(sameFocal(focal, a.focalPoint) ? {} : { focalPoint: focal }) });
      s.toast("Saved.", "success");
    } catch (err) {
      s.toast(err instanceof Error ? err.message : "Could not save.", "error");
    } finally {
      setBusy(false);
    }
  };
  const remove = async (force: boolean) => {
    setBusy(true);
    try {
      await s.removeAsset(a.id, force);
      onClose();
      s.toast("Deleted.", "success");
    } catch (err) {
      if (err instanceof ApiError && err.code === "media_in_use") setInUse((err.details?.referencedBy as InUse | undefined) ?? []);
      else if (!(err instanceof ApiError && err.cancelled)) s.toast(err instanceof Error ? err.message : "Could not delete.", "error");
    } finally {
      setBusy(false);
    }
  };
  const pickFocal = (e: React.MouseEvent<HTMLImageElement>) => {
    if (!editable) return;
    const r = e.currentTarget.getBoundingClientRect();
    const clamp = (n: number) => Math.min(1, Math.max(0, Math.round(n * 1000) / 1000));
    setFocal({ x: clamp((e.clientX - r.left) / r.width), y: clamp((e.clientY - r.top) / r.height) });
  };
  if (confirm) {
    const where = inUse ? [...new Map(inUse.map((r) => [r.entryId, r])).values()] : null;
    return (
      <Modal
        title={inUse ? `${a.filename} is still in use` : `Delete ${a.filename}?`}
        onClose={() => {
          setConfirm(false);
          setInUse(null);
        }}
        width={440}
        footer={
          <>
            <Button
              kind="ghost"
              onClick={() => {
                setConfirm(false);
                setInUse(null);
              }}
            >
              Cancel
            </Button>
            {inUse ? (
              <Button kind="danger" disabled={busy} onClick={() => void remove(true)} data-asset-delete-force="">
                Delete anyway
              </Button>
            ) : (
              <Button kind="danger" disabled={busy} onClick={() => void remove(false)} data-asset-delete-confirm="">
                Delete for good
              </Button>
            )}
          </>
        }
      >
        {where ? (
          <div data-asset-in-use={where.length}>
            <p>If you delete it, these show nothing in its place. This cannot be undone.</p>
            <ul className="used-in">
              {where.slice(0, 8).map((r) => {
                const e = s.get(r.entryId);
                return (
                  <li key={r.entryId}>
                    {e ? s.label(e) : "Something you cannot open"} <small>{e ? s.postType(e.postType)?.singularName : ""}</small>
                  </li>
                );
              })}
              {where.length > 8 && <li className="muted">and {where.length - 8} more</li>}
            </ul>
          </div>
        ) : used.length > 0 ? (
          <p className="warn-text" data-asset-delete-warning="">
            <Icon name="warning" size={14} /> Used in {used.length} {used.length === 1 ? "place" : "places"}: {used.slice(0, 3).map((e) => s.label(e)).join(", ")}
            {used.length > 3 ? ` and ${used.length - 3} more` : ""}. {used.length === 1 ? "It" : "They"} will show nothing in its place.
          </p>
        ) : (
          <p>It is not used anywhere.</p>
        )}
        {!where && <p className="muted">This cannot be undone.</p>}
      </Modal>
    );
  }
  const more: MenuItem[] = [];
  if (editable) more.push({ label: "Replace file", icon: "upload", onSelect: () => replaceRef.current?.click(), data: { "data-asset-replace": "" } });
  if (s.can("media:delete")) more.push({ label: "Delete", icon: "trash", danger: true, onSelect: () => setConfirm(true), data: { "data-asset-delete": "" } });
  return (
    <Modal
      title={a.filename}
      onClose={onClose}
      width={800}
      footer={
        <>
          {more.length > 0 && <MenuButton items={more} title="More actions" size="md" placement="bottom-start" />}
          <span className="modal-foot-fill" />
          <Button kind="ghost" onClick={() => openInChat(a)} icon="sparkle" data-asset-use-inspect="">
            Use in chat
          </Button>
          {editable && (
            <Button kind="primary" disabled={busy || !dirty} onClick={() => void save()} data-asset-save="">
              {busy ? "Saving…" : "Save"}
            </Button>
          )}
        </>
      }
    >
      <div className="inspect" data-asset-inspector={a.id}>
        <div className="inspect-col">
          <div className="inspect-preview">
            {a.kind === "video" ? (
              <video src={mediaSrc(a.id)} controls muted />
            ) : a.kind === "audio" ? (
              <audio src={mediaSrc(a.id)} controls />
            ) : a.kind === "image" ? (
              <span className={cx("focal-frame", editable && "editable")}>
                <img src={mediaSrc(a.id)} alt={a.defaultAlt ?? ""} onClick={pickFocal} data-focal-pick="" />
                {focal && <span className="focal-dot" style={{ left: pct(focal.x), top: pct(focal.y) }} aria-hidden="true" />}
              </span>
            ) : (
              <Icon name="file" size={28} />
            )}
          </div>
          {a.kind === "image" && (
            <p className="focal-line" data-focal={focal ? `${focal.x},${focal.y}` : "none"}>
              <Icon name="focus-point" size={14} />
              <span>{focal ? `Focal point ${pct(focal.x)} across, ${pct(focal.y)} down` : editable ? "Click the image to choose what crops keep in view" : "No focal point"}</span>
              {focal && editable && (
                <Button kind="outline" onClick={() => setFocal(null)} data-focal-clear="">
                  Clear
                </Button>
              )}
            </p>
          )}
        </div>
        <div className="inspect-side">
          <p className="inspect-facts num">
            <span>{assetFacts(a)}</span>
            <span data-asset-usage={used.length}>{used.length === 0 ? "Not used" : `Used in ${used.length} ${used.length === 1 ? "place" : "places"}`}</span>
          </p>
          <fieldset className="fset fields" disabled={!editable}>
            {a.kind === "image" && (
              <FieldShell label="Alt text" htmlFor="asset-alt" help="Describes the image for people who cannot see it.">
                <textarea id="asset-alt" className="input textarea" rows={3} value={alt} onChange={(e) => setAlt(e.target.value)} maxLength={300} data-asset-alt="" />
              </FieldShell>
            )}
            <FieldShell label="Caption" htmlFor="asset-caption">
              <textarea id="asset-caption" className="input textarea" rows={2} value={caption} onChange={(e) => setCaption(e.target.value)} maxLength={500} data-asset-caption="" />
            </FieldShell>
            <FieldShell label="Title" htmlFor="asset-title" className="w-half">
              <input id="asset-title" className="input" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} data-asset-title="" />
            </FieldShell>
            <FieldShell label="Credit" htmlFor="asset-credit" className="w-half" help="Who made it. Shown where the site credits images.">
              <input id="asset-credit" className="input" value={credit} onChange={(e) => setCredit(e.target.value)} maxLength={200} placeholder="Photo: Ana Ruiz" data-asset-credit="" />
            </FieldShell>
          </fieldset>
          {used.length > 0 && (
            <ul className="used-in" aria-label="Used in">
              {used.slice(0, 6).map((e) => (
                <li key={e.id}>
                  {s.label(e)} <small>{s.postType(e.postType)?.singularName}</small>
                </li>
              ))}
              {used.length > 6 && <li className="muted">and {used.length - 6} more</li>}
            </ul>
          )}
        </div>
      </div>
      <input
        ref={replaceRef}
        type="file"
        hidden
        accept={a.mimeType.split("/")[0] ? `${a.mimeType.split("/")[0]}/*` : ACCEPT}
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (!file) return;
          void s.replaceAsset(a.id, file).then(
            (next) => {
              s.setUi({ asset: next.id });
              s.toast(used.length ? `Replaced in ${used.length} ${used.length === 1 ? "place" : "places"}. Publish to update the site.` : "Uploaded the new file.", "success");
            },
            (err: unknown) => s.toast(err instanceof Error ? err.message : "Could not replace it.", "error"),
          );
        }}
      />
    </Modal>
  );
}

/** Import from URL: the server fetches a public file into Media (it refuses private addresses). */
function ImportFromUrl() {
  const s = useStore();
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const close = () => {
    setOpen(false);
    setError(null);
  };
  const valid = /^https?:\/\/\S+\.\S+/.test(url.trim());
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const asset = await s.importAsset(url.trim());
      setOpen(false);
      setUrl("");
      s.toast(`Imported ${asset.filename}.`, "success");
    } catch (err) {
      if (!(err instanceof ApiError && err.cancelled)) setError(err instanceof Error ? err.message : "Could not import it.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Button kind="outline" icon="link" onClick={() => setOpen(true)} aria-haspopup="dialog" data-import-url="">
        Import from URL
      </Button>
      {open && (
        <Modal
          title="Import from URL"
          onClose={close}
          width={440}
          footer={
            <>
              <Button kind="ghost" onClick={close}>
                Cancel
              </Button>
              <Button type="submit" form="import-url-form" kind="primary" disabled={busy || !valid} data-import-url-go="">
                {busy ? "Importing…" : "Import"}
              </Button>
            </>
          }
        >
          <form
            id="import-url-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (valid && !busy) void submit();
            }}
          >
            <FieldShell label="Address of a public image, video, audio file or PDF" htmlFor="import-url" error={error ?? undefined}>
              <input id="import-url" className="input" type="url" value={url} autoFocus placeholder="https://example.com/photo.jpg" onChange={(e) => setUrl(e.target.value)} data-import-url-input="" />
            </FieldShell>
          </form>
        </Modal>
      )}
    </>
  );
}

export default function MediaPage() {
  const s = useStore();
  const input = useRef<HTMLInputElement>(null);
  const [q, setQ] = useState("");
  const [over, setOver] = useState(false);
  const depth = useRef(0);
  const canUpload = s.can("media:upload");
  const inspecting = s.assets.find((a) => a.id === s.ui.asset);
  // Leaving Media closes what was inspected.
  useEffect(() => () => store.setUi({ asset: null }), []);
  if (s.loadError && !s.ready)
    return (
      <div className="media-page" data-page="media">
        <header className="page-bar media-bar" data-tauri-drag-region="deep">
          <h1>Media</h1>
        </header>
        <div className="page-center">
          <Empty
            icon="warning"
            title="The site could not be opened"
            action={
              <Button kind="outline" onClick={() => void store.load()}>
                Try again
              </Button>
            }
          >
            {s.loadError}
          </Empty>
        </div>
      </div>
    );
  const query = q.trim().toLowerCase();
  const list = s.assets.filter((a) => !query || `${a.filename} ${a.defaultAlt ?? ""} ${a.defaultCaption ?? ""}`.toLowerCase().includes(query));
  const n = s.assets.length;
  const pick = () => input.current?.click();
  const files = (e: React.DragEvent) => canUpload && e.dataTransfer.types.includes("Files");
  return (
    <div
      className={cx("media-page", over && "over")}
      data-page="media"
      onDragEnter={(e) => {
        if (!files(e)) return;
        e.preventDefault();
        depth.current++;
        setOver(true);
      }}
      onDragOver={(e) => {
        if (files(e)) e.preventDefault();
      }}
      onDragLeave={() => {
        depth.current = Math.max(0, depth.current - 1);
        if (depth.current === 0) setOver(false);
      }}
      onDrop={(e) => {
        if (!canUpload) return;
        e.preventDefault();
        depth.current = 0;
        setOver(false);
        if (e.dataTransfer.files.length) void uploadAll(e.dataTransfer.files);
      }}
    >
      <header className="page-bar media-bar" data-tauri-drag-region="deep">
        <h1>Media</h1>
        {s.ready && n > 0 && <span className="page-bar-meta num">{n === 1 ? "1 file" : `${n} files`}</span>}
        <span className="page-bar-fill" />
        <Uploads />
        {n > 0 && (
          <div className="media-search">
            <SearchBox value={q} onChange={setQ} placeholder="Search media" />
          </div>
        )}
        {canUpload && <ImportFromUrl />}
        {canUpload && n > 0 && (
          <Button kind="primary" icon="upload" onClick={pick} data-upload="">
            Upload
          </Button>
        )}
        <input
          ref={input}
          type="file"
          multiple
          hidden
          accept={ACCEPT}
          onChange={(e) => {
            if (e.target.files) void uploadAll(e.target.files);
            e.target.value = "";
          }}
          data-upload-input=""
        />
      </header>
      <div className="media-scroll">
        {!s.ready ? (
          <ul className="media-grid" aria-label="Loading media" aria-busy="true">
            {Array.from({ length: 8 }, (_, i) => (
              <li key={i} className="media-card skeleton">
                <div className="media-thumb" />
                <div className="media-meta">
                  <span className="skeleton-line" />
                  <span className="skeleton-line short" />
                </div>
              </li>
            ))}
          </ul>
        ) : n === 0 ? (
          <div className="media-empty">
            <Empty
              icon="media"
              title="No media yet"
              action={
                canUpload ? (
                  <Button kind="primary" icon="upload" onClick={pick} data-upload="">
                    Upload files
                  </Button>
                ) : undefined
              }
            >
              {canUpload ? "Images, video, audio and PDFs for your site. You can also drop them here." : undefined}
            </Empty>
          </div>
        ) : list.length === 0 ? (
          <div className="media-empty">
            <NoMatch title="No media matches" onClear={() => setQ("")} />
          </div>
        ) : (
          <ul className="media-grid" aria-label="Media">
            {list.map((a) => (
              <MediaCard key={a.id} a={a} onInspect={() => s.setUi({ asset: a.id })} />
            ))}
          </ul>
        )}
      </div>
      {over && (
        <div className="drop-veil" data-drop-veil="">
          <Icon name="upload" size={22} />
          <p>Drop to upload</p>
        </div>
      )}
      {inspecting && <MediaInspect key={inspecting.id} a={inspecting} onClose={() => s.setUi({ asset: null })} />}
    </div>
  );
}
