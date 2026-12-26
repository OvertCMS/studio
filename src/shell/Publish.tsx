/**
 * Publishing, as one dialog (the canvas's Publish pill, ⌘P, or Publish in ⌘K). It lists every
 * changed page, entry and site setting with what changed in it, flags images without alt text,
 * offers a redirect for every page whose address moves, now or later (pages not yet live), a time to
 * take them down, a change note, and one action that says what it does: "Publish 3 changes live". Then it
 * follows the site's rebuild (the canvas reads /studio-build.json) from "Publishing…" to "Live".
 * The queue itself is pages/PublishQueue.tsx.
 */
import { isLocalCore } from "../desktop/desktop";
import { activeCloudProject, cloudState, isCloudMode } from "../lib/cloud";
import { QueueList, QueueOptions, QueueResultView, publishLabel, usePublishQueue } from "../pages/PublishQueue";
import { useStore, type Entry } from "../lib/store";
import { isWorkspaceForSite, useWorkspacePreview } from "../lib/workspace";
import { Suspense, lazy, useState } from "react";
import { Badge, Button, Empty, ExternalLink, Modal, Skeleton, cx } from "../ui/controls";
import { showOnCanvas, viewOf } from "./site";

// The build log's viewer loads when it is asked for.
const CodeViewer = lazy(() => import("../ui/CodeViewer").then((m) => ({ default: m.CodeViewer })));

/** Where the live site is after a publish: rebuilding, or live with the changes. */
function BuildStatus() {
  const s = useStore();
  if (!s.canvas.capabilities.buildInfo) return null;
  if (s.build.waitingSince)
    return (
      <p className="build-status" role="status" data-build="publishing">
        <span className="spinner" />
        Updating the live site…
      </p>
    );
  return (
    <p className="build-status" role="status" data-build="live">
      <span className="live-dot" aria-hidden="true" />
      Live
    </p>
  );
}

