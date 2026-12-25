/**
 * Accounts: first-run setup, sign-in (password, then a second step by authenticator code,
 * security key or recovery code), single sign-on, forgotten and reset passwords, accepting an
 * invitation, and the authenticator enrolment an organisation can require. One quiet column, in
 * the site's colours.
 */
import { useEffect, useRef, useState } from "react";
import { ApiError, auth, type AuthResult, type AuthStatus } from "../lib/api";
import { CloudApiError, cloudState, completeDesktopCloudOAuth, fetchCloudOAuthProviders, loginCloud, logoutCloud, startCloudOAuth, type CloudOAuthProvider, type CloudOAuthProviders } from "../lib/cloud";
import { onDesktopEvent } from "../desktop/browser";
import { cloudAuth, isDesktop } from "../desktop/desktop";
import { SwitchConnectionLink } from "../desktop/Connect";
import { signChallenge } from "../lib/webauthn";
import type { User } from "../lib/types";
import { Button, FieldShell, cx, useDismiss } from "../ui/controls";
import { Icon } from "../ui/Icon";
import { QrCode } from "../ui/QrCode";

// The sign-in screens are one quiet, centred column: a title, a line, the form. No logo.
function Frame({ title, lead, children }: { siteName: string; title: string; lead: string; children: React.ReactNode }) {
  return (
    <main className="auth">
      <div className="auth-card">
        <h1 className="auth-title">{title}</h1>
        <p className="auth-lead">{lead}</p>
        {children}
      </div>
    </main>
  );
}

const message = (err: unknown, fallback: string) => (err instanceof ApiError ? err.message : err instanceof Error ? err.message : fallback);

const SSO_ERRORS: Record<string, string> = {
  invalid_token: "That sign-in link has expired or was already used. Open Studio again from your dashboard.",
  managed_sso_disabled: "Dashboard sign-in is not enabled on this server.",
};

function ErrorLine({ error }: { error: string | null }) {
  if (!error) return null;
  return (
    <p className="form-error" role="alert">
      {error}
    </p>
  );
}

// base64url <-> bytes, for security keys.
export { fromB64, toB64 } from "../lib/webauthn";

export function SignIn({ siteName, status, onDone, onForgot, onSwitch }: { siteName: string; status: AuthStatus | null; onDone: (user: User | undefined, res?: AuthResult) => void; onForgot: () => void; onSwitch?: () => void }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(() => {
    const code = new URLSearchParams(location.search).get("sso_error");
    return code ? (SSO_ERRORS[code] ?? `Single sign-on did not work (${code.replace(/[^a-z0-9_]/gi, "")}).`) : null;
  });
  const [busy, setBusy] = useState(false);
  const [mfa, setMfa] = useState<{ token: string; methods: string[] } | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await auth.login({ email: email.trim(), password });
      if (res.mfaRequired && res.mfaChallengeToken) {
        setMfa({ token: res.mfaChallengeToken, methods: res.mfaMethods ?? ["totp"] });
        return;
      }
      onDone(res.user, res);
    } catch (err) {
      setError(err instanceof ApiError && (err.status === 401 || err.status === 400) ? "That email and password do not match." : message(err, "Could not sign in."));
    } finally {
      setBusy(false);
    }
  };

  const sso = async () => {
    setBusy(true);
    setError(null);
    try {
      const { authUrl } = await auth.oidcStart();
      if (!/^https?:\/\//i.test(authUrl)) throw new Error("Single sign-on is not set up correctly.");
      location.assign(authUrl);
    } catch (err) {
      setError(message(err, "Single sign-on is not available."));
      setBusy(false);
    }
  };

  if (mfa) return <SecondStep siteName={siteName} challenge={mfa} onDone={onDone} onBack={() => setMfa(null)} />;

  return (
    <Frame siteName={siteName} title="hi, welcome back" lead={`Sign in to edit ${siteName}.`}>
      <form className={cx("form", busy && "busy")} onSubmit={submit} data-sign-in>
        <FieldShell label="Email" htmlFor="si-email">
          <input id="si-email" name="email" className="input" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus />
        </FieldShell>
        <FieldShell label="Password" htmlFor="si-password">
          <input id="si-password" name="password" className="input" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
        </FieldShell>
        <ErrorLine error={error} />
        <Button kind="primary" type="submit" disabled={busy} className="auth-submit">
          {busy ? "Signing in…" : "Sign in"}
        </Button>
        {status?.oidcEnabled && !isDesktop() && (
          <Button kind="outline" disabled={busy} className="auth-submit" onClick={() => void sso()} data-sso>
            Sign in with single sign-on
          </Button>
        )}
        <div className="auth-links">
          {status?.passwordResetEnabled !== false && (
            <button type="button" className="link-btn" onClick={onForgot}>
              Forgot your password?
            </button>
          )}
          {status?.managed?.dashboardUrl && /^https:\/\//.test(status.managed.dashboardUrl) && !isDesktop() && (
            <a className="link-btn" href={status.managed.dashboardUrl}>
              Open from your dashboard
            </a>
          )}
          {onSwitch && <SwitchConnectionLink onSwitch={onSwitch} />}
        </div>
      </form>
    </Frame>
  );
}

