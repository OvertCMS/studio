/**
 * The desktop app's first screen, and the one "Switch connection" opens: where Studio's sites are.
 * OvertCMS Cloud (sign in next), or a Core the person runs, with the folder of the site's code on
 * this computer so Studio builds and previews it here. The same quiet column as signing in.
 */
import { useEffect, useState } from "react";
import { CloudApiError, type CloudStudioSite, type CloudUser } from "../lib/cloud";
import { cloudLink } from "../lib/sync/cloudLink";
import { OAuthButtons, useCloudOAuth } from "../shell/Auth";
import { Button, FieldShell, cx } from "../ui/controls";
import { Icon } from "../ui/Icon";
import { Select } from "../ui/Select";
import { desktop, DesktopError, restartStudio, type DesktopConnection, type DesktopState, type PickedFolder } from "./desktop";

const message = (err: unknown, fallback: string) => (err instanceof DesktopError || err instanceof Error ? err.message : fallback);

function ErrorLine({ error }: { error: string | null }) {
  if (!error) return null;
  return (
    <p className="form-error" role="alert">
      {error}
    </p>
  );
}

function Frame({ title, lead, children }: { title: string; lead?: string; children: React.ReactNode }) {
  return (
    <main className="auth" data-desktop-connect="">
      <div className="auth-card">
        <h1 className={cx("auth-title", !lead && "auth-title-solo")}>{title}</h1>
        {lead && <p className="auth-lead">{lead}</p>}
        {children}
      </div>
    </main>
  );
}

const detail = (c: DesktopConnection) => (c.kind === "cloud" ? "overtcms.com" : c.builtin ? "Built-in local engine" : [c.coreUrl?.replace(/^https?:\/\//, ""), c.folderName].filter(Boolean).join(" · "));

export function Connect() {
  const [state, setState] = useState<DesktopState | null>(null);
  const [step, setStep] = useState<"choose" | "core" | "clone">("choose");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void desktop.state().then(setState, (err: unknown) => setError(message(err, "Studio could not read its connections.")));
  }, []);

  const use = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      restartStudio();
    } catch (err) {
      setError(message(err, "That did not work."));
      setBusy(false);
    }
  };

  if (step === "core") return <CoreForm onBack={() => setStep("choose")} />;
  if (step === "clone") {
    const builtinCore = state?.connections.find((c) => c.builtin && c.coreUrl)?.coreUrl;
    const defaultCore = builtinCore ?? state?.connections.find((c) => c.kind === "core" && c.coreUrl)?.coreUrl ?? "http://127.0.0.1:8080";
    return <CloneCloudForm defaultCoreUrl={defaultCore} hasBuiltinCore={Boolean(builtinCore)} onBack={() => setStep("choose")} />;
  }

  const saved = state?.connections ?? [];
  const forget = async (id: string) => {
    setError(null);
    try {
      const next = await desktop.forget(id);
      // Forgetting the one in use leaves Studio on another, or on this screen.
      if (id === state?.active) restartStudio();
      else setState(next);
    } catch (err) {
      setError(message(err, "Could not forget that connection."));
    }
  };

  return (
    <Frame title="OvertCMS Studio" lead={saved.length ? "Choose where your sites are." : "Connect Studio to your sites."}>
      {saved.length > 0 && (
        <>
          <ul className="connect-list" data-connections="">
            {saved.map((c) => (
              <li key={c.id} className={cx("connect-row", c.id === state?.active && "on")}>
                <button type="button" className="connect-use" disabled={busy} onClick={() => void use(() => desktop.activate(c.id))} data-connection={c.id}>
                  <Icon name={c.kind === "cloud" ? "cloud" : "server"} size={16} />
                  <span className="connect-text">
                    <span className="connect-name">{c.name}</span>
                    <span className="connect-detail">{detail(c)}</span>
                  </span>
                  {c.id === state?.active && <Icon name="check" size={14} className="connect-check" />}
                </button>
                {!c.builtin && (
                  <button type="button" className="icon-btn connect-forget" aria-label={`Forget ${c.name}`} data-tip="Forget" disabled={busy} onClick={() => void forget(c.id)}>
                    <Icon name="x" size={14} />
                  </button>
                )}
              </li>
            ))}
          </ul>
          <div className="auth-divider" aria-hidden="true">
            <span>or add</span>
          </div>
        </>
      )}
      <div className="auth-oauth">
        <Button kind="outline" className="auth-oauth-btn" disabled={busy} onClick={() => setStep("core")} data-connect="core">
          <Icon name="server" size={16} />
          <span>Your own Core</span>
        </Button>
        <Button kind="outline" className="auth-oauth-btn" disabled={busy} onClick={() => setStep("clone")} data-connect="clone">
          <Icon name="download" size={16} />
          <span>Import a published site</span>
        </Button>
      </div>
      <ErrorLine error={error} />
    </Frame>
  );
}

