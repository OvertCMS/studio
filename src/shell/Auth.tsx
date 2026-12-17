/**
 * Accounts: first-run setup, sign-in (password, then a second step by authenticator code,
 * security key or recovery code), single sign-on, forgotten and reset passwords, accepting an
 * invitation, and the authenticator enrolment an organisation can require. One quiet column, in
 * the site's colours.
 */
import { useEffect, useState } from "react";
import { ApiError, auth, type AuthResult, type AuthStatus } from "../lib/api";
import { CloudApiError, cloudState, loginCloud, logoutCloud } from "../lib/cloud";
import { signChallenge } from "../lib/webauthn";
import type { User } from "../lib/types";
import { Button, FieldShell, cx } from "../ui/controls";
import { Icon } from "../ui/Icon";
import { QrCode } from "../ui/QrCode";

function Frame({ siteName, title, lead, children }: { siteName: string; title: string; lead: string; children: React.ReactNode }) {
  const letter = (siteName.trim()[0] ?? "S").toUpperCase();
  return (
    <main className="auth">
      <div className="auth-card">
        <span className="auth-mark" aria-hidden="true">
          {letter}
        </span>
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

export function SignIn({ siteName, status, onDone, onForgot }: { siteName: string; status: AuthStatus | null; onDone: (user: User | undefined, res?: AuthResult) => void; onForgot: () => void }) {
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
        {status?.oidcEnabled && (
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
          {status?.managed?.dashboardUrl && /^https:\/\//.test(status.managed.dashboardUrl) && (
            <a className="link-btn" href={status.managed.dashboardUrl}>
              Open from your dashboard
            </a>
          )}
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

/** Turning on an authenticator app: the organisation requires it, or the person chose it. */
export function EnrollTotp({ siteName, onDone, onCancel }: { siteName: string; onDone: () => void; onCancel?: () => void }) {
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
    try {
      const r = await auth.totpConfirm(code.replace(/\s+/g, ""));
      setCodes(r.recoveryCodes ?? []);
    } catch (err) {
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
            <button type="button" className="link-btn" onClick={onCancel}>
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

export function Unreachable({ message: text, onRetry }: { message: string; onRetry: () => void }) {
  // The usual "not reachable" says nothing the title does not; anything more specific is shown.
  const plain = /^OvertCMS is not reachable/.test(text);
  return (
    <Frame siteName="OvertCMS" title="can't reach OvertCMS" lead="Studio got no answer from OvertCMS. Check that it is running and that Studio points at it, then try again.">
      {!plain && <ErrorLine error={text} />}
      <Button kind="primary" onClick={onRetry} className="auth-submit">
        Try again
      </Button>
    </Frame>
  );
}

export function CloudSignIn({ onDone }: { onDone: () => void }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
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

  return (
    <Frame siteName="OvertCMS Studio" title="OvertCMS Studio" lead="Sign in with your OvertCMS Cloud account to edit your sites.">
      <form className={cx("form", busy && "busy")} onSubmit={submit} data-cloud-sign-in>
        <FieldShell label="Email" htmlFor="cloud-email">
          <input id="cloud-email" name="email" className="input" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus />
        </FieldShell>
        <FieldShell label="Password" htmlFor="cloud-password">
          <input id="cloud-password" name="password" className="input" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
        </FieldShell>
        <ErrorLine error={error} />
        <Button kind="primary" type="submit" disabled={busy} className="auth-submit">
          {busy ? "Signing in…" : "Sign in"}
        </Button>
        <div className="auth-links">
          <a className="link-btn" href={`${appUrl}/login`}>
            Sign in with Google or GitHub on OvertCMS Cloud
          </a>
          <a className="link-btn" href={`${appUrl}/signup`}>
            Create a free account
          </a>
        </div>
      </form>
    </Frame>
  );
}

export function CloudPrivatePreview({ onSignedOut }: { onSignedOut: () => void }) {
  const appUrl = cloudState().appUrl;
  return (
    <Frame siteName="OvertCMS Studio" title="private preview" lead="OvertCMS Studio is currently in private preview and is not enabled for this account yet.">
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
          Sign out with another account
        </button>
      </div>
    </Frame>
  );
}

export function CloudNoProjects({ onRetry, onSignedOut }: { onRetry: () => void; onSignedOut: () => void }) {
  const appUrl = cloudState().appUrl;
  return (
    <Frame siteName="OvertCMS Studio" title="no running project yet" lead="Create or start a project in OvertCMS Cloud, then open it here in Studio.">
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
    </Frame>
  );
}