/** The second step of signing in: an authenticator code, a security key or a recovery code. */
function SecondStep({ siteName, challenge, onDone, onBack }: { siteName: string; challenge: { token: string; methods: string[] }; onDone: (user: User | undefined, res?: AuthResult) => void; onBack: () => void }) {
  const methods = challenge.methods;
  const [method, setMethod] = useState<"totp" | "recovery_code" | "webauthn">(methods.includes("totp") ? "totp" : methods.includes("webauthn") ? "webauthn" : "recovery_code");
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const verify = async (e?: React.FormEvent) => {
    e?.preventDefault();
    setBusy(true);
    setError(null);
    try {
      let res: AuthResult;
      if (method === "webauthn") {
        const begin = await auth.webauthnBegin(challenge.token);
        res = await auth.verifyMfa({ mfaChallengeToken: challenge.token, method: "webauthn", webauthn: await signChallenge(begin) });
      } else if (method === "totp") res = await auth.verifyMfa({ mfaChallengeToken: challenge.token, method, totpCode: code.replace(/\s+/g, "") });
      else res = await auth.verifyMfa({ mfaChallengeToken: challenge.token, method, recoveryCode: code.trim() });
      onDone(res.user, res);
    } catch (err) {
      setError(err instanceof ApiError && (err.status === 401 || err.status === 400) ? "That code did not work. Try the newest one." : message(err, "Could not verify."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Frame siteName={siteName} title="one more step" lead={method === "webauthn" ? "Use your security key or passkey." : method === "totp" ? "Enter the six-digit code from your authenticator app." : "Enter one of your recovery codes."}>
      <form className={cx("form", busy && "busy")} onSubmit={verify} data-mfa>
        {method !== "webauthn" && (
          <FieldShell label={method === "totp" ? "Code" : "Recovery code"} htmlFor="mfa-code">
            <input id="mfa-code" className="input mono" inputMode={method === "totp" ? "numeric" : "text"} autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} required autoFocus maxLength={method === "totp" ? 8 : 40} />
          </FieldShell>
        )}
        <ErrorLine error={error} />
        <Button kind="primary" type="submit" disabled={busy} className="auth-submit">
          {busy ? "Checking…" : method === "webauthn" ? "Use security key" : "Continue"}
        </Button>
        <div className="auth-links">
          {methods.includes("totp") && method !== "totp" && (
            <button type="button" className="link-btn" onClick={() => setMethod("totp")}>
              Use an authenticator code
            </button>
          )}
          {methods.includes("webauthn") && method !== "webauthn" && (
            <button type="button" className="link-btn" onClick={() => setMethod("webauthn")}>
              Use a security key
            </button>
          )}
          {method !== "recovery_code" && (
            <button type="button" className="link-btn" onClick={() => setMethod("recovery_code")}>
              Use a recovery code
            </button>
          )}
          <button type="button" className="link-btn" onClick={onBack}>
            Back
          </button>
        </div>
      </form>
    </Frame>
  );
}

/** Two-step setup over a page. Esc leaves it, but not once the code is on its way: the recovery codes that follow are shown only once. */
export function EnrollTotpOverlay(props: { siteName: string; onDone: () => void; onCancel: () => void }) {
  const held = useRef(false);
  useDismiss(null, () => !held.current && props.onCancel());
  return (
    <div className="auth-overlay" role="dialog" aria-modal="true" aria-label="Two-step sign-in">
      <EnrollTotp {...props} onHold={(on) => (held.current = on)} />
    </div>
  );
}

/** Turning on an authenticator app: the organisation requires it, or the person chose it. */
export function EnrollTotp({ siteName, onDone, onCancel, onHold }: { siteName: string; onDone: () => void; onCancel?: () => void; onHold?: (on: boolean) => void }) {
  const [secret, setSecret] = useState<{ secret: string; otpauthUrl: string } | null>(null);
  const [code, setCode] = useState("");
  const [codes, setCodes] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    auth.totpEnroll().then(setSecret, (err: unknown) => setError(message(err, "Could not start.")));
  }, []);
  const confirm = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    onHold?.(true);
    try {
      const r = await auth.totpConfirm(code.replace(/\s+/g, ""));
      setCodes(r.recoveryCodes ?? []);
    } catch (err) {
      onHold?.(false);
      setError(message(err, "That code did not work."));
    } finally {
      setBusy(false);
    }
  };
  if (codes)
    return (
      <Frame siteName={siteName} title="two-step sign-in is on" lead="Keep these recovery codes somewhere safe. Each works once if you lose your phone. They are shown only now.">
        <ul className="recovery-codes" data-recovery-codes>
          {codes.map((c) => (
            <li key={c}>
              <code>{c}</code>
            </li>
          ))}
        </ul>
        <Button kind="primary" className="auth-submit" onClick={onDone}>
          I have saved them
        </Button>
      </Frame>
    );
  return (
    <Frame siteName={siteName} title="add an authenticator" lead="Scan the code with your authenticator app (1Password, Google Authenticator, Authy…), then enter the six digits it shows.">
      <form className={cx("form", busy && "busy")} onSubmit={confirm} data-totp-enroll>
        {secret ? (
          <div className="totp-setup">
            <QrCode text={secret.otpauthUrl} label="QR code for your authenticator app" />
            <div className="totp-key">
              <span className="totp-key-label">Or enter this key</span>
              <span className="totp-key-row">
                <code className="mono" data-totp-secret="">
                  {secret.secret.replace(/(.{4})(?=.)/g, "$1 ")}
                </code>
                <button
                  type="button"
                  className="copy-btn"
                  aria-label={copied ? "Copied" : "Copy the setup key"}
                  data-tip={copied ? "Copied" : "Copy"}
                  onClick={() =>
                    void navigator.clipboard?.writeText(secret.secret).then(
                      () => {
                        setCopied(true);
                        setTimeout(() => setCopied(false), 1400);
                      },
                      () => undefined,
                    )
                  }
                  data-copy-totp=""
                >
                  <Icon name={copied ? "check" : "copy"} size={14} />
                </button>
              </span>
              <a className="totp-open" href={secret.otpauthUrl}>
                Open in an authenticator app on this device
              </a>
            </div>
          </div>
        ) : (
          !error && <p className="muted totp-wait">Preparing…</p>
        )}
        <FieldShell label="Code" htmlFor="totp-code">
          <input id="totp-code" className="input mono" inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} required maxLength={8} />
        </FieldShell>
        <ErrorLine error={error} />
        <Button kind="primary" type="submit" disabled={busy || !secret} className="auth-submit">
          {busy ? "Checking…" : "Turn on"}
        </Button>
        {onCancel && (
          <div className="auth-links">
            <button type="button" className="link-btn" disabled={busy} onClick={onCancel}>
              Not now
            </button>
          </div>
        )}
      </form>
    </Frame>
  );
}