function CoreForm({ onBack }: { onBack: () => void }) {
  const [coreUrl, setCoreUrl] = useState("");
  const [folder, setFolder] = useState<PickedFolder | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const pick = async () => {
    setError(null);
    try {
      const picked = await desktop.pickFolder();
      if (!picked.path) return;
      setFolder(picked);
      if (picked.folder && !picked.folder.isSite) setError("That folder has no Astro site in it. Choose the folder with your site's package.json.");
    } catch (err) {
      setError(message(err, "Could not open the folder picker."));
    }
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await desktop.addCore(coreUrl.trim(), folder?.path ?? undefined);
      restartStudio();
    } catch (err) {
      setError(message(err, "Could not connect to that Core."));
      setBusy(false);
    }
  };

  const name = folder?.folder?.name;
  return (
    <Frame title="Your own Core" lead="Studio edits your content on your Core, and builds and previews your site's code on this computer.">
      <form className={cx("form", busy && "busy")} onSubmit={submit} data-connect-core="">
        <FieldShell label="Core address" htmlFor="dc-core">
          <input id="dc-core" name="core" className="input" type="text" inputMode="url" autoComplete="url" spellCheck={false} placeholder="https://cms.example.com" value={coreUrl} onChange={(e) => setCoreUrl(e.target.value)} required autoFocus />
        </FieldShell>
        <FieldShell label="Site folder" help="The folder with your site's code. Without one, Studio edits content only." htmlFor="dc-folder">
          <button id="dc-folder" type="button" className={cx("input", "connect-folder", !name && "unset")} onClick={() => void pick()} data-pick-folder="">
            <Icon name="folder" size={14} />
            <span>{name ?? "Choose a folder…"}</span>
          </button>
        </FieldShell>
        {folder?.folder && folder.folder.isSite && !folder.folder.installed && <p className="connect-note">Packages are not installed yet — Studio will install them automatically when it opens.</p>}
        <ErrorLine error={error} />
        <Button kind="primary" type="submit" disabled={busy || !coreUrl.trim()} className="auth-submit">
          {busy ? "Connecting…" : "Connect"}
        </Button>
        <div className="auth-links">
          <button type="button" className="link-btn" onClick={onBack}>
            Back
          </button>
        </div>
      </form>
    </Frame>
  );
}

