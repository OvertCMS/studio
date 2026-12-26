/**
 * The account button at the foot of the sidebar (a coloured initial, the name and the role) and
 * its menu: the email, Settings, Appearance (System, Light, Dark), Keyboard
 * shortcuts, Help & docs, then Sign out. Password, two-step sign-in, security keys and signing out
 * everywhere live in Settings › Account.
 */
import { useEffect, useRef, useState } from "react";
import { canvasApi } from "../desktop/browser";
import { isDesktop, isLocalCore, showConnect } from "../desktop/desktop";
import { checkForUpdates, downloadUpdate, installUpdate, useAppUpdate } from "../desktop/updates";
import { auth, ApiError, type WebAuthnCredential } from "../lib/api";
import { isCloudMode, logoutCloud, useCloud } from "../lib/cloud";
import { ROLES } from "../lib/permissions";
import { formatShortcut } from "../lib/shortcuts";
import { store, useStore } from "../lib/store";
import { cloudLink, useCloudLinkUser } from "../lib/sync/cloudLink";
import { refreshSyncStatus } from "../lib/sync/engine";
import { fromB64, toB64, webauthnSupported } from "../lib/webauthn";
import { navigate } from "../router";
import { Confirm } from "../pages/settings/kit";
import { Avatar } from "../ui/Avatar";
import { Button, FieldShell, Popover, Skeleton, cx } from "../ui/controls";
import { Icon } from "../ui/Icon";
import { clearCloudRuntime } from "./cloudSession";
import { setUiTheme, uiTheme, type UiTheme } from "./uiTheme";
import { scaled } from "../ui/scale";

export const DOCS_URL = "https://docs.overtcms.com";

export async function signOut() {
  if (isLocalCore()) {
    await cloudLink.logout();
    void refreshSyncStatus();
    store.toast("Signed out.", "success");
    return;
  }
  await store.flush().catch(() => undefined);
  if (isDesktop()) await canvasApi.hideAll().catch(() => undefined);
  if (isCloudMode()) {
    await logoutCloud().catch(() => undefined);
    clearCloudRuntime();
  } else {
    await auth.logout().catch(() => undefined);
  }
  window.location.reload();
}

/** Ends every session of this account (every device), then this one. */
export async function signOutEverywhere() {
  await store.flush().catch(() => undefined);
  try {
    await auth.logoutAll();
  } catch (err) {
    // The other devices are still signed in: say so, and stay here.
    if (!(err instanceof ApiError && err.cancelled)) store.toast(`Your devices were not signed out. ${err instanceof Error ? err.message : ""}`.trim(), "error");
    return;
  }
  window.location.reload();
}

export const roleName = (role: string | undefined) => ROLES.find((r) => r.value === role)?.label ?? (role ? role[0]!.toUpperCase() + role.slice(1) : "");

/** The name Studio shows for the signed-in account. */
export const displayName = (user: { displayName?: string; email?: string } | null | undefined) => user?.displayName || user?.email?.split("@")[0] || "Account";

const THEMES: { value: UiTheme; label: string; icon: string }[] = [
  { value: "system", label: "System", icon: "monitor" },
  { value: "light", label: "Light", icon: "sun" },
  { value: "dark", label: "Dark", icon: "moon" },
];

