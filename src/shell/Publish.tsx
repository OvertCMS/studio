/**
 * Publishing, as one dialog (the canvas's Publish pill, ⌘P, or Publish in ⌘K). It lists every
 * changed page, entry and site setting with what changed in it, flags images without alt text,
 * offers a redirect for every page whose address moves, now or later (pages not yet live), a time to
 * take them down, a change note, and one action: Publish live (or Schedule). Then it
 * follows the site's rebuild (the canvas reads /studio-build.json) from "Publishing…" to "Live".
 * The queue itself is pages/PublishQueue.tsx.
 */
import { isLocalCore } from "../desktop/desktop";
import { activeCloudProject, cloudState, isCloudMode } from "../lib/cloud";
import { QueueList, QueueOptions, QueueResultView, publishLabel, usePublishQueue } from "../pages/PublishQueue";
import { useStore } from "../lib/store";
import { useWorkspacePreview } from "../lib/workspace";
import { Badge, Button, Modal, cx } from "../ui/controls";
import { Icon } from "../ui/Icon";

/** Where the live site is after a publish: rebuilding, or live with the changes. */
function BuildStatus() {
  const s = useStore();
  if (!s.canvas.capabilities.buildInfo) return null;
  if (s.build.waitingSince)
    return (
      <p className="build-status" role="status" data-build="publishing">
        <span className="spinner" />
        Publishing… the site is rebuilding.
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
  if (!open) return null;
  const close = () => {
    s.setUi({ publishOpen: false });
    q.setResult(null);
  };
  // A site on this computer: this saves the changes as published here. Going online is the Cloud dialog.
  const onlyHere = isLocalCore();
  const liveSiteHref = (() => {
    if (onlyHere) return undefined;
    if (isCloudMode()) {
      if (wsPreview.liveUrl && /^https?:\/\//i.test(wsPreview.liveUrl)) return wsPreview.liveUrl;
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

  const publishNow = onlyHere ? "Publish on this computer" : "Publish live";

  if (q.result) {
    const ok = q.result.failed.length === 0 && !q.result.codeError;
    return (
      <Modal
        title={q.result.scheduled !== undefined ? (ok ? "Scheduled" : "Scheduled with problems") : onlyHere ? (ok ? "Published on this computer" : "Published here with problems") : ok ? "Published" : "Published with problems"}
        onClose={close}
        footer={
          <>
            {liveSiteHref && (
              <a className="btn btn-outline btn-md" href={liveSiteHref} target="_blank" rel="noopener">
                View site <Icon name="external" size={14} />
              </a>
            )}
            <Button kind="primary" onClick={close}>
              Done
            </Button>
          </>
        }
      >
        <QueueResultView result={q.result} />
        {!onlyHere && (q.result.published.length + q.result.deleted.length > 0 || q.result.codePublished) && <BuildStatus />}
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
              {publishNow}
            </Button>
          </>
        }
      >
        {s.loadError ? (
          <p className="field-error" data-publish-loading="error">
            {s.loadError}
          </p>
        ) : (
          <div className="publish-loading" role="status" data-publish-loading="">
            <span className="spinner" />
            <span className="muted">Loading the site’s changes…</span>
          </div>
        )}
      </Modal>
    );

  const n = q.items.length;
  const totalChanges = n + (q.hasCodeChanges ? 1 : 0);
  const selectedTotal = q.selected.length + (q.hasCodeChanges && q.includeCode ? 1 : 0);
  const blocked = q.selected.filter((i) => q.problem(i)).length;
  const canPublish = selectedTotal > 0;
  return (
    <Modal
      title="Publish changes"
      onClose={close}
      width={600}
      footer={
        <>
          <span className="modal-foot-note muted small">{totalChanges === 0 ? onlyHere ? "Nothing is waiting." : "Everything is live." : blocked ? `${blocked} ${blocked === 1 ? "needs" : "need"} a fix first` : `${selectedTotal} of ${totalChanges} ${totalChanges === 1 ? "change" : "changes"}`}</span>
          <Button kind="ghost" onClick={close}>
            Cancel
          </Button>
          <Button kind="primary" icon={q.when === "later" ? "calendar" : "upload"} onClick={() => void q.publish()} disabled={q.busy || !canPublish} data-confirm-publish>
            {q.when === "later" ? publishLabel(q) : q.busy ? "Publishing…" : publishNow}
          </Button>
        </>
      }
    >
      {totalChanges === 0 ? (
        <p className="muted">Nothing is waiting to be published.</p>
      ) : (
        <>
          {q.hasCodeChanges && (
            <ul className="publish-list" data-publish-code-list>
              <li className={cx("publish-row", !q.includeCode && "unchosen")}>
                <div className="publish-line">
                  <input type="checkbox" checked={q.includeCode} onChange={q.toggleCode} aria-label="Publish site design changes" data-publish-code />
                  <Badge tone="changed">Design</Badge>
                  <span className="publish-name">
                    Site design &amp; layout updates <small>Reviewed in Canvas preview</small>
                  </span>
                </div>
              </li>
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
              <QueueList q={q} diff />
              <QueueOptions q={q} select={false} />
            </>
          )}
        </>
      )}
    </Modal>
  );
}
