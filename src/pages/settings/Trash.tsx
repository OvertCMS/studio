/**
 * Settings → Trash: in local Studio, deleted sites stay on your computer until you restore or
 * permanently delete them (no expiry). On OvertCMS Cloud, sites stay recoverable for 30 days.
 * Both draw the same list (`TrashList`) and ask for the site's name before a permanent delete.
 */
import { useState, type ReactNode } from "react";
import { deleteThread } from "../../ai/threads";
import { desktop, isLocalCore } from "../../desktop/desktop";
import { sites as sitesApi } from "../../lib/api";
import { isCloudMode, loadStudioTrash, purgeCloudSite, restoreCloudSite, useCloud, type CloudTrashedSite } from "../../lib/cloud";
import { store } from "../../lib/store";
import type { SiteInfo } from "../../lib/types";
import { switchSite } from "../../shell/site";
import { Badge, Button, FieldShell, MenuButton, Modal, TextInput } from "../../ui/controls";
import { Loading, Section, Time, errorText, useLoad } from "./kit";

type LocalTrashed = SiteInfo & { deletedAt?: string };

interface TrashRow<T> {
  key: string;
  slug: string;
  name: string;
  deletedAt?: string;
  /** On Cloud: the project it belongs to, and how long it can still be restored. */
  project?: string;
  daysLeft?: number;
  item: T;
}

function TrashList<T>({ rows, error, reload, desc, lost, restore, purge }: { rows: TrashRow<T>[] | null; error: string | null; reload: () => void; desc: string; lost: (row: TrashRow<T>) => ReactNode; restore: (item: T) => Promise<void>; purge: (item: T) => Promise<void> }) {
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [purging, setPurging] = useState<TrashRow<T> | null>(null);
  const [typed, setTyped] = useState("");
  const [purgeError, setPurgeError] = useState<string | null>(null);
  const cloud = Boolean(rows?.some((r) => r.project !== undefined));

  const onRestore = async (row: TrashRow<T>) => {
    setBusyKey(row.key);
    try {
      await restore(row.item);
      store.toast(`Restored ${row.name}.`, "success");
      reload();
    } catch (err) {
      store.toast(errorText(err), "error");
    } finally {
      setBusyKey(null);
    }
  };

  const onPurge = async () => {
    if (!purging || busyKey || typed.trim() !== purging.slug) return;
    setBusyKey(purging.key);
    setPurgeError(null);
    try {
      await purge(purging.item);
      store.toast(`Permanently deleted ${purging.name}.`, "success");
      setPurging(null);
      reload();
    } catch (err) {
      setPurgeError(errorText(err));
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div className="set-body">
      <Section title="Deleted sites" id="trash" meta={rows?.length ? <span className="num">{rows.length}</span> : undefined} desc={desc} actions={<Button kind="quiet" icon="refresh" title="Refresh" onClick={reload} data-trash-refresh="" />}>
        {error && <p className="field-error">{error}</p>}
        {rows === null ? (
          !error && <Loading />
        ) : rows.length === 0 ? (
          <p className="muted set-empty" data-trash-empty="">
            Trash is empty
          </p>
        ) : (
          <table className="htable" data-trash-list="">
            <thead>
              <tr>
                <th scope="col">Site</th>
                {cloud && (
                  <th scope="col" className="hide-narrow">
                    Project
                  </th>
                )}
                <th scope="col" className="hide-narrow">
                  Deleted
                </th>
                {cloud && <th scope="col">Time left</th>}
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const busy = busyKey === row.key;
                return (
                  <tr key={row.key} data-trash-site={row.slug}>
                    <td>
                      <span className="cell-2">
                        <strong>{row.name}</strong>
                        <small className="mono muted">{row.slug}</small>
                      </span>
                    </td>
                    {cloud && <td className="muted hide-narrow">{row.project}</td>}
                    <td className="hide-narrow nowrap">
                      <Time iso={row.deletedAt} date />
                    </td>
                    {cloud && <td className="nowrap">{row.daysLeft !== undefined && <Badge tone={row.daysLeft <= 5 ? "danger" : "neutral"}>{row.daysLeft === 1 ? "1 day" : `${row.daysLeft} days`}</Badge>}</td>}
                    <td className="cell-end">
                      <span className="row-actions">
                        <Button kind="outline" icon="undo" disabled={busy} onClick={() => void onRestore(row)} data-trash-restore={row.slug}>
                          {busy && !purging ? "Restoring…" : "Restore"}
                        </Button>
                        <MenuButton
                          kind="quiet"
                          size="md"
                          title={`More for ${row.name}`}
                          items={[
                            {
                              label: "Delete permanently…",
                              icon: "trash",
                              danger: true,
                              disabled: busy,
                              onSelect: () => {
                                setPurging(row);
                                setTyped("");
                                setPurgeError(null);
                              },
                              data: { "data-trash-purge": row.slug },
                            },
                          ]}
                        />
                      </span>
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
            if (!busyKey) setPurging(null);
          }}
          width={440}
          footer={
            <>
              <Button kind="ghost" disabled={Boolean(busyKey)} onClick={() => setPurging(null)}>
                Cancel
              </Button>
              <Button kind="danger" disabled={Boolean(busyKey) || typed.trim() !== purging.slug} onClick={() => void onPurge()} data-trash-purge-confirm="">
                {busyKey ? "Deleting…" : "Delete permanently"}
              </Button>
            </>
          }
        >
          <p className="muted">{lost(purging)}</p>
          <FieldShell label={`Type "${purging.slug}" to confirm`} htmlFor="purge-site-confirm" error={purgeError ?? undefined}>
            <TextInput id="purge-site-confirm" className="mono" value={typed} onChange={(v) => setTyped(v ?? "")} placeholder={purging.slug} autoFocus />
          </FieldShell>
        </Modal>
      )}
    </div>
  );
}

