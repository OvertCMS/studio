/**
 * The workspace: one place for a new chat (`/`) and a chat (`/chat/:id`). A new chat is a calm
 * centred greeting, the composer, and three or four starts drawn from the site's own schema
 * (shown once the schema is known, in space kept for them, so they never jump). Sending, or
 * opening the preview, moves into the split: the conversation (ChatPane.tsx) beside the site's
 * live canvas (PreviewBrowser.tsx). That code loads once the person starts writing, so
 * the move is immediate. With no AI key, Send opens the key setup and the prompt runs once a key
 * is saved.
 */
import { isDesktop } from "../../desktop/desktop";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { useStore } from "../../lib/store";
import { navigate } from "../../router";
import { openPublish } from "../../shell/openPublish";
import { Icon } from "../../ui/Icon";
import { clearDraft, createDraftSaver, loadDraft, type DraftSaver } from "../drafts";
import { activeConfig } from "../keys";
import { setPending, takeAttachments } from "../pending";
import { newThread, saveThread } from "../threads";
import type { Attachment } from "../types";
import { Composer } from "./Composer";
import "../../styles/chat.css";

const KeySetupModal = lazy(() => import("./KeySetupModal").then((m) => ({ default: m.KeySetupModal })));
const loadSplit = () => import("./ChatPane");
const ChatSplit = lazy(() => loadSplit().then((m) => ({ default: m.ChatSplit })));

const Spinner = () => (
  <div className="loading" role="status" aria-label="Loading">
    <span className="spinner" />
  </div>
);

/** Starts a thread for `prompt` and opens it; the thread's page runs the prompt. */
export function startChat(site: string, prompt: string, attachments: Attachment[]) {
  const t = newThread(site);
  saveThread(t);
  setPending({ thread: t.id, text: prompt.trim(), attachments });
  navigate(`/chat/${encodeURIComponent(t.id)}`);
}

function NewChat() {
  const s = useStore();
  const site = s.slug;
  const [text, setText] = useState(() => (site ? loadDraft(site, "new").text : ""));
  // Media's "Use in chat" may have handed this composer a file.
  const [attachments, setAttachments] = useState<Attachment[]>(() => {
    const picked = takeAttachments(site);
    return picked.length ? picked : site ? loadDraft(site, "new").attachments : [];
  });
  const [keyModal, setKeyModal] = useState<null | { run: boolean }>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  const [loadedSite, setLoadedSite] = useState(site);
  const saver = useRef<DraftSaver | null>(null);
  if (!saver.current) saver.current = createDraftSaver();
  const switchingSite = loadedSite !== site;
  // Flush any pending debounced draft synchronously on site switch or unmount.
  useEffect(() => () => saver.current?.flush(), [site]);
  // A switch of site loads that site's draft or starts fresh.
  useEffect(() => {
    if (!switchingSite) return;
    setLoadedSite(site);
    const saved = site ? loadDraft(site, "new") : { text: "", attachments: [] };
    setText(saved.text);
    const picked = takeAttachments(site);
    setAttachments(picked.length ? picked : saved.attachments);
  }, [site, switchingSite]);
  useEffect(() => {
    if (!site || switchingSite) return;
    saver.current!.schedule(site, "new", text, attachments);
  }, [site, text, attachments, switchingSite]);

  const send = () => {
    if (!text.trim() || !site) return;
    if (!activeConfig()) setKeyModal({ run: true });
    else {
      saver.current?.cancel();
      clearDraft(site, "new");
      startChat(site, text, attachments);
    }
  };
  const preload = () => void loadSplit();

  return (
    <div className="home" data-page="home">
      {/* The desktop app's window moves by the empty top of the page, as by a title bar. */}
      {isDesktop() && <div className="home-drag" data-tauri-drag-region="" aria-hidden="true" />}
      {site && (
        <div className="home-actions">
          <CanvasToggle open={false} onClick={() => s.setUi({ preview: true })} onPreload={preload} />
        </div>
      )}
      <section className="home-hero" aria-label="New chat">
        <Composer
          key={site ?? ""}
          site={site}
          value={text}
          onChange={setText}
          onSend={send}
          textareaRef={ref}
          autoFocus
          attachments={attachments}
          onAttachments={setAttachments}
          onConnect={() => setKeyModal({ run: false })}
          onIntent={preload}
          onOpenPublish={openPublish}
        />
      </section>
      {keyModal && (
        <Suspense fallback={null}>
          <KeySetupModal
            onClose={() => setKeyModal(null)}
            onSaved={() => {
              if (keyModal.run && site) {
                saver.current?.cancel();
                clearDraft(site, "new");
                startChat(site, text, attachments);
              }
            }}
          />
        </Suspense>
      )}
    </div>
  );
}

/** The right-panel toggle at the far right of the chat's head (and the new chat's): the sidebar's
 * icon, mirrored, for the Canvas beside the chat. */
export function CanvasToggle({ open, onClick, onPreload }: { open: boolean; onClick: () => void; onPreload?: () => void }) {
  const label = open ? "Hide canvas" : "Show canvas";
  return (
    <button type="button" className="icon-btn canvas-toggle" aria-label={label} data-tip={label} onClick={onClick} onMouseEnter={onPreload} onFocus={onPreload} data-canvas-toggle={open ? "open" : "closed"}>
      <Icon name="sidebar" size={16} />
    </button>
  );
}

/** `/` (a new chat, or the preview opened before the first message) and `/chat/:threadId`. */
export default function WorkspaceView({ threadId }: { threadId?: string }) {
  const s = useStore();
  if (!threadId && !s.ui.preview) return <NewChat />;
  return (
    <Suspense fallback={<Spinner />}>
      <ChatSplit threadId={threadId ?? null} />
    </Suspense>
  );
}
