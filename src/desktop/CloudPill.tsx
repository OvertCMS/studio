/**
 * Beside Publish, for a site whose code and Core are on this computer: Go live (put it on
 * OvertCMS Cloud), then, once linked, how it stands against Cloud ("Synced", "Sync · 3").
 * It looks once when Studio opens and after every sync, never on a timer: comparing downloads
 * Cloud's copy of the code.
 */
import { useEffect } from "react";
import { useStore } from "../lib/store";
import { cloudLinkAvailable } from "../lib/sync/cloudLink";
import { refreshSyncStatus, useSyncStatus } from "../lib/sync/engine";
import { cx } from "../ui/controls";
import { Icon } from "../ui/Icon";

let looked = false;

export function CloudPill() {
  const s = useStore();
  const st = useSyncStatus();
  const available = cloudLinkAvailable();
  const dialogOpen = s.ui.cloudSyncOpen;

  useEffect(() => {
    if (!available || looked) return;
    looked = true;
    void refreshSyncStatus();
  }, [available]);

  // After the dialog closes, the status is fresh again (runSync looks too; this covers linking).
  useEffect(() => {
    if (available && !dialogOpen && looked) void refreshSyncStatus();
  }, [available, dialogOpen]);

  if (!available || st.phase === "unavailable") return null;
  const open = () => s.setUi({ cloudSyncOpen: true });

  let label = "Go live";
  let tip = "Put this site on OvertCMS Cloud";
  let count: number | null = null;
  let tone: "" | "warn" | "ok" = "";
  if (st.link) {
    tip = `${st.link.siteName} on OvertCMS Cloud`;
    if (st.phase === "checking" || st.phase === "loading") label = "Cloud";
    else if (st.phase === "signed-out") {
      label = "Cloud";
      tip = "Sign in to OvertCMS Cloud to sync";
      tone = "warn";
    } else if (st.phase === "error") {
      label = "Cloud";
      tip = st.error ?? "Could not compare with Cloud";
      tone = "warn";
    } else if (st.summary) {
      const n = st.summary.toCloud + st.summary.toHere + st.summary.conflicts;
      if (n === 0) {
        label = "Synced";
        tone = "ok";
        tip = `Same as ${st.link.siteName} on Cloud`;
      } else {
        label = "Sync";
        count = n;
        tone = st.summary.conflicts ? "warn" : "";
        tip = [st.summary.toCloud && `${st.summary.toCloud} to send`, st.summary.toHere && `${st.summary.toHere} to bring here`, st.summary.conflicts && `${st.summary.conflicts} changed on both sides`].filter(Boolean).join(" · ");
      }
    } else label = "Cloud";
  }

  return (
    <button type="button" className={cx("cloud-pill", tone && `cloud-pill-${tone}`)} onClick={open} data-tip={tip} data-cloud-pill={st.link ? st.phase : "unlinked"}>
      {st.phase === "checking" ? <span className="spinner" /> : <Icon name="cloud" size={14} />}
      <span>{label}</span>
      {count !== null && <span className="num">· {count}</span>}
    </button>
  );
}
