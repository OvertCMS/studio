/**
 * The fresh second step Core asks for before a sensitive change (adding a security key, an API key
 * or a webhook, importing a site, resuming agent writes...). When a request is refused with
 * `step_up_mfa_required`, the API layer asks here; this asks for an authenticator code, a recovery
 * code or a security key, sends it to `POST /auth/mfa/step-up`, and the request is retried once.
 * Cancel rejects the waiting requests. Requests that need it at the same time share one prompt.
 */
import { useEffect, useState } from "react";
import { ApiError, auth, onStepUp } from "../lib/api";
import { signChallenge, webauthnSupported } from "../lib/webauthn";
import { Button, FieldShell, MenuButton, Modal, cx, type MenuItem } from "../ui/controls";

let waiting: { promise: Promise<boolean>; resolve: (ok: boolean) => void } | null = null;
let setShown: ((shown: boolean) => void) | null = null;

/** Asks for a fresh second step; true once Core accepted one, false when cancelled. */
export function requestStepUp(): Promise<boolean> {
  if (waiting) return waiting.promise;
  if (!setShown) return Promise.resolve(false);
  let resolve!: (ok: boolean) => void;
  const promise = new Promise<boolean>((r) => (resolve = r));
  waiting = { promise, resolve };
  setShown(true);
  return promise;
}

function settle(ok: boolean) {
  const w = waiting;
  waiting = null;
  setShown?.(false);
  w?.resolve(ok);
}

export function StepUpModal() {
  const [shown, setShownState] = useState(false);
  useEffect(() => {
    setShown = setShownState;
    const off = onStepUp(() => requestStepUp());
    return () => {
      off();
      setShown = null;
      if (waiting) settle(false);
    };
  }, []);
  if (!shown) return null;
  return <StepUpForm onDone={() => settle(true)} onCancel={() => settle(false)} />;
}

type Method = "totp" | "recovery_code";

/** The other ways to pass a second step: a button for one, a menu for more. */
export function OtherWays({ ways, disabled }: { ways: MenuItem[]; disabled?: boolean }) {
  const only = ways.length === 1 ? ways[0]! : null;
  if (only)
    return (
      <Button kind="ghost" onClick={only.onSelect} disabled={disabled} {...only.data}>
        {only.label}
      </Button>
    );
  return ways.length ? <MenuButton items={ways} title="Other ways to confirm" label="Try another way" icon="chevron-down" kind="ghost" size="md" placement="bottom-start" /> : null;
}

function StepUpForm({ onDone, onCancel }: { onDone: () => void; onCancel: () => void }) {
  const [method, setMethod] = useState<Method>("totp");
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [hasKeys, setHasKeys] = useState(false);
  useEffect(() => {
    if (!webauthnSupported()) return;
    auth.keys().then(
      (r) => setHasKeys((r.credentials ?? []).length > 0),
      () => setHasKeys(false),
    );
  }, []);

  const failed = (err: unknown) =>
    setError(
      err instanceof ApiError && (err.status === 400 || err.status === 401)
        ? "That code did not work. Try the newest one."
        : err instanceof DOMException && err.name === "NotAllowedError"
          ? "The security key did not answer."
          : err instanceof Error && err.message
            ? err.message
            : "Could not verify.",
    );

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (method === "totp") await auth.stepUp({ method, totpCode: code.replace(/\s+/g, "") });
      else await auth.stepUp({ method, recoveryCode: code.trim() });
      onDone();
    } catch (err) {
      failed(err);
      setBusy(false);
    }
  };

  const withKey = async () => {
    setBusy(true);
    setError(null);
    try {
      const begin = await auth.webauthnBegin();
      await auth.stepUp({ method: "webauthn", webauthn: await signChallenge(begin) });
      onDone();
    } catch (err) {
      failed(err);
      setBusy(false);
    }
  };

  return (
    <Modal title="Confirm it's you" onClose={onCancel} width={380}>
      <form className={cx("form", busy && "busy")} onSubmit={(e) => void submit(e)} data-step-up>
        <FieldShell label={method === "totp" ? "Authenticator code" : "Recovery code"} htmlFor="step-up-code" error={error ?? undefined}>
          <input
            key={method}
            id="step-up-code"
            className="input mono"
            inputMode={method === "totp" ? "numeric" : "text"}
            autoComplete="one-time-code"
            placeholder={method === "totp" ? "123 456" : "xxxx-xxxx"}
            value={code}
            onChange={(e) => setCode(e.target.value)}
            required
            maxLength={method === "totp" ? 8 : 32}
            autoFocus
          />
        </FieldShell>
        <div className="other-ways">
          <OtherWays
            disabled={busy}
            ways={[
              {
                label: method === "totp" ? "Use a recovery code" : "Use an authenticator code",
                onSelect: () => {
                  setMethod(method === "totp" ? "recovery_code" : "totp");
                  setCode("");
                  setError(null);
                },
              },
              ...(hasKeys ? [{ label: "Use a security key", onSelect: () => void withKey(), data: { "data-step-up-key": "" } }] : []),
            ]}
          />
        </div>
        <div className="form-actions">
          <Button kind="ghost" onClick={onCancel}>
            Cancel
          </Button>
          <Button kind="primary" type="submit" disabled={busy || !code.trim()}>
            Continue
          </Button>
        </div>
      </form>
    </Modal>
  );
}