export function AccountMenu() {
  const s = useStore();
  const cloud = useCloud();
  const localCore = isLocalCore();
  const linkedUser = useCloudLinkUser();
  const appUpdate = useAppUpdate();
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const bar = useRef<HTMLButtonElement>(null);
  const [confirmUpdateBusy, setConfirmUpdateBusy] = useState<string | null>(null);
  const theme = uiTheme();

  // Quietly hydrate the user's OvertCMS publishing account in local-first Desktop mode.
  useEffect(() => {
    if (!localCore) return;
    void cloudLink.session().catch(() => null);
  }, [localCore]);

  const user = localCore
    ? linkedUser
      ? { displayName: linkedUser.name, email: linkedUser.email, role: undefined, avatarAssetId: undefined }
      : null
    : (s.user ?? (isCloudMode() && cloud.user ? { displayName: cloud.user.name, email: cloud.user.email, role: undefined, avatarAssetId: undefined } : null));
  const name = localCore && !linkedUser ? "Sign in" : displayName(user);
  const role = localCore ? "" : roleName(user?.role);
  const close = () => setAnchor(null);
  return (
    <>
      <button ref={bar} type="button" className="account-bar" aria-label={localCore && !linkedUser ? "Account: Not signed in" : `Account: ${name}${role ? `, ${role}` : ""}`} aria-haspopup="menu" aria-expanded={Boolean(anchor)} onClick={(e) => setAnchor(anchor ? null : e.currentTarget.getBoundingClientRect())} data-account>
        {localCore && !linkedUser ? (
          <span className="avatar avatar-signed-out" aria-hidden="true" data-avatar-signed-out="">
            <Icon name="user" size={12} />
          </span>
        ) : (
          <Avatar name={name} assetId={user?.avatarAssetId} />
        )}
        <span className="account-name">
          {name}
          {role && <span className="account-role">{role}</span>}
        </span>
        <Icon name="chevron-down" size={14} className="account-more" />
      </button>
      {anchor && (
        <Popover anchor={{ x: anchor.left, y: anchor.top, w: anchor.width, h: anchor.height }} onClose={close} within={bar} placement="top-start" className="menu account-menu" width={scaled(250)} label="Account">
          {user?.email ? (
            <div className="menu-email" data-tip={user.email} data-tip-overflow="">
              {user.email}
            </div>
          ) : localCore ? (
            <div className="menu-email">Not signed in</div>
          ) : null}
          {!(isCloudMode() && !cloud.activeProject) && (
            <button
              type="button"
              className="menu-item"
              onClick={() => {
                close();
                navigate("/settings");
              }}
              data-account-settings=""
            >
              <Icon name="settings" size={16} />
              <span>Settings</span>
              <kbd>{formatShortcut("⌘,")}</kbd>
            </button>
          )}
          {/* Appearance in the row itself: System, Light and Dark side by side; the menu stays open to show the change. */}
          <div className="menu-item menu-appearance" data-appearance="">
            <Icon name={THEMES.find((t) => t.value === theme)!.icon} size={16} />
            <span id="appearance-label">Appearance</span>
            <div className="appearance-seg" role="radiogroup" aria-labelledby="appearance-label" data-appearance-menu="">
              {THEMES.map((t) => (
                <button
                  key={t.value}
                  type="button"
                  role="radio"
                  aria-checked={theme === t.value}
                  aria-label={t.label}
                  data-tip={t.label}
                  className={cx(theme === t.value && "on")}
                  onClick={() => {
                    setUiTheme(t.value);
                    s.emit();
                  }}
                  data-theme-pick={t.value}
                >
                  <Icon name={t.icon} size={14} />
                </button>
              ))}
            </div>
          </div>
          <button
            type="button"
            className="menu-item"
            onClick={() => {
              s.setUi({ helpOpen: true });
              close();
            }}
          >
            <Icon name="keyboard" size={16} />
            <span>Keyboard shortcuts</span>
            <kbd>?</kbd>
          </button>
          <a className="menu-item" href={DOCS_URL} target="_blank" rel="noreferrer" onClick={close} data-help-docs="">
            <Icon name="help" size={16} />
            <span>Help &amp; docs</span>
            <Icon name="external" size={14} className="menu-chevron" />
          </a>
          {isDesktop() && (
            <button
              type="button"
              className="menu-item"
              disabled={appUpdate.status === "checking" || appUpdate.status === "downloading" || appUpdate.status === "installing"}
              onClick={() => {
                close();
                void (async () => {
                  try {
                    if (appUpdate.status === "available") {
                      await downloadUpdate();
                    } else if (appUpdate.status === "ready") {
                      await store.flush().catch(() => undefined);
                      const res = await installUpdate(false);
                      if (res.busy) {
                        setConfirmUpdateBusy(res.message || "Work is still in progress. Restarting stops it immediately.");
                      }
                    } else {
                      const snap = await checkForUpdates();
                      if (snap.status === "upToDate") s.toast(snap.message || "OvertCMS Studio is up to date.", "success");
                      else if (snap.status === "error" && snap.message) s.toast(snap.message, "info");
                    }
                  } catch (err) {
                    s.toast(err instanceof Error ? err.message : "Update check failed.", "error");
                  }
                })();
              }}
              data-account-update=""
            >
              <Icon name={appUpdate.status === "ready" ? "refresh" : "download"} size={16} />
              <span>
                {appUpdate.status === "checking"
                  ? "Checking for updates…"
                  : appUpdate.status === "downloading"
                    ? `Downloading${typeof appUpdate.percent === "number" ? ` ${appUpdate.percent}%` : "…"}`
                    : appUpdate.status === "ready"
                      ? `Restart to update${appUpdate.version ? ` (v${appUpdate.version})` : ""}`
                      : appUpdate.status === "available"
                        ? `Update to v${appUpdate.version ?? ""}`.trim()
                        : "Check for updates"}
              </span>
            </button>
          )}
          {isCloudMode() && cloud.activeProject?.adminUrl && /^https?:\/\//i.test(cloud.activeProject.adminUrl) && (
            <a className="menu-item" href={cloud.activeProject.adminUrl} target="_blank" rel="noreferrer" onClick={close} data-open-default-admin="">
              <Icon name="globe" size={16} />
              <span>Open content admin</span>
              <Icon name="external" size={14} className="menu-chevron" />
            </a>
          )}
          {isCloudMode() && (
            <a className="menu-item" href={cloud.appUrl} target="_blank" rel="noreferrer" onClick={close} data-open-cloud="">
              <Icon name="layers" size={16} />
              <span>OvertCMS Cloud</span>
              <Icon name="external" size={14} className="menu-chevron" />
            </a>
          )}
          <div className="menu-sep" />
          {isDesktop() && !localCore && (
            <button
              type="button"
              className="menu-item"
              onClick={() => {
                close();
                void store.flush().catch(() => undefined).then(showConnect);
              }}
              data-switch-connection=""
            >
              <Icon name="swap" size={16} />
              <span>Switch connection…</span>
            </button>
          )}
          {localCore && !linkedUser ? (
            <button
              type="button"
              className="menu-item"
              onClick={() => {
                close();
                s.setUi({ signInOpen: true });
              }}
              data-sign-in=""
            >
              <Icon name="user" size={16} />
              <span>Sign in</span>
            </button>
          ) : (
            <button
              type="button"
              className="menu-item"
              onClick={() => {
                close();
                void signOut();
              }}
              data-sign-out
            >
              <Icon name="logout" size={16} />
              <span>Sign out</span>
            </button>
          )}
        </Popover>
      )}
      {confirmUpdateBusy && (
        <Confirm
          title="Restart to update?"
          action="Restart now"
          danger
          onClose={() => setConfirmUpdateBusy(null)}
          onConfirm={() => {
            setConfirmUpdateBusy(null);
            void installUpdate(true).catch((err) => s.toast(err instanceof Error ? err.message : "Could not install update.", "error"));
          }}
        >
          {confirmUpdateBusy}
        </Confirm>
      )}
    </>
  );
}