export function Setup({ siteName, tokenRequired, onDone }: { siteName: string; tokenRequired: boolean; onDone: (user: User | undefined) => void }) {
  const [token, setToken] = useState("");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await auth.setup({ ...(tokenRequired ? { setupToken: token.trim() } : {}), email: email.trim(), password, displayName: name.trim() || email.trim() });
      // Setup signs the owner in; read who we are now.
      const me = await auth.me().catch(async () => {
        await auth.login({ email: email.trim(), password });
        return auth.me();
      });
      onDone(me.user);
    } catch (err) {
      setError(message(err, "Setup failed."));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Frame siteName={siteName} title="let's set things up" lead="Create the owner account for this OvertCMS. You will use it to sign in to Studio.">
      <form className={cx("form", busy && "busy")} onSubmit={submit} data-setup>
        {tokenRequired && (
          <FieldShell label="Setup token" htmlFor="su-token" help="The OVERTCMS_SETUP_TOKEN your OvertCMS was started with.">
            <input id="su-token" name="setupToken" className="input" type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} required autoFocus />
          </FieldShell>
        )}
        <FieldShell label="Your name" htmlFor="su-name">
          <input id="su-name" name="displayName" className="input" value={name} autoComplete="name" onChange={(e) => setName(e.target.value)} />
        </FieldShell>
        <FieldShell label="Email" htmlFor="su-email">
          <input id="su-email" name="email" className="input" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required />
        </FieldShell>
        <FieldShell label="Password" htmlFor="su-password" help="At least 12 characters.">
          <input id="su-password" name="password" className="input" type="password" autoComplete="new-password" minLength={12} value={password} onChange={(e) => setPassword(e.target.value)} required />
        </FieldShell>
        <ErrorLine error={error} />
        <Button kind="primary" type="submit" disabled={busy} className="auth-submit">
          {busy ? "Creating…" : "Create owner and continue"}
        </Button>
      </form>
    </Frame>
  );
}