function LocalTrashSettings() {
  const { value: sites, error, reload } = useLoad<LocalTrashed[]>(() => sitesApi.trash(), []);
  return (
    <TrashList<LocalTrashed>
      rows={sites?.map((item) => ({ key: item.slug, slug: item.slug, name: item.name, deletedAt: item.deletedAt, item })) ?? null}
      error={error}
      reload={reload}
      desc="They stay on this computer until you restore them or delete them permanently."
      lost={() => "All of its content and files on this computer are deleted, and its chats. This cannot be undone."}
      restore={async (item) => {
        await desktop.restoreLocalSite(item.slug);
        await store.loadSites().catch(() => undefined);
        // The window stays on its site, and the app's server with it.
        if (store.slug) await switchSite(store.slug);
      }}
      purge={async (item) => {
        const { chats } = await desktop.purgeLocalSite(item.slug);
        for (const id of chats) deleteThread(id); // the copies this window holds
      }}
    />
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
  if (!enabled) {
    return (
      <div className="set-body">
        <Section title="Deleted sites" id="trash" desc="Only sites on OvertCMS Cloud can be restored from here." />
      </div>
    );
  }
  return (
    <TrashList<CloudTrashedSite>
      rows={value?.sites.map((item) => ({ key: item.key, slug: item.siteSlug, name: item.name, deletedAt: item.deletedAt, project: item.projectName, daysLeft: item.daysLeft, item })) ?? null}
      error={error}
      reload={reload}
      desc={`They are offline, and are deleted permanently after ${value?.retentionDays ?? 30} days.`}
      lost={(row) => (
        <>
          All of its content, media, code and chats are deleted. Other sites in <strong>{row.project}</strong> are not affected. This cannot be undone.
        </>
      )}
      restore={async (item) => {
        await restoreCloudSite(item.projectId, item.siteSlug);
        if (cloud.activeProject?.id === item.projectId) await store.loadSites().catch(() => undefined);
      }}
      purge={async (item) => {
        await purgeCloudSite(item.projectId, item.siteSlug);
      }}
    />
  );
}