/** Current password, then the new one twice. Settings › Account. */
export function ChangePasswordForm({ onDone, onCancel }: { onDone: () => void; onCancel?: () => void }) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [again, setAgain] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (next !== again) {
      setError("The new passwords are not the same.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await auth.changePassword({ currentPassword: current, newPassword: next });
      store.toast("Password changed.", "success");
      setCurrent("");
      setNext("");
      setAgain("");
      onDone();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not change the password.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className={cx("form", busy && "busy")} onSubmit={submit} data-change-password>
      <FieldShell label="Current password" htmlFor="pw-current">
        <input id="pw-current" className="input" type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} required />
      </FieldShell>
      <FieldShell label="New password" htmlFor="pw-new" help="At least 12 characters.">
        <input id="pw-new" className="input" type="password" autoComplete="new-password" value={next} minLength={12} onChange={(e) => setNext(e.target.value)} required />
      </FieldShell>
      <FieldShell label="New password again" htmlFor="pw-again">
        <input id="pw-again" className="input" type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} required />
      </FieldShell>
      {error && <p className="form-error">{error}</p>}
      <div className="form-actions">
        {onCancel && (
          <Button kind="ghost" onClick={onCancel}>
            Cancel
          </Button>
        )}
        <Button kind="primary" type="submit" disabled={busy}>
          {busy ? "Saving…" : "Change password"}
        </Button>
      </div>
    </form>
  );
}

