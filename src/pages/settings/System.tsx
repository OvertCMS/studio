/**
 * Settings → System: how this Core runs (version, database, media, sign-in, the background worker,
 * live co-editing, email) and a check of its mail server, optionally sending a test message.
 */
import { useState } from "react";
import { system } from "../../lib/api";
import type { RuntimeStatus, SmtpVerifyResult } from "../../lib/types";
import { Button, TextInput, cx } from "../../ui/controls";
import { Icon } from "../../ui/Icon";
import { Facts, Loading, Section, Time, cancelled, errorText, useLoad } from "./kit";

const onOff = (v: boolean | undefined) => (v ? "On" : "Off");
const bytes = (n: number | undefined) => (!n ? "—" : n >= 1 << 30 ? `${(n / (1 << 30)).toFixed(1)} GB` : `${Math.round(n / (1 << 20))} MB`);
const secs = (n: number | undefined) => (!n ? "—" : n >= 86400 ? `${Math.round(n / 86400)} d` : n >= 3600 ? `${Math.round(n / 3600)} h` : n >= 60 ? `${Math.round(n / 60)} min` : `${n} s`);

function SmtpSection({ runtime, onChecked }: { runtime: RuntimeStatus; onChecked: () => void }) {
  const [to, setTo] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<SmtpVerifyResult | { error: string } | null>(null);
  const smtp = runtime.smtp;
  const check = async () => {
    setBusy(true);
    setResult(null);
    try {
      setResult(await system.smtpVerify(to.trim() || undefined));
      onChecked();
    } catch (err) {
      if (!cancelled(err)) setResult({ error: errorText(err) });
    } finally {
      setBusy(false);
    }
  };
  const ok = result && "verified" in result && result.verified;
  return (
    <Section title="Email" id="smtp">
      <Facts
        rows={[
          ["Mail server", smtp.configured ? <span className="mono">{`${smtp.host ?? "—"}${smtp.port ? `:${smtp.port}` : ""}`}</span> : <span className="muted">Not set up</span>],
          ["From", smtp.from ? <span className="mono">{smtp.from}</span> : "—"],
          ["Last check", smtp.verifiedAt ? <Time iso={smtp.verifiedAt} /> : smtp.verified ? "Works" : "—"],
        ]}
      />
      <form
        className="filter-bar"
        onSubmit={(e) => {
          e.preventDefault();
          void check();
        }}
      >
        <TextInput value={to} onChange={(v) => setTo(v ?? "")} type="email" placeholder="Send a test to (optional)" />
        <Button type="submit" kind="outline" disabled={busy} data-smtp-verify="">
          {busy ? "Checking…" : "Check email"}
        </Button>
      </form>
      {result && (
        <p className={cx("check-result", ok ? "ok" : "bad")} data-smtp-result={ok ? "ok" : "failed"} role="status">
          <Icon name={ok ? "check" : "warning"} size={14} />
          {"error" in result
            ? result.error
            : result.verified
              ? result.testEmailSent
                ? `Works. A test message went to ${to.trim()}.`
                : "Works."
              : (result.smtp.lastError ?? "Email is not set up.")}
        </p>
      )}
    </Section>
  );
}

export function SystemSettings() {
  const { value: rt, error, reload } = useLoad<RuntimeStatus>(() => system.runtime());
  if (error) return <p className="field-error">{error}</p>;
  if (!rt) return <Loading />;
  return (
    <>
      <Section title="Core" id="runtime" meta={<span className="num">{rt.version}</span>}>
        <Facts
          rows={[
            ["Planes", rt.planes.join(", ") + (rt.splitMode ? " (split)" : "")],
            ["Database", rt.database.driver],
            ["Media", `${rt.media.driver}${rt.media.s3Bucket ? ` · ${rt.media.s3Bucket}` : ""}`],
            ["Uploads", <span className="num">{`${bytes(rt.media.maxDirectBytes)} direct · ${bytes(rt.media.maxPresignedBytes)} presigned`}</span>],
            ["Cache", rt.cache.redisEnabled ? "Redis" : "In memory"],
            ["CDN purge", onOff(rt.cdnPurge.enabled)],
            ["Background worker", rt.worker.enabled ? <span className="num">{`On · every ${rt.worker.pollIntervalSeconds} s`}</span> : "Off"],
            ["Live co-editing", rt.collab.enabled ? `On · ${rt.collab.protocol}` : "Off"],
          ]}
        />
      </Section>
      <Section title="Sign-in" id="auth">
        <Facts
          rows={[
            ["Sessions", <span className="num">{`${secs(rt.auth.accessTokenTtlSeconds)} access · ${secs(rt.auth.refreshTokenTtlSeconds)} refresh`}</span>],
            ["Second step lasts", <span className="num">{secs(rt.auth.stepUpMfaTtlSeconds)}</span>],
            ["Secure cookies", onOff(rt.auth.cookieSecure)],
            ["Single sign-on", rt.auth.oidcEnabled ? <span className="mono">{rt.auth.oidcIssuer ?? "On"}</span> : "Off"],
            ["Security keys", rt.auth.webauthnRpId ? <span className="mono">{rt.auth.webauthnRpId}</span> : "—"],
            ["Delivery needs a key", onOff(rt.auth.deliveryRequireApiKey)],
          ]}
        />
      </Section>
      <SmtpSection runtime={rt} onChecked={reload} />
    </>
  );
}
