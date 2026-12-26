/**
 * Top-bar Publish pill for local Studio sites:
 * - Unpublished local site: "Publish"
 * - Published & up to date: "Live" (green indicator)
 * - Published with local updates ready: "Publish · N"
 * Clicking opens the streamlined Publish dialog (sign-in is only asked here).
 */
import { useEffect, useRef } from "react";
import { useStore } from "../lib/store";
import { cloudLinkAvailable } from "../lib/sync/cloudLink";
import { refreshSyncStatus, scheduleSyncRefresh, useSyncStatus } from "../lib/sync/engine";
import { isWorkspaceAvailable, isWorkspaceForSite, useWorkspacePreview } from "../lib/workspace";
import { cx } from "../ui/controls";
import { Icon } from "../ui/Icon";

let lookedSite: string | null = null;

export function CloudPill() {
  const s = useStore();
  const st = useSyncStatus();
  const wsPreview = useWorkspacePreview();
  const available = cloudLinkAvailable();
  const dialogOpen = s.ui.cloudSyncOpen;
  const activeSlug = s.slug || "default";
  const lastRevision = useRef(wsPreview.revision);

  useEffect(() => {
    if (!available || lookedSite === activeSlug) return;
    lookedSite = activeSlug;
    void refreshSyncStatus();
  }, [available, activeSlug]);

  useEffect(() => {
    if (available && !dialogOpen && lookedSite === activeSlug) void refreshSyncStatus();
  }, [available, dialogOpen, activeSlug]);

  useEffect(() => {
    if (wsPreview.revision === lastRevision.current) return;
    lastRevision.current = wsPreview.revision;
    if (available && !dialogOpen) scheduleSyncRefresh();
  }, [available, dialogOpen, wsPreview.revision]);

  if (!available || st.phase === "unavailable") return null;
  const open = () => {
    if (st.phase === "offline") {
      void refreshSyncStatus();
      return;
    }
    s.setUi({ cloudSyncOpen: true });
  };

  const localDrafts = s.changes.length;
  const matchesSite = isWorkspaceForSite(wsPreview, s.slug);
  const localCodeDirty = isWorkspaceAvailable() && matchesSite && wsPreview.hasUnpublishedCode;
  const localChanges = localDrafts + (localCodeDirty ? 1 : 0);

  let label = "Publish";
  let icon = "upload";
  let tip = "Publish this site online";
  let count: number | null = null;
  let tone: "" | "warn" | "ok" | "offline" = "";

  if (st.phase === "offline") {
    label = "Offline";
    icon = "cloud-off";
    tone = "offline";
    tip = "You are offline. Studio keeps trying.";
  } else if (st.link) {
    const host = st.link.liveUrl?.replace(/^https?:\/\//, "") || st.link.siteName;
    if ((st.phase === "checking" || st.phase === "loading") && !st.summary && localChanges === 0) {
      label = "Checking…";
      tip = `Checking ${host}`;
    } else if (st.phase === "signed-out") {
      label = "Publish";
      count = localChanges > 0 ? localChanges : null;
      tip = "Sign in to publish updates";
      tone = "warn";
    } else if (st.phase === "wrong-account") {
      label = "Publish";
      count = localChanges > 0 ? localChanges : null;
      tip = st.link.accountEmail ? `Linked to ${st.link.accountEmail} — switch account to publish` : "Linked to another account — switch account to publish";
      tone = "warn";
    } else if (st.phase === "error") {
      label = "Publish";
      count = localChanges > 0 ? localChanges : null;
      tip = "Could not check live status";
      tone = "warn";
    } else if (st.summary) {
      const syncChanges = st.summary.toCloud + st.summary.toHere + st.summary.conflicts;
      const n = Math.max(syncChanges, localChanges);
      if (n === 0 && st.link.lastPublishAt) {
        label = "Live";
        icon = "check";
        tone = "ok";
        tip = `Live at ${host}`;
      } else {
        label = "Publish";
        count = n > 0 ? n : null;
        tone = st.summary.conflicts ? "warn" : "";
        tip = n > 0 ? `${n} ${n === 1 ? "change" : "changes"} ready to publish to ${host}` : `Publish ${st.link.siteName}`;
      }
    } else if (st.link.lastPublishAt && localChanges === 0) {
      label = "Live";
      icon = "check";
      tone = "ok";
      tip = `Live at ${host}`;
    } else {
      label = "Publish";
      count = localChanges > 0 ? localChanges : null;
      tip = localChanges > 0 ? `${localChanges} ${localChanges === 1 ? "change" : "changes"} ready to publish to ${host}` : `Publish ${st.link.siteName}`;
    }
  }

  return (
    <button type="button" className={cx("cloud-pill", tone && `cloud-pill-${tone}`)} onClick={open} data-tip={tip} data-cloud-pill={st.phase === "offline" ? "offline" : st.link ? st.phase : "unlinked"}>
      {st.phase === "checking" ? <span className="spinner" /> : <Icon name={icon} size={14} />}
      <span>{label}</span>
      {count !== null && <span className="pill-count num">{count}</span>}
    </button>
  );
}