const why = (err: unknown, fallback: string) => (err instanceof Error && err.message ? err.message : fallback);
/** The account's security keys, a way to add one and to remove each. Settings › Account. */
export function SecurityKeysBody({ onDone }: { onDone?: () => void }) {
  const s = useStore();
  const [keys, setKeys] = useState<WebAuthnCredential[] | null>(null);
  const [label, setLabel] = useState("Security key");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState<WebAuthnCredential | null>(null);
  const supported = webauthnSupported();
  const load = () =>
    auth.keys().then(
      (r) => setKeys(r.credentials ?? []),
      (err: unknown) => setError(why(err, "Could not read your security keys.")),
    );
  useEffect(() => {
    void load();
  }, []);

  const guarded = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      if (err instanceof ApiError && err.cancelled) return;
      if (err instanceof DOMException && err.name === "NotAllowedError") setError("The security key did not answer, or the request was cancelled.");
      else setError(why(err, "That did not work."));
    } finally {
      setBusy(false);
    }
  };

  const add = () =>
    guarded(async () => {
      const user = s.user;
      if (!user) throw new Error("Sign in again first.");
      const begin = await auth.keyBegin();
      const cred = (await navigator.credentials.create({
        publicKey: {
          challenge: fromB64(begin.challenge),
          rp: { name: s.site?.name ?? "OvertCMS", ...(begin.rpId ? { id: begin.rpId } : {}) },
          user: { id: new TextEncoder().encode(user.id), name: user.email, displayName: user.displayName || user.email },
          pubKeyCredParams: [{ type: "public-key", alg: -7 }],
          authenticatorSelection: { userVerification: "preferred", residentKey: "discouraged" },
          excludeCredentials: (keys ?? []).map((k) => ({ type: "public-key" as const, id: fromB64(k.credentialId) })),
          attestation: "none",
          timeout: 60000,
        },
      })) as PublicKeyCredential | null;
      if (!cred) throw new Error("No security key answered.");
      const r = cred.response as AuthenticatorAttestationResponse;
      const spki = r.getPublicKey();
      if (!spki) throw new Error("This security key is not supported. Try another one.");
      await auth.keyFinish({
        label: label.trim() || "Security key",
        credentialId: toB64(cred.rawId),
        clientDataJson: toB64(r.clientDataJSON),
        authenticatorData: toB64(r.getAuthenticatorData()),
        publicKeySpki: toB64(spki),
      });
      s.toast("Security key added. Use it at the second sign-in step.", "success");
      setLabel("Security key");
      await load();
    });

  const remove = (k: WebAuthnCredential) =>
    guarded(async () => {
      await auth.keyDelete(k.id);
      s.toast(`${k.label || "Security key"} removed.`, "success");
      await load();
    });

  return (
    <div className="form" data-keys>
      {removing && (
        <Confirm
          title={`Remove ${removing.label || "this security key"}?`}
          action="Remove key"
          onClose={() => setRemoving(null)}
          onConfirm={async () => {
            await remove(removing);
            setRemoving(null);
          }}
        >
          It can no longer confirm your sign-ins. You can add it again later.
        </Confirm>
      )}
      {keys === null && !error ? (
        <Skeleton rows={2} />
      ) : keys && keys.length > 0 ? (
        <ul className="key-list">
          {keys.map((k) => (
            <li key={k.id} data-key-row>
              <Icon name="lock" size={16} />
              <span>
                <strong>{k.label || "Security key"}</strong>
                <small className="muted">{k.lastUsedAt ? `Last used ${new Date(k.lastUsedAt).toLocaleDateString()}` : `Added ${new Date(k.createdAt).toLocaleDateString()}, not used yet`}</small>
              </span>
              <Button kind="ghost" size="sm" icon="trash" data-tip="Remove" aria-label={`Remove ${k.label || "security key"}`} disabled={busy} onClick={() => setRemoving(k)} />
            </li>
          ))}
        </ul>
      ) : (
        keys && <p className="muted">No security keys</p>
      )}
      {supported ? (
        <>
          <FieldShell label="Name" htmlFor="key-label">
            <input id="key-label" className="input" value={label} maxLength={60} placeholder="YubiKey" onChange={(e) => setLabel(e.target.value)} />
          </FieldShell>
          {error && <p className="form-error">{error}</p>}
          <div className="form-actions">
            {onDone && (
              <Button kind="ghost" onClick={onDone}>
                Done
              </Button>
            )}
            <Button kind="primary" icon="plus" disabled={busy} onClick={() => void add()} data-add-key>
              {busy ? "Waiting for the key…" : "Add a security key"}
            </Button>
          </div>
        </>
      ) : (
        <p className="muted">{isDesktop() ? "Security keys are not supported in the app" : "Not supported in this browser"}</p>
      )}
    </div>
  );
}