export function ForgotPassword({ siteName, onBack }: { siteName: string; onBack: () => void }) {
  const [email, setEmail] = useState("");
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await auth.forgotPassword(email.trim());
      setSent(true);
    } catch (err) {
      setError(message(err, "Could not send the email."));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Frame siteName={siteName} title="forgot your password?" lead={sent ? "If that address has an account, a link to choose a new password is on its way." : "Enter your email and we will send you a link to choose a new one."}>
      {!sent && (
        <form className={cx("form", busy && "busy")} onSubmit={submit} data-forgot>
          <FieldShell label="Email" htmlFor="fp-email">
            <input id="fp-email" className="input" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus />
          </FieldShell>
          <ErrorLine error={error} />
          <Button kind="primary" type="submit" disabled={busy} className="auth-submit">
            {busy ? "Sending…" : "Send the link"}
          </Button>
        </form>
      )}
      <div className="auth-links">
        <button type="button" className="link-btn" onClick={onBack}>
          Back to sign in
        </button>
      </div>
    </Frame>
  );
}

export function ResetPassword({ siteName, token, onDone }: { siteName: string; token: string; onDone: () => void }) {
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (password !== again) {
      setError("The passwords are not the same.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await auth.resetPassword(token, password);
      onDone();
    } catch (err) {
      setError(message(err, "That link has expired. Ask for a new one."));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Frame siteName={siteName} title="choose a new password" lead="At least 12 characters. You will sign in with it next.">
      <form className={cx("form", busy && "busy")} onSubmit={submit} data-reset>
        <FieldShell label="New password" htmlFor="rp-new">
          <input id="rp-new" className="input" type="password" autoComplete="new-password" minLength={12} value={password} onChange={(e) => setPassword(e.target.value)} required autoFocus />
        </FieldShell>
        <FieldShell label="New password again" htmlFor="rp-again">
          <input id="rp-again" className="input" type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} required />
        </FieldShell>
        <ErrorLine error={error} />
        <Button kind="primary" type="submit" disabled={busy} className="auth-submit">
          {busy ? "Saving…" : "Save and sign in"}
        </Button>
      </form>
    </Frame>
  );
}

