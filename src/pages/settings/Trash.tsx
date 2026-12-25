/**
 * Settings → Trash: in local Studio, deleted sites stay on your computer until you restore or
 * permanently delete them (no expiry). On OvertCMS Cloud, sites stay recoverable for 30 days.
 */
import { useState } from "react";
import { deleteThread } from "../../ai/threads";
import { desktop, isLocalCore } from "../../desktop/desktop";
import { sites as sitesApi } from "../../lib/api";
import { isCloudMode, loadStudioTrash, purgeCloudSite, restoreCloudSite, useCloud, type CloudTrashedSite } from "../../lib/cloud";
import { store } from "../../lib/store";
import type { SiteInfo } from "../../lib/types";
import { switchSite } from "../../shell/site";
import { Badge, Button, FieldShell, Modal, TextInput } from "../../ui/controls";
import { Icon } from "../../ui/Icon";
import { Loading, Section, Time, errorText, useLoad } from "./kit";

type LocalTrashed = SiteInfo & { deletedAt?: string };

function LocalTrashSettings() {
  const { value: sites, error, reload } = useLoad<LocalTrashed[]>(() => sitesApi.trash(), []);
  const [busySlug, setBusySlug] = useState<string | null>(null);
  const [purging, setPurging] = useState<LocalTrashed | null>(null);
  const [confirmSlug, setConfirmSlug] = useState("");
  const [purgeError, setPurgeError] = useState<string | null>(null);

  const restore = async (item: LocalTrashed) => {
    setBusySlug(item.slug);
    try {
      await desktop.restoreLocalSite(item.slug);
      await store.loadSites().catch(() => undefined);
      // The window stays on its site, and the app's server with it.
      if (store.slug) await switchSite(store.slug);
      store.toast(`Restored ${item.name}.`, "success");
      reload();
    } catch (err) {
      store.toast(errorText(err), "error");
    } finally {
      setBusySlug(null);
    }
  };

  const confirmPurge = async () => {
    if (!purging) return;
    setBusySlug(purging.slug);
    setPurgeError(null);
    try {
      const { chats } = await desktop.purgeLocalSite(purging.slug);
      for (const id of chats) deleteThread(id); // the copies this window holds
      store.toast(`Permanently deleted ${purging.name}.`, "success");
      setPurging(null);
      setConfirmSlug("");
      reload();
    } catch (err) {
      setPurgeError(errorText(err));
    } finally {
      setBusySlug(null);
    }
  };

  return (
    <div className="set-body">
      <Section
        title="Deleted sites"
        id="trash"
        meta={sites?.length ? <span className="num">{sites.length}</span> : undefined}
        desc="Sites you delete stay on this computer until you restore them or permanently remove them."
        actions={
          <Button size="sm" kind="ghost" icon="refresh" onClick={reload} data-trash-refresh="">
            Refresh
          </Button>
        }
      >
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
                <th scope="col">Deleted</th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {sites.map((item) => {
                const busy = busySlug === item.slug;
                return (
                  <tr key={item.slug} data-trash-site={item.slug}>
                    <td>
                      <strong>{item.name}</strong>
                      <div className="mono muted">{item.slug}</div>
                    </td>
                    <td>{item.deletedAt ? <Time iso={item.deletedAt} date /> : <span className="muted">—</span>}</td>
                    <td className="cell-end">
                      <Button size="sm" kind="outline" icon="undo" disabled={busy} onClick={() => void restore(item)} data-trash-restore={item.slug}>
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
                        data-trash-purge={item.slug}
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
            if (!busySlug) setPurging(null);
          }}
          width={440}
          footer={
            <>
              <Button kind="ghost" disabled={Boolean(busySlug)} onClick={() => setPurging(null)}>
                Cancel
              </Button>
              <Button kind="danger" disabled={Boolean(busySlug) || confirmSlug.trim() !== purging.slug} onClick={() => void confirmPurge()} data-trash-purge-confirm="">
                {busySlug ? "Deleting…" : "Delete permanently"}
              </Button>
            </>
          }
        >
          <p className="muted">
            This permanently deletes all content and local files for <span className="mono">{purging.slug}</span> on this computer. This cannot be undone.
          </p>
          <FieldShell label={`Type "${purging.slug}" to confirm`} htmlFor="local-trash-purge-slug" error={purgeError ?? undefined}>
            <TextInput id="local-trash-purge-slug" className="mono" value={confirmSlug} onChange={(v) => setConfirmSlug(v ?? "")} placeholder={purging.slug} autoFocus />
          </FieldShell>
        </Modal>
      )}
    </div>
  );
}

export function TrashSettings() {
  return isLocalCore() ? <LocalTrashSettings /> : <CloudTrashSettings />;
}

function CloudTrashSettings() {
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
        desc={`Sites moved to Trash are immediately taken offline (live address, Delivery API, and Agent API disabled) and permanently deleted after ${retentionDays} days. Other sites in the same project stay untouched.`}
        actions={
          <Button size="sm" kind="ghost" icon="refresh" onClick={reload} data-trash-refresh="">
            Refresh
          </Button>
        }
      >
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
