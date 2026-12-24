/** A form in the site's code: its address, and a form that works, as plain HTML or with fetch. */
import { useState } from "react";
import { desktopInfo } from "../../desktop/desktop";
import { activeCloudProject, isCloudMode } from "../../lib/cloud";
import { fetchSnippet, formAddress, htmlSnippet, isLoopback } from "../../lib/forms";
import { store } from "../../lib/store";
import type { Form } from "../../lib/types";
import { CodeViewer } from "../../ui/CodeViewer";
import { FieldShell, Modal, Segmented } from "../../ui/controls";
import { Icon } from "../../ui/Icon";
import { CopyValue } from "../settings/kit";

/** Where visitors' browsers reach this site's Delivery API: Cloud's address, the Core the app is connected to, or this page's own server. */
export function publicBase(): string {
  const cloud = isCloudMode() ? activeCloudProject()?.deliveryUrl : undefined;
  return cloud || desktopInfo()?.connection?.coreUrl || location.origin;
}

/** The site to name in the address; Core's default site needs none. */
export const publicSite = () => (store.slug && store.slug !== store.defaultSite ? store.slug : null);

export function EmbedDialog({ form, onClose }: { form: Form; onClose: () => void }) {
  const [kind, setKind] = useState<"html" | "fetch">("html");
  const base = publicBase();
  const site = publicSite();
  const address = formAddress(base, form.slug, site);
  return (
    <Modal title="Use on the site" onClose={onClose} width={620}>
      <div className="fm-embed" data-form-embed={form.slug}>
        <FieldShell label="Address" aside="POST">
          <CopyValue value={address} label="form address" />
        </FieldShell>
        {isLoopback(address) && (
          <p className="fm-callout">
            <Icon name="help" size={14} />
            <span>This address works on this computer only. The published site posts to its own.</span>
          </p>
        )}
        {form.settings?.requireApiKey && (
          <p className="fm-callout warn">
            <Icon name="warning" size={14} />
            <span>This form needs an API key, so post from a server. Never put the key in a page.</span>
          </p>
        )}
        <CodeViewer
          label={kind === "html" ? "HTML" : "JavaScript"}
          text={kind === "html" ? htmlSnippet(form, base, site) : fetchSnippet(form, base, site)}
          maxHeight={340}
          toolbar={
            <Segmented
              size="sm"
              label="Code"
              value={kind}
              onChange={setKind}
              options={[
                { value: "html", label: "HTML" },
                { value: "fetch", label: "With fetch" },
              ]}
            />
          }
        />
      </div>
    </Modal>
  );
}
