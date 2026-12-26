/**
 * Pieces of the active site's media (pages/MediaPage.tsx lays out the library): multi-file upload
 * with progress, thumbnails, where a file is used, and the picker other screens open to choose a
 * file.
 */
import { useState } from "react";
import { mediaSrc } from "../lib/api";
import { references } from "../lib/refs";
import { store, useStore } from "../lib/store";
import type { MediaAsset } from "../lib/types";
import { navigate } from "../router";
import { Button, Empty, Modal, NoMatch, SearchBox } from "../ui/controls";
import { Icon } from "../ui/Icon";

export const size = (n: number) => (n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
export const ACCEPT = "image/jpeg,image/png,image/webp,image/avif,image/gif,image/svg+xml,video/mp4,video/webm,audio/mpeg,audio/mp4,audio/ogg,audio/wav,application/pdf";

export async function uploadAll(files: FileList | File[]) {
  const list = [...files];
  if (list.length === 0) return;
  let ok = 0;
  await Promise.all(
    list.map(async (file) => {
      try {
        await store.upload(file);
        ok++;
      } catch (err) {
        store.toast(`${file.name}: ${err instanceof Error ? err.message : "upload failed"}`, "error");
      }
    }),
  );
  if (ok) store.toast(ok === 1 ? "Uploaded." : `${ok} files uploaded.`, "success");
}

/** A file at thumbnail size: the image or the video's first frame, else a glyph. */
export function Thumb({ a }: { a: MediaAsset }) {
  if (a.kind === "image") return <img src={mediaSrc(a.id)} alt={a.defaultAlt ?? ""} loading="lazy" />;
  if (a.kind === "video") return <video src={mediaSrc(a.id)} muted preload="metadata" />;
  return (
    <span className="media-file-glyph">
      <Icon name={a.kind === "audio" ? "play" : "file"} size={20} />
    </span>
  );
}

/** The entries that use a file. */
export function usedBy(id: string) {
  return [...store.entries.values()].filter((e) => !e.removed && references(e.data, id));
}

/** Files being uploaded, with their progress. */
export function Uploads() {
  const s = useStore();
  const uploads = [...s.uploads.values()];
  if (!uploads.length) return null;
  return (
    <ul className="uploads" aria-label="Uploading">
      {uploads.map((u, i) => (
        <li key={`${u.name}-${i}`}>
          <span>{u.name}</span>
          <progress max={1} value={u.progress} aria-label={`Uploading ${u.name}`} />
        </li>
      ))}
    </ul>
  );
}

const NOUN: Record<string, string> = { image: "an image", video: "a video", audio: "an audio file", file: "a file" };
const PLURAL: Record<string, string> = { image: "images", video: "videos", audio: "audio files" };

/** Choose a file of the active site's media (a sharing image, say). */
export function MediaLibrary({ kind, onPick, onClose }: { kind: string; onPick: (a: MediaAsset) => void; onClose: () => void }) {
  const s = useStore();
  const [q, setQ] = useState("");
  const all = s.assets.filter((a) => kind === "file" || a.kind === kind);
  const list = all.filter((a) => (a.filename + (a.defaultAlt ?? "")).toLowerCase().includes(q.trim().toLowerCase()));
  return (
    <Modal title={`Choose ${NOUN[kind] ?? "a file"}`} onClose={onClose} width={720}>
      {all.length > 0 && <SearchBox value={q} onChange={setQ} placeholder="Search media" autoFocus />}
      {all.length === 0 ? (
        <Empty
          icon="media"
          title={`No ${PLURAL[kind] ?? "files"} yet`}
          action={
            <Button kind="primary" onClick={() => navigate("/media")}>
              Open Media
            </Button>
          }
        >
          Upload one in Media, then choose it here.
        </Empty>
      ) : list.length === 0 ? (
        <NoMatch title="No media matches" onClear={() => setQ("")} />
      ) : (
        <ul className="library">
          {list.map((a) => (
            <li key={a.id}>
              <button type="button" onClick={() => onPick(a)}>
                <Thumb a={a} />
                <span data-tip={a.filename} data-tip-overflow="">{a.filename}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}