export function AcceptInvite({ siteName, token, onDone }: { siteName: string; token: string; onDone: (user: User | undefined, res?: AuthResult) => void }) {
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await auth.acceptInvitation({ token, password, displayName: name.trim() });
      onDone(res.user, res);
    } catch (err) {
      setError(message(err, "That invitation has expired or was already used."));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Frame siteName={siteName} title="you're invited" lead={`Choose your name and a password to start editing ${siteName}.`}>
      <form className={cx("form", busy && "busy")} onSubmit={submit} data-accept-invite>
        <FieldShell label="Your name" htmlFor="ai-name">
          <input id="ai-name" className="input" autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} required autoFocus />
        </FieldShell>
        <FieldShell label="Password" htmlFor="ai-password" help="At least 12 characters.">
          <input id="ai-password" className="input" type="password" autoComplete="new-password" minLength={12} value={password} onChange={(e) => setPassword(e.target.value)} required />
        </FieldShell>
        <ErrorLine error={error} />
        <Button kind="primary" type="submit" disabled={busy} className="auth-submit">
          {busy ? "Joining…" : "Join"}
        </Button>
      </form>
    </Frame>
  );
}

/** `local`: it is the app's own Core that is not running, which "Try again" restarts. */
export function Unreachable({ message: text, local = false, onRetry, onSwitch }: { message: string; local?: boolean; onRetry: () => void; onSwitch?: () => void }) {
  // The usual "not reachable" says nothing the title does not; anything more specific is shown.
  const plain = /^OvertCMS is not reachable/.test(text);
  return (
    <Frame
      siteName="OvertCMS"
      title="can't reach OvertCMS"
      lead={
        local
          ? "The site engine on this computer is not running. Your sites are safe on disk. Try again to restart it."
          : "Studio got no answer from OvertCMS. Check that it is running and that Studio points at it, then try again."
      }
    >
      {!plain && <ErrorLine error={text} />}
      <Button kind="primary" onClick={onRetry} className="auth-submit">
        Try again
      </Button>
      {onSwitch && (
        <div className="auth-links">
          <SwitchConnectionLink onSwitch={onSwitch} />
        </div>
      )}
    </Frame>
  );
}

function GoogleIcon({ size = 16 }: { size?: number }) {
  return (
    <svg viewBox="0 0 48 48" width={size} height={size} aria-hidden="true" focusable="false">
      <path fill="#FFC107" d="M43.611 20.083H42V20H24v8h11.303c-1.649 4.657-6.08 8-11.303 8-6.627 0-12-5.373-12-12s5.373-12 12-12c3.059 0 5.842 1.154 7.961 3.039l5.657-5.657C34.046 6.053 29.268 4 24 4 12.955 4 4 12.955 4 24s8.955 20 20 20 20-8.955 20-20c0-1.341-.138-2.65-.389-3.917z" />
      <path fill="#FF3D00" d="m6.306 14.691 6.571 4.819C14.655 15.108 18.961 12 24 12c3.059 0 5.842 1.154 7.961 3.039l5.657-5.657C34.046 6.053 29.268 4 24 4 16.318 4 9.656 8.337 6.306 14.691z" />
      <path fill="#4CAF50" d="M24 44c5.166 0 9.86-1.977 13.409-5.192l-6.19-5.238A11.91 11.91 0 0 1 24 36c-5.202 0-9.619-3.317-11.283-7.946l-6.522 5.025C9.505 39.556 16.227 44 24 44z" />
      <path fill="#1976D2" d="M43.611 20.083H42V20H24v8h11.303a12.04 12.04 0 0 1-4.087 5.571l.003-.002 6.19 5.238C36.971 39.205 44 34 44 24c0-1.341-.138-2.65-.389-3.917z" />
    </svg>
  );
}

function GitHubIcon({ size = 16 }: { size?: number }) {
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} fill="currentColor" aria-hidden="true" focusable="false">
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
    </svg>
  );
}

function CloudFrame({ title, lead, children }: { title: string; lead?: string; children: React.ReactNode }) {
  return (
    <main className="auth">
      <div className="auth-card">
        <h1 className={cx("auth-title", !lead && "auth-title-solo")}>{title}</h1>
        {lead && <p className="auth-lead">{lead}</p>}
        {children}
      </div>
    </main>
  );
}

const PROVIDER_NAME: Record<CloudOAuthProvider, string> = { google: "Google", github: "GitHub" };

