/**
 * Publishing, as one dialog (the canvas's Publish pill, ⌘P, or Publish in ⌘K). It lists every
 * changed page, entry and site setting with what changed in it, flags images without alt text,
 * offers a redirect for every page whose address moves, now or later (pages not yet live), a time to
 * take them down, a change note, and one action: Publish live (or Schedule). Then it
 * follows the site's rebuild (the canvas reads /studio-build.json) from "Publishing…" to "Live".
 * The queue itself is pages/PublishQueue.tsx.
 */
import { useEffect } from "react";
import { activeCloudProject, isCloudMode } from "../lib/cloud";
import { QueueList, QueueOptions, QueueResultView, publishLabel, usePublishQueue } from "../pages/PublishQueue";
import { useStore } from "../lib/store";
import { isWorkspaceAvailable, workspaceApi } from "../lib/workspace";
import { Button, Modal } from "../ui/controls";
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
  const open = s.ui.publishOpen;
  const q = usePublishQueue(open);
  useEffect(() => {
    if (q.result && q.result.published.length + q.result.deleted.length > 0 && isWorkspaceAvailable()) {
      void workspaceApi.build("publish").catch(() => undefined);
    }
  }, [q.result]);
  if (!open) return null;
  const close = () => {
    s.setUi({ publishOpen: false });
    q.setResult(null);
  };
  const liveSiteHref = (isCloudMode() ? activeCloudProject()?.liveSiteUrl || activeCloudProject()?.clientUrl : null) || s.site?.baseUrl;

  if (q.result) {
    const ok = q.result.failed.length === 0;
    return (
      <Modal
        title={ok ? "Published" : "Published with problems"}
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
        {q.result.published.length + q.result.deleted.length > 0 && <BuildStatus />}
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
              Publish live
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
  const blocked = q.selected.filter((i) => q.problem(i)).length;
  return (
    <Modal
      title="Publish changes"
      onClose={close}
      width={600}
      footer={
        <>
          <span className="modal-foot-note muted small">{n === 0 ? "Everything is live." : blocked ? `${blocked} ${blocked === 1 ? "needs" : "need"} a fix first` : `${q.selected.length} of ${n} ${n === 1 ? "change" : "changes"}`}</span>
          <Button kind="ghost" onClick={close}>
            Cancel
          </Button>
          <Button kind="primary" icon={q.when === "later" ? "calendar" : "upload"} onClick={() => void q.publish()} disabled={q.busy || q.selected.length === 0} data-confirm-publish>
            {q.when === "later" ? publishLabel(q) : q.busy ? "Publishing…" : "Publish live"}
          </Button>
        </>
      }
    >
      {n === 0 ? (
        <p className="muted">Nothing is waiting to be published.</p>
      ) : (
        <>
          <div className="publish-select">
            <label className="check-line">
              <input
                type="checkbox"
                checked={q.all}
                ref={(el) => {
                  if (el) el.indeterminate = !q.all && q.selected.length > 0;
                }}
                onChange={q.toggleAll}
              />
              <span>{q.all ? "All changes" : `${q.selected.length} chosen`}</span>
            </label>
          </div>
          <QueueList q={q} diff />
          <QueueOptions q={q} select={false} />
        </>
      )}
    </Modal>
  );
}