function CloneCloudForm({ defaultCoreUrl, hasBuiltinCore, onBack }: { defaultCoreUrl: string; hasBuiltinCore: boolean; onBack: () => void }) {
  const [checking, setChecking] = useState(true);
  const [user, setUser] = useState<CloudUser | null>(null);
  const [sites, setSites] = useState<CloudStudioSite[]>([]);
  const [siteKey, setSiteKey] = useState("");
  const [folder, setFolder] = useState<PickedFolder | null>(null);
  const [coreUrl, setCoreUrl] = useState(defaultCoreUrl);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadCloud = async () => {
    setChecking(true);
    setError(null);
    try {
      const me = await cloudLink.session();
      setUser(me);
      if (me) {
        const list = await cloudLink.sites();
        const running = list.filter((s) => s.status === "running");
        setSites(running);
        setSiteKey(running[0]?.key ?? "");
      }
    } catch (err) {
      setError(message(err, "Could not reach OvertCMS Cloud."));
    } finally {
      setChecking(false);
    }
  };

  useEffect(() => {
    void loadCloud();
  }, []);

  const oauth = useCloudOAuth(
    () => void loadCloud(),
    setError,
    { providers: () => cloudLink.providers(), complete: (c, v, r) => cloudLink.completeOAuth(c, v, r) },
  );

  const login = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await cloudLink.login(email, password);
      await loadCloud();
    } catch (err) {
      setError(err instanceof CloudApiError && (err.status === 400 || err.status === 401) ? "That email and password do not match." : message(err, "Could not sign in."));
    } finally {
      setBusy(false);
    }
  };

  const pick = async () => {
    setError(null);
    try {
      const picked = await desktop.pickFolder();
      if (picked.path) setFolder(picked);
    } catch (err) {
      setError(message(err, "Could not open the folder picker."));
    }
  };

  const clone = async (e: React.FormEvent) => {
    e.preventDefault();
    const site = sites.find((x) => x.key === siteKey);
    if (!site || !folder?.path) return;
    setBusy(true);
    setError(null);
    try {
      setStatus("Downloading site files…");
      const zip = await cloudLink.exportZip(site.projectId, site.siteSlug);
      setStatus("Unpacking into folder and linking…");
      await desktop.cloneSite(
        {
          dir: folder.path,
          coreUrl: coreUrl.trim(),
          projectId: site.projectId,
          projectName: site.projectName,
          siteSlug: site.siteSlug,
          siteName: site.name,
          liveUrl: site.liveSiteUrl,
          deliveryUrl: site.deliveryUrl,
        },
        zip,
      );
      restartStudio();
    } catch (err) {
      setError(message(err, "Could not clone that site."));
      setStatus(null);
      setBusy(false);
    }
  };

  if (checking) {
    return (
      <Frame title="Import a published site" lead="Checking your account…">
        <div className="sync-loading" role="status">
          <span className="spinner" />
        </div>
        <div className="auth-links">
          <button type="button" className="link-btn" onClick={onBack}>
            Back
          </button>
        </div>
      </Frame>
    );
  }

  if (!user) {
    const disabled = busy || oauth.busy !== null;
    return (
      <Frame title="Import a published site" lead="Sign in to download a published site onto this computer.">
        <OAuthButtons busy={oauth.busy} pending={oauth.pending} disabled={disabled} onPick={(p) => void oauth.begin(p)} />
        {oauth.pending && (
          <p className="auth-pending" role="status">
            Finish signing in in your browser, then come back here.{" "}
            <button type="button" className="link-btn" onClick={oauth.cancel}>
              Cancel
            </button>
          </p>
        )}
        <div className="auth-divider" aria-hidden="true">
          <span>or</span>
        </div>
        <form className={cx("form", disabled && "busy")} onSubmit={login}>
          <FieldShell label="Email" htmlFor="clone-email">
            <input id="clone-email" className="input" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required />
          </FieldShell>
          <FieldShell label="Password" htmlFor="clone-password">
            <input id="clone-password" className="input" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
          </FieldShell>
          <ErrorLine error={error} />
          <Button kind="primary" type="submit" disabled={disabled} className="auth-submit">
            {busy ? "Signing in…" : "Sign in"}
          </Button>
          <div className="auth-links">
            <button type="button" className="link-btn" onClick={onBack}>
              Back
            </button>
          </div>
        </form>
      </Frame>
    );
  }

  return (
    <Frame title="Import a published site" lead={`Signed in as ${user.email}. Download a published site to edit locally and publish updates.`}>
      <form className={cx("form", busy && "busy")} onSubmit={clone} data-connect-clone="">
        <FieldShell label="Published site" htmlFor="clone-site">
          <Select
            id="clone-site"
            value={siteKey}
            placeholder={sites.length ? "Choose a site" : "No published sites found"}
            disabled={!sites.length || busy}
            options={sites.map((x) => ({ value: x.key, label: x.name, meta: `${x.projectName} · ${x.siteSlug}` }))}
            onChange={setSiteKey}
          />
        </FieldShell>
        <FieldShell label="Save into folder" help="Empty folder is used directly; otherwise a subfolder is created for the site." htmlFor="clone-folder">
          <button id="clone-folder" type="button" className={cx("input", "connect-folder", !folder?.path && "unset")} onClick={() => void pick()} disabled={busy} data-pick-folder="">
            <Icon name="folder" size={14} />
            <span>{folder?.folder?.name ?? "Choose a folder…"}</span>
          </button>
        </FieldShell>
        {!hasBuiltinCore && (
          <FieldShell label="Local Core address" htmlFor="clone-core">
            <input id="clone-core" className="input" type="text" inputMode="url" spellCheck={false} placeholder="http://127.0.0.1:8080" value={coreUrl} onChange={(e) => setCoreUrl(e.target.value)} required />
          </FieldShell>
        )}
        {status && <p className="connect-note">{status}</p>}
        <ErrorLine error={error} />
        <Button kind="primary" type="submit" disabled={busy || !siteKey || !folder?.path || !coreUrl.trim()} className="auth-submit">
          {busy ? "Importing…" : "Import and open"}
        </Button>
        <div className="auth-links">
          <button type="button" className="link-btn" onClick={onBack} disabled={busy}>
            Back
          </button>
        </div>
      </form>
    </Frame>
  );
}

/** "Switch connection" on the screens before Studio opens (signing in, Core not reachable). */
export function SwitchConnectionLink({ onSwitch }: { onSwitch: () => void }) {
  return (
    <button type="button" className="link-btn" onClick={onSwitch} data-switch-connection="">
      Switch connection
    </button>
  );
}