/**
 * Continue with Google, then GitHub: the two ways into OvertCMS Cloud besides a password. Shown
 * first on every Cloud sign-in (the screen, and linking a site on this computer to Cloud).
 */
export function OAuthButtons({ busy, pending, disabled, onPick }: { busy?: CloudOAuthProvider | null; pending?: boolean; disabled?: boolean; onPick: (p: CloudOAuthProvider) => void }) {
  return (
    <div className="auth-oauth">
      {(["google", "github"] as const).map((p) => (
        <Button key={p} kind="outline" type="button" disabled={disabled} className="auth-oauth-btn" onClick={() => onPick(p)} data-cloud-oauth={p}>
          {p === "google" ? <GoogleIcon /> : <GitHubIcon />}
          <span>{busy === p ? (pending ? "Waiting for your browser…" : `Continuing with ${PROVIDER_NAME[p]}…`) : `Continue with ${PROVIDER_NAME[p]}`}</span>
        </Button>
      ))}
    </div>
  );
}

/**
 * Google or GitHub in the desktop app: the person's own browser signs them in and comes back to the
 * app's address on this computer, which takes a one-time code (RFC 8252, with PKCE). The web goes
 * straight to the provider and back to Studio's page.
 */
export function useCloudOAuth(
  onDone: () => void,
  setError: (e: string | null) => void,
  // A site on this computer signs in to Cloud through its own session (src/lib/sync/cloudLink.ts).
  via: { providers: () => Promise<CloudOAuthProviders>; complete: (code: string, verifier: string, redirectUri: string) => Promise<unknown> } = { providers: () => fetchCloudOAuthProviders(), complete: completeDesktopCloudOAuth },
) {
  const [busy, setBusy] = useState<CloudOAuthProvider | null>(null);
  const [pending, setPending] = useState(false);
  const [providers, setProviders] = useState<CloudOAuthProviders | null>(null);
  const latest = useRef({ onDone, setError, via });
  latest.current = { onDone, setError, via };

  useEffect(() => {
    let alive = true;
    void latest.current.via.providers().then((p) => {
      if (alive) setProviders(p);
    });
    return () => {
      alive = false;
    };
    // Once, for the screen's life.
  }, []);

  // In the app: wait for the browser to come back (SSE event + 1s fallback poll), then exchange its code.
  useEffect(() => {
    if (!pending) return;
    let stop = false;
    let finishing = false;
    const check = async () => {
      if (stop || finishing) return;
      const res = await cloudAuth.result().catch(() => null);
      if (stop || finishing || !res || res.status === "pending") return;
      finishing = true;
      void cloudAuth.cancel().catch(() => undefined);
      setPending(false);
      if (res.status === "done" && res.code && res.codeVerifier && res.redirectUri) {
        try {
          await latest.current.via.complete(res.code, res.codeVerifier, res.redirectUri);
          latest.current.onDone();
        } catch (err) {
          latest.current.setError(message(err, "Could not finish signing in."));
        }
      } else if (res.status !== "idle") {
        latest.current.setError(res.message || (res.status === "expired" ? "That sign-in took too long. Try again." : "Signing in did not finish."));
      }
      setBusy(null);
    };
    const off = onDesktopEvent((e) => {
      if (e.type === "cloud-auth") void check();
    });
    const timer = setInterval(() => void check(), 1000);
    void check();
    return () => {
      stop = true;
      off();
      clearInterval(timer);
    };
  }, [pending]);

  const begin = async (provider: CloudOAuthProvider) => {
    setError(null);
    if (providers && !providers[provider].enabled) {
      setError(`Signing in with ${PROVIDER_NAME[provider]} is not switched on for OvertCMS Cloud yet. Use your email and password for now.`);
      return;
    }
    setBusy(provider);
    try {
      if (isDesktop()) {
        if (!providers?.desktop) {
          setError(`Signing in with ${PROVIDER_NAME[provider]} from the app is not switched on yet. Use your email and password for now.`);
          setBusy(null);
          return;
        }
        await cloudAuth.start(provider);
        setPending(true);
        return;
      }
      const nextUrl = typeof window !== "undefined" ? window.location.href : undefined;
      window.location.assign(await startCloudOAuth(provider, nextUrl));
    } catch (err) {
      setError(message(err, `Could not start ${PROVIDER_NAME[provider]} sign-in.`));
      setBusy(null);
    }
  };

  const cancel = () => {
    setPending(false);
    setBusy(null);
    void cloudAuth.cancel().catch(() => undefined);
  };

  return { busy, pending, providers, begin, cancel };
}

