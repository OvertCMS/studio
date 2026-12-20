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
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { buildSiteModel } from "../../lib/model";
import { useStore } from "../../lib/store";
import type { Schema } from "../../lib/types";
import { navigate } from "../../router";
import { cx } from "../../ui/controls";
import { Icon } from "../../ui/Icon";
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

/** Three or four one-line starts, from the site's own schema; none until the schema is known. */
export function quickIntents(schema: Schema | null): string[] {
  if (!schema) return [];
  const out: string[] = [];
  const model = buildSiteModel(schema);
  const pages = model.pages;
  const pageType = pages ? schema.postTypes.find((p) => p.slug === pages.postType) : undefined;
  const variants = pageType?.fields.find((f) => f.key === pages?.blocksField)?.constraints?.of?.variants ?? [];
  const post = schema.postTypes.find((p) => p.kind !== "singleton" && p.slug !== pages?.postType && /post|blog|article|news|note|story/i.test(p.slug)) ?? schema.postTypes.find((p) => p.kind !== "singleton" && p.slug !== pages?.postType && p.urlTemplate);
  if (schema.postTypes.length === 0) return ["Set up a blog with posts and authors", "Build a landing page with sections", "Audit SEO & llms.txt"];
  if (post) out.push(`Draft a new ${post.singularName.toLowerCase()}`);
  if (pages) {
    out.push(variants.some((v) => /hero/i.test(v.type)) ? "Rewrite the Home hero" : "Improve the Home page");
    const extra = variants.find((v) => /faq|testimonial|pricing|cta|feature|quote/i.test(v.type)) ?? variants.find((v) => !/hero/i.test(v.type));
    if (extra) out.push(`Add a ${(extra.label || extra.type).toLowerCase()} section to Home`);
  } else out.push("Add an FAQ section");
  out.push("Audit SEO & llms.txt");
  if (out.length < 3) out.unshift("Tighten the site's tagline");
  return out.slice(0, 4);
}

/** Starts a thread for `prompt` and opens it; the thread's page runs the prompt. */
export function startChat(site: string, prompt: string, attachments: Attachment[]) {
  const t = newThread(site);
  saveThread(t);
  setPending({ thread: t.id, text: prompt.trim(), attachments });
  navigate(`/chat/${encodeURIComponent(t.id)}`);
}

function NewChat() {
  const s = useStore();
  const [text, setText] = useState("");
  const site = s.slug;
  // Media's "Use in chat" may have handed this composer a file.
  const [attachments, setAttachments] = useState<Attachment[]>(() => takeAttachments(site));
  const [keyModal, setKeyModal] = useState<null | { run: boolean }>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  const shownSite = useRef(site);
  const schema = s.ready && s.slug === site ? s.schema : null;
  const intents = useMemo(() => quickIntents(schema), [schema]);
  // A switch of site starts the new chat afresh.
  useEffect(() => {
    if (shownSite.current === site) return;
    shownSite.current = site;
    setAttachments(takeAttachments(site));
  }, [site]);

  const send = () => {
    if (!text.trim() || !site) return;
    if (!activeConfig()) setKeyModal({ run: true });
    else startChat(site, text, attachments);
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
        <h1 className="home-greet">{s.site?.name ? `What should we make for ${s.site.name}?` : "What should we make?"}</h1>
        <Composer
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
        />
        <div className={cx("intents", intents.length > 0 && "shown")} aria-label="Suggestions" aria-busy={intents.length === 0}>
          {intents.map((i) => (
            <button
              key={i}
              type="button"
              className="intent"
              onClick={() => {
                setText(i);
                ref.current?.focus();
              }}
              data-intent={i}
            >
              {i}
            </button>
          ))}
        </div>
      </section>
      {keyModal && (
        <Suspense fallback={null}>
          <KeySetupModal onClose={() => setKeyModal(null)} onSaved={() => keyModal.run && site && startChat(site, text, attachments)} />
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
