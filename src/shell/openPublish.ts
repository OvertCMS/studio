/**
 * The one way every Publish button, shortcut and menu item opens publishing. A site on this computer
 * goes online through its Cloud dialog (desktop/CloudSync.tsx). Everything else has the queue of
 * staged changes (shell/Publish.tsx), which on its own puts nothing of a local site online.
 */
import { isLocalCore } from "../desktop/desktop";
import { store } from "../lib/store";
import { cloudLinkAvailable } from "../lib/sync/cloudLink";
import { isWorkspaceAvailable } from "../lib/workspace";

/** Only a site whose code is here can be sent to Cloud: a Core without its folder keeps the queue. */
export const publishesToCloud = () => cloudLinkAvailable() && (isLocalCore() || isWorkspaceAvailable());

export function openPublish() {
  store.setUi(publishesToCloud() ? { cloudSyncOpen: true } : { publishOpen: true });
}