export function CloudSignIn({ onDone, onSwitch }: { onDone: () => void; onSwitch?: () => void }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const oauth = useCloudOAuth(onDone, setError);
  const appUrl = cloudState().appUrl;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await loginCloud(email, password);
      onDone();
    } catch (err) {
      setError(err instanceof CloudApiError && (err.status === 401 || err.status === 400) ? "That email and password do not match." : message(err, "Could not sign in to OvertCMS Cloud."));
    } finally {
      setBusy(false);
    }
  };

  // The web shows the providers Cloud has switched on; the app always shows both, and says so when
  // one cannot be used from the app yet.
  const showOAuth = isDesktop() || Boolean(oauth.providers?.google.enabled || oauth.providers?.github.enabled);
  const disabled = busy || oauth.busy !== null;

  return (
    <CloudFrame title="OvertCMS Studio">
      {showOAuth && (
        <>
          <OAuthButtons busy={oauth.busy} pending={oauth.pending} disabled={disabled} onPick={(p) => void oauth.begin(p)} />
          {oauth.pending && (
            <p className="auth-pending" role="status" data-cloud-oauth-pending="">
              Finish signing in in your browser, then come back here.{" "}
              <button type="button" className="link-btn" onClick={oauth.cancel}>
                Cancel
              </button>
            </p>
          )}
          <div className="auth-divider" aria-hidden="true">
            <span>or</span>
          </div>
        </>
      )}
      <form className={cx("form", disabled && "busy")} onSubmit={submit} data-cloud-sign-in>
        <FieldShell label="Email" htmlFor="cloud-email">
          <input id="cloud-email" name="email" className="input" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required />
        </FieldShell>
        <FieldShell label="Password" htmlFor="cloud-password">
          <input id="cloud-password" name="password" className="input" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
        </FieldShell>
        <ErrorLine error={error} />
        <Button kind="primary" type="submit" disabled={disabled} className="auth-submit">
          {busy ? "Signing in…" : "Sign in"}
        </Button>
        <div className="auth-links">
          <a className="link-btn" href={`${appUrl}/signup`}>
            Create account
          </a>
          <a className="link-btn" href={`${appUrl}/forgot-password`}>
            Forgot password?
          </a>
          {onSwitch && <SwitchConnectionLink onSwitch={onSwitch} />}
        </div>
      </form>
    </CloudFrame>
  );
}

export function CloudPrivatePreview({ onSignedOut }: { onSignedOut: () => void }) {
  const appUrl = cloudState().appUrl;
  return (
    <CloudFrame title="private preview" lead="OvertCMS Studio is currently in private preview and is not enabled for this account yet.">
      <a className="btn btn-primary btn-md auth-submit" href={appUrl}>
        Open OvertCMS Cloud
      </a>
      <div className="auth-links">
        <button
          type="button"
          className="link-btn"
          onClick={() => {
            void logoutCloud().then(onSignedOut);
          }}
        >
          Sign out
        </button>
      </div>
    </CloudFrame>
  );
}

export function CloudNoProjects({ onRetry, onSignedOut }: { onRetry: () => void; onSignedOut: () => void }) {
  const appUrl = cloudState().appUrl;
  return (
    <CloudFrame title="no running project yet" lead="Create or start a project in OvertCMS Cloud, then open it here in Studio.">
      <a className="btn btn-primary btn-md auth-submit" href={appUrl}>
        Open OvertCMS Cloud
      </a>
      <Button kind="outline" onClick={onRetry} className="auth-submit">
        Refresh projects
      </Button>
      <div className="auth-links">
        <button
          type="button"
          className="link-btn"
          onClick={() => {
            void logoutCloud().then(onSignedOut);
          }}
        >
          Sign out
        </button>
      </div>
    </CloudFrame>
  );
}
