/**
 * The desktop app's first screen, and the one "Switch connection" opens: where Studio's sites are.
 * OvertCMS Cloud (sign in next), or a Core the person runs, with the folder of the site's code on
 * this computer so Studio builds and previews it here. The same quiet column as signing in.
 */
import { useEffect, useState } from "react";
import { Button, FieldShell, cx } from "../ui/controls";
import { Icon } from "../ui/Icon";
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

const detail = (c: DesktopConnection) => (c.kind === "cloud" ? "overtcms.com" : [c.coreUrl?.replace(/^https?:\/\//, ""), c.folderName].filter(Boolean).join(" · "));

export function Connect() {
  const [state, setState] = useState<DesktopState | null>(null);
  const [step, setStep] = useState<"choose" | "core">("choose");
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
                <button type="button" className="icon-btn connect-forget" aria-label={`Forget ${c.name}`} data-tip="Forget" disabled={busy} onClick={() => void forget(c.id)}>
                  <Icon name="x" size={14} />
                </button>
              </li>
            ))}
          </ul>
          <div className="auth-divider" aria-hidden="true">
            <span>or add</span>
          </div>
        </>
      )}
      <div className="auth-oauth">
        {!saved.some((c) => c.kind === "cloud") && (
          <Button kind="outline" className="auth-oauth-btn" disabled={busy} onClick={() => void use(() => desktop.addCloud())} data-connect="cloud">
            <Icon name="cloud" size={16} />
            <span>OvertCMS Cloud</span>
          </Button>
        )}
        <Button kind="outline" className="auth-oauth-btn" disabled={busy} onClick={() => setStep("core")} data-connect="core">
          <Icon name="server" size={16} />
          <span>Your own Core</span>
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
        {folder?.folder && folder.folder.isSite && !folder.folder.installed && <p className="connect-note">Run npm install in this folder once, so Studio can build it.</p>}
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

/** "Switch connection" on the screens before Studio opens (signing in, Core not reachable). */
export function SwitchConnectionLink({ onSwitch }: { onSwitch: () => void }) {
  return (
    <button type="button" className="link-btn" onClick={onSwitch} data-switch-connection="">
      Switch connection
    </button>
  );
}
