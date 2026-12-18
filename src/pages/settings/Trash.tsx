/**
 * Settings → Trash (OvertCMS Cloud): sites moved to Trash are immediately taken offline (live URL,
 * Delivery API, Agent API, and TLS disabled) and kept recoverable for 30 days before permanent purge.
 * Sibling sites inside the same multi-site project remain completely unaffected.
 */
import { useState } from "react";
import { isCloudMode, loadStudioTrash, purgeCloudSite, restoreCloudSite, useCloud, type CloudTrashedSite } from "../../lib/cloud";
import { store } from "../../lib/store";
import { Badge, Button, FieldShell, Modal, TextInput } from "../../ui/controls";
import { Icon } from "../../ui/Icon";
import { Loading, Section, Time, errorText, useLoad } from "./kit";

export function TrashSettings() {
  const cloud = useCloud();
  const enabled = isCloudMode();
  const { value, error, reload } = useLoad(
    () => (enabled ? loadStudioTrash() : Promise.resolve({ sites: [], retentionDays: 30 })),
    [enabled],
  );
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [purging, setPurging] = useState<CloudTrashedSite | null>(null);
  const [confirmSlug, setConfirmSlug] = useState("");
  const [purgeError, setPurgeError] = useState<string | null>(null);

  if (!enabled) {
    return (
      <div className="set-body">
        <Section title="Deleted sites" id="trash">
          <p className="notice">
            <Icon name="trash" size={14} />
            <span>Site trash and 30-day recovery are available for sites managed in OvertCMS Cloud.</span>
          </p>
        </Section>
      </div>
    );
  }

  const sites = value?.sites ?? null;
  const retentionDays = value?.retentionDays ?? 30;

  const restore = async (item: CloudTrashedSite) => {
    setBusyKey(item.key);
    try {
      await restoreCloudSite(item.projectId, item.siteSlug);
      if (cloud.activeProject?.id === item.projectId) {
        await store.loadSites().catch(() => undefined);
      }
      store.toast(`Restored ${item.name}.`, "success");
      reload();
    } catch (err) {
      store.toast(errorText(err), "error");
    } finally {
      setBusyKey(null);
    }
  };

  const confirmPurge = async () => {
    if (!purging) return;
    setBusyKey(purging.key);
    setPurgeError(null);
    try {
      await purgeCloudSite(purging.projectId, purging.siteSlug);
      store.toast(`Permanently deleted ${purging.name}.`, "success");
      setPurging(null);
      setConfirmSlug("");
      reload();
    } catch (err) {
      setPurgeError(errorText(err));
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div className="set-body">
      <Section
        title="Deleted sites"
        id="trash"
        meta={sites?.length ? <span className="num">{sites.length}</span> : undefined}
        actions={
          <Button size="sm" kind="ghost" icon="refresh" onClick={reload} data-trash-refresh="">
            Refresh
          </Button>
        }
      >
        <p className="set-row-desc">
          Sites moved to Trash are immediately taken offline (live address, Delivery API, and Agent API disabled) and permanently deleted after {retentionDays} days. Other sites in the same project stay untouched.
        </p>
        {error && <p className="field-error">{error}</p>}
        {sites === null ? (
          <Loading />
        ) : sites.length === 0 ? (
          <p className="muted set-empty" data-trash-empty="">
            Trash is empty.
          </p>
        ) : (
          <table className="htable" data-trash-list="">
            <thead>
              <tr>
                <th scope="col">Site</th>
                <th scope="col">Project</th>
                <th scope="col">Deleted</th>
                <th scope="col">Retention</th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {sites.map((item) => {
                const busy = busyKey === item.key;
                return (
                  <tr key={item.key} data-trash-site={item.siteSlug}>
                    <td>
                      <strong>{item.name}</strong>
                      <div className="mono muted">{item.siteSlug}</div>
                    </td>
                    <td className="muted">{item.projectName}</td>
                    <td>
                      <Time iso={item.deletedAt} date />
                    </td>
                    <td>
                      <Badge tone={item.daysLeft <= 5 ? "danger" : "neutral"}>
                        {item.daysLeft === 1 ? "1 day left" : `${item.daysLeft} days left`}
                      </Badge>
                    </td>
                    <td className="cell-end">
                      <Button
                        size="sm"
                        kind="outline"
                        icon="undo"
                        disabled={busy}
                        onClick={() => void restore(item)}
                        data-trash-restore={item.siteSlug}
                      >
                        {busy ? "Restoring…" : "Restore"}
                      </Button>{" "}
                      <Button
                        size="sm"
                        kind="danger"
                        icon="trash"
                        disabled={busy}
                        onClick={() => {
                          setPurging(item);
                          setConfirmSlug("");
                          setPurgeError(null);
                        }}
                        data-trash-purge={item.siteSlug}
                      >
                        Delete permanently
                      </Button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </Section>

      {purging && (
        <Modal
          title={`Permanently delete ${purging.name}?`}
          onClose={() => {
            if (busyKey !== purging.key) setPurging(null);
          }}
          width={440}
          footer={
            <>
              <Button kind="ghost" disabled={busyKey === purging.key} onClick={() => setPurging(null)}>
                Cancel
              </Button>
              <Button
                kind="danger"
                disabled={busyKey === purging.key || confirmSlug.trim() !== purging.siteSlug}
                onClick={() => void confirmPurge()}
                data-trash-purge-confirm=""
              >
                {busyKey === purging.key ? "Deleting…" : "Delete permanently"}
              </Button>
            </>
          }
        >
          <p className="muted">
            This permanently deletes all content models, entries, media, code, and chat threads belonging only to <span className="mono">{purging.siteSlug}</span>. Other sites in <strong>{purging.projectName}</strong> are not affected. This cannot be undone.
          </p>
          <FieldShell label={`Type "${purging.siteSlug}" to confirm`} htmlFor="purge-site-confirm" error={purgeError ?? undefined}>
            <TextInput
              id="purge-site-confirm"
              className="mono"
              value={confirmSlug}
              onChange={(v) => setConfirmSlug(v ?? "")}
              placeholder={purging.siteSlug}
              autoFocus
            />
          </FieldShell>
        </Modal>
      )}
    </div>
  );
}