export function PublishDialog() {
  const s = useStore();
  const wsPreview = useWorkspacePreview();
  const open = s.ui.publishOpen;
  const q = usePublishQueue(open);
  const [log, setLog] = useState(false);
  if (!open) return null;
  const close = () => {
    s.setUi({ publishOpen: false });
    q.setResult(null);
    setLog(false);
  };
  const show = (e: Entry) => {
    close();
    showOnCanvas(viewOf(s, e));
  };
  // A site on this computer: this saves the changes as published here. Going online is the Cloud dialog.
  const onlyHere = isLocalCore();
  const matchesSite = isWorkspaceForSite(wsPreview, s.slug);
  const liveSiteHref = (() => {
    if (onlyHere) return undefined;
    if (isCloudMode()) {
      if (matchesSite && wsPreview.liveUrl && /^https?:\/\//i.test(wsPreview.liveUrl)) return wsPreview.liveUrl;
      const p = activeCloudProject();
      const activeSlug = (s.slug || "default").trim();
      if (p) {
        const siteRec = cloudState().studioSites.find((x) => x.projectId === p.id && x.siteSlug === activeSlug);
        if (siteRec?.liveSiteUrl && /^https?:\/\//i.test(siteRec.liveSiteUrl)) return siteRec.liveSiteUrl;
        if (activeSlug === "default") return p.liveSiteUrl || p.clientUrl || s.site?.baseUrl;
      }
      return s.site?.baseUrl;
    }
    return s.site?.baseUrl;
  })();

  if (q.result) {
    const ok = q.result.failed.length === 0 && !q.result.codeError;
    return (
      <Modal
        title={q.result.scheduled !== undefined ? (ok ? "Scheduled" : "Scheduled with problems") : onlyHere ? (ok ? "Published on this computer" : "Published here with problems") : ok ? "Published" : "Published with problems"}
        onClose={close}
        footer={
          <>
            {q.result.codeError ? (
              <Button kind="ghost" onClick={() => setLog(true)} data-build-log="">
                View build log
              </Button>
            ) : (
              liveSiteHref && (
                <ExternalLink kind="outline" href={liveSiteHref}>
                  View site
                </ExternalLink>
              )
            )}
            <Button kind="primary" onClick={close}>
              Done
            </Button>
          </>
        }
      >
        <QueueResultView result={q.result} onOpen={show} />
        {!onlyHere && (q.result.published.length + q.result.deleted.length > 0 || q.result.codePublished || q.result.rebuilt) && !q.result.codeError && <BuildStatus />}
        {log && q.result.codeError && (
          <Modal title="Build log" onClose={() => setLog(false)} width={720}>
            <Suspense fallback={<Skeleton />}>
              <CodeViewer text={q.result.codeError} label="Build log" wrap maxHeight={420} />
            </Suspense>
          </Modal>
        )}
      </Modal>
    );
  }

  // Asked for (⌘P) before the site has loaded: the dialog says so, and fills in once it has.
  if (!s.ready)
    return (
      <Modal
        title="Publish changes"
        onClose={close}
        width={600}
        footer={
          <>
            <Button kind="ghost" onClick={close}>
              Cancel
            </Button>
            <Button kind="primary" icon="upload" disabled data-confirm-publish>
              {publishLabel(q, 0, onlyHere)}
            </Button>
          </>
        }
      >
        {s.loadError ? (
          <p className="field-error" data-publish-loading="error">
            {s.loadError}
          </p>
        ) : (
          <div data-publish-loading="">
            <Skeleton rows={3} />
          </div>
        )}
      </Modal>
    );

  const n = q.items.length;
  const totalChanges = n + (q.hasCodeChanges ? 1 : 0) + (q.needsRebuild ? 1 : 0);
  const selectedTotal = q.selected.length + (q.hasCodeChanges && q.includeCode ? 1 : 0) + (q.needsRebuild && q.includeRebuild ? 1 : 0);
  const blocked = q.selected.filter((i) => q.problem(i)).length;
  const canPublish = selectedTotal > 0;
  if (totalChanges === 0)
    return (
      <Modal title="Publish changes" onClose={close} width={600}>
        <Empty icon="check" title="Nothing is waiting to be published" />
      </Modal>
    );
  return (
    <Modal
      title="Publish changes"
      onClose={close}
      width={600}
      footer={
        <>
          {blocked > 0 && <span className="modal-foot-note muted small">{`${blocked} ${blocked === 1 ? "needs" : "need"} a fix first`}</span>}
          <Button kind="ghost" onClick={close}>
            Cancel
          </Button>
          <Button kind="primary" icon={q.when === "later" ? "calendar" : "upload"} onClick={() => void q.publish()} disabled={q.busy || !canPublish} data-confirm-publish>
            {publishLabel(q, selectedTotal, onlyHere)}
          </Button>
        </>
      }
    >
      {(q.hasCodeChanges || q.needsRebuild) && (
        <ul className="publish-list" data-publish-code-list>
          {q.hasCodeChanges && (
            <li className={cx("publish-row", !q.includeCode && "unchosen")}>
              <div className="publish-line">
                <input type="checkbox" checked={q.includeCode} onChange={q.toggleCode} aria-label="Publish site design changes" data-publish-code />
                <span className="publish-name">Site design</span>
                <Badge tone="changed">Changed</Badge>
                <span className="publish-no-menu" aria-hidden="true" />
              </div>
            </li>
          )}
          {q.needsRebuild && (
            <li className={cx("publish-row", !q.includeRebuild && "unchosen")} data-publish-rebuild-row>
              <div className="publish-line">
                <input type="checkbox" checked={q.includeRebuild} onChange={q.toggleRebuild} aria-label="Publish site settings changes" data-publish-rebuild />
                <span className="publish-name">Site settings</span>
                <Badge tone="changed">Changed</Badge>
                <span className="publish-no-menu" aria-hidden="true" />
              </div>
            </li>
          )}
        </ul>
      )}
      {n > 0 && (
        <>
          {q.all !== null && (
            <div className="publish-select">
              <label className="check-line">
                <input
                  type="checkbox"
                  checked={q.all}
                  ref={(el) => {
                    if (el) el.indeterminate = !q.all && selectedTotal > 0;
                  }}
                  onChange={q.toggleAll}
                />
                <span>{q.all ? "All changes" : `${selectedTotal} chosen`}</span>
              </label>
            </div>
          )}
          <QueueList q={q} onOpen={show} />
          <QueueOptions q={q} />
        </>
      )}
    </Modal>
  );
}
