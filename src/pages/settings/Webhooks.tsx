/**
 * Site settings → Webhooks: Core POSTs a signed JSON message to each hook's address when the
 * chosen events happen (to rebuild the site, mostly). Presets fill in the address shape, events and
 * body a build service expects; the address itself comes from that service. Each hook can send a
 * test, list its deliveries (status, timing, answer) and replay a failed one. The signing secret
 * is shown once, when the hook is made (or its secret replaced).
 */
import { useCallback, useEffect, useState } from "react";
import { actionLabel } from "../../lib/actions";
import { ApiError, webhooks as api } from "../../lib/api";
import { store, useStore } from "../../lib/store";
import { WEBHOOK_EVENTS, type Webhook, type WebhookDelivery } from "../../lib/types";
import { CodeViewer } from "../../ui/CodeViewer";
import { Badge, Button, FieldShell, HelpTip, MenuButton, Modal, Switch, TextInput, cx } from "../../ui/controls";
import { Icon } from "../../ui/Icon";
import { Select } from "../../ui/Select";
import { Confirm, Facts, Loading, OneTimeSecret, Section, Time, cancelled, duration, errorText, useLoad } from "./kit";

/** Events a rebuild of a static site cares about. */
const BUILD_EVENTS = ["entry.published", "entry.unpublished", "entry.archived", "entry.trashed", "site.updated", "site.visibility.updated", "redirect.updated", "redirect.deleted"];

export interface WebhookPreset {
  id: "cloudflare" | "vercel" | "netlify" | "github" | "custom";
  label: string;
  name: string;
  /** The address shape, as a placeholder: the real one comes from the service. */
  url: string;
  events: string[];
  headers?: [string, string][];
  payloadTemplate?: string;
  help: string;
}

/** Whether an address starts a site build, so an event that changes no page should not call it. */
export const isBuildHook = (url: string) => /deploy_hooks?\b|\/integrations\/deploy\/|build_hooks?\b|deploy-hooks?\b|\/dispatches(\b|$)/i.test(url);

export const WEBHOOK_PRESETS: WebhookPreset[] = [
  { id: "cloudflare", label: "Cloudflare Pages", name: "Cloudflare Pages build", url: "https://example.com/pages/webhooks/deploy_hooks/…", events: BUILD_EVENTS, help: "Paste the deploy hook from the Pages project's Settings → Builds → Deploy hooks." },
  { id: "vercel", label: "Vercel", name: "Vercel build", url: "https://example.com/v1/integrations/deploy/…", events: BUILD_EVENTS, help: "Paste a Deploy Hook from the project's Settings → Git → Deploy Hooks." },
  { id: "netlify", label: "Netlify", name: "Netlify build", url: "https://example.com/build_hooks/…", events: BUILD_EVENTS, help: "Paste a build hook from Site configuration → Build & deploy → Build hooks." },
  {
    id: "github",
    label: "GitHub Actions",
    name: "GitHub Actions build",
    url: "https://example.com/repos/OWNER/REPO/dispatches",
    events: BUILD_EVENTS,
    headers: [
      ["Authorization", "Bearer "],
      ["Accept", "application/vnd.github+json"],
    ],
    payloadTemplate: '{"event_type": "overtcms_publish", "client_payload": {{data}}}',
    help: "A repository_dispatch event: the repository's dispatches address and a token that may write to it. The workflow listens for overtcms_publish.",
  },
  { id: "custom", label: "Custom", name: "", url: "https://example.com/hooks/overtcms", events: ["*"], help: "Any address that accepts a POST with a JSON body." },
];

function statusTone(status: string): "live" | "draft" | "danger" | undefined {
  return status === "delivered" ? "live" : status === "failed" || status === "dead_letter" ? "danger" : status === "pending" || status === "delivering" ? "draft" : undefined;
}
const statusLabel = (s: string) => ({ delivered: "Delivered", failed: "Failed", dead_letter: "Gave up", pending: "Waiting", delivering: "Sending" })[s] ?? s;

/** Create or edit a hook. On create, presets fill it in. */
function WebhookDialog({ hook, onClose, onSaved }: { hook: Webhook | null; onClose: () => void; onSaved: (secret: string | null, hook: Webhook | undefined) => void }) {
  const [preset, setPreset] = useState<WebhookPreset>(WEBHOOK_PRESETS[0]!);
  const [name, setName] = useState(hook?.name ?? preset.name);
  const [url, setUrl] = useState(hook?.url ?? "");
  const [events, setEvents] = useState<string[]>(hook?.events ?? preset.events);
  const [headers, setHeaders] = useState<[string, string][]>(hook ? [] : (preset.headers ?? []));
  const [replaceHeaders, setReplaceHeaders] = useState(!hook);
  const [template, setTemplate] = useState(hook?.payloadTemplate ?? preset.payloadTemplate ?? "");
  const [enabled, setEnabled] = useState(hook?.enabled ?? true);
  const [rotate, setRotate] = useState(false);
  const [busy, setBusy] = useState(false);
  const [issues, setIssues] = useState<Record<string, string>>({});
  const [advanced, setAdvanced] = useState(Boolean(hook?.payloadTemplate || hook?.headerKeys?.length) || preset.id === "github");
  const pick = (p: WebhookPreset) => {
    setPreset(p);
    setName(p.name);
    setEvents(p.events);
    setHeaders(p.headers ?? []);
    setTemplate(p.payloadTemplate ?? "");
    setAdvanced(p.id === "github");
    setIssues({});
  };
  const all = events.includes("*");
  const builds = !hook && preset.id !== "custom";
  const everySubmission = (all || events.includes("form.submitted")) && (builds || isBuildHook(url));
  const toggle = (ev: string, on: boolean) => setEvents((cur) => (ev === "*" ? (on ? ["*"] : []) : on ? [...cur.filter((x) => x !== "*"), ev] : cur.filter((x) => x !== ev)));
  const save = async () => {
    setBusy(true);
    setIssues({});
    const headerMap = Object.fromEntries(headers.filter(([k]) => k.trim()).map(([k, v]) => [k.trim(), v]));
    try {
      if (hook) {
        const r = await api.update(hook.id, {
          name: name.trim(),
          url: url.trim(),
          events,
          enabled,
          payloadTemplate: template.trim(),
          ...(replaceHeaders ? { headers: headerMap } : {}),
          ...(rotate ? { rotateSecret: true } : {}),
        });
        onSaved(r.signingSecret ?? null, r.webhook);
      } else {
        const r = await api.create({ name: name.trim(), url: url.trim(), events, enabled, ...(Object.keys(headerMap).length ? { headers: headerMap } : {}), ...(template.trim() ? { payloadTemplate: template.trim() } : {}) });
        onSaved(r.signingSecret, r.webhook);
      }
    } catch (err) {
      if (cancelled(err)) return;
      const e = err as { issues?: { field?: string; message: string }[] };
      if (e.issues?.length) setIssues(Object.fromEntries(e.issues.map((i) => [String(i.field ?? "").split(".")[0] || "form", i.message])));
      else setIssues({ form: errorText(err) });
    } finally {
      setBusy(false);
    }
  };
  const valid = name.trim() && /^https?:\/\/\S+$/i.test(url.trim()) && events.length > 0;
  return (
    <Modal
      title={hook ? "Edit webhook" : "Add a webhook"}
      onClose={onClose}
      width={560}
      footer={
        <>
          <Button kind="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button kind="primary" disabled={busy || !valid} onClick={() => void save()} data-webhook-save="">
            {busy ? "Saving…" : hook ? "Save" : "Add webhook"}
          </Button>
        </>
      }
    >
      <div className="set-form" data-webhook-dialog={hook ? "edit" : "create"}>
        {!hook && (
          <FieldShell label="Service" htmlFor="wh-preset" help={preset.help}>
            <Select<string> id="wh-preset" value={preset.id} options={WEBHOOK_PRESETS.map((p) => ({ value: p.id, label: p.label }))} onChange={(v) => pick(WEBHOOK_PRESETS.find((p) => p.id === v)!)} data-webhook-preset="" />
          </FieldShell>
        )}
        <FieldShell label="Name" htmlFor="wh-name" error={issues.name}>
          <TextInput id="wh-name" value={name} onChange={(v) => setName(v ?? "")} maxLength={120} placeholder="Site build" />
        </FieldShell>
        <FieldShell label="Address" htmlFor="wh-url" error={issues.url} aside={<span className="mono muted small">POST</span>}>
          <TextInput id="wh-url" className="mono" value={url} onChange={(v) => setUrl(v ?? "")} placeholder={preset.url} />
        </FieldShell>
        <fieldset className="fset event-set" data-webhook-events>
          <legend className="field-label">
            Events
            {issues.events && <span className="field-error"> {issues.events}</span>}
          </legend>
          <div className="event-grid">
            {WEBHOOK_EVENTS.map((ev) => (
              <label key={ev} className={cx("opt", ev === "*" && "opt-all")}>
                <input type="checkbox" checked={ev === "*" ? all : all || events.includes(ev)} disabled={ev !== "*" && all} onChange={(e) => toggle(ev, e.target.checked)} data-event={ev} />
                <span>{actionLabel(ev)}</span>
              </label>
            ))}
          </div>
          {everySubmission && (
            <p className="event-warning" role="status" data-webhook-submission-warning="">
              <Icon name="warning" size={14} />
              <span>Every form submission would start a build. {all ? "Choose the events that change the site instead." : "Leave “Form submission received” out for a build hook."}</span>
            </p>
          )}
        </fieldset>
        <div className="field field-switch">
          <div className="field-head">
            <span className="field-label">On</span>
            <Switch checked={enabled} onChange={setEnabled} label="Webhook on" />
          </div>
        </div>
        <button type="button" className="disclosure" aria-expanded={advanced} onClick={() => setAdvanced(!advanced)}>
          <Icon name="chevron" size={12} />
          Headers and body
        </button>
        {advanced && (
          <>
            <div className="field">
              <div className="field-head">
                <span className="field-label">Headers</span>
                <HelpTip label="About headers">Sent with every delivery. Their values are never shown again.</HelpTip>
              </div>
              {hook && !replaceHeaders ? (
                <div className="inline-row">
                  <span className="mono muted small">{hook.headerKeys?.length ? hook.headerKeys.join(", ") : "None"}</span>
                  <Button kind="outline" onClick={() => setReplaceHeaders(true)}>
                    Replace
                  </Button>
                </div>
              ) : (
                <div className="kv-list">
                  {headers.map(([k, v], i) => (
                    <div className="kv-row" key={i}>
                      <input className="input mono" aria-label="Header name" value={k} placeholder="Authorization" onChange={(e) => setHeaders(headers.map((h, j) => (j === i ? [e.target.value, h[1]] : h)))} />
                      <input className="input mono" aria-label="Header value" value={v} type={/auth|token|secret|key/i.test(k) ? "password" : "text"} onChange={(e) => setHeaders(headers.map((h, j) => (j === i ? [h[0], e.target.value] : h)))} />
                      <Button size="sm" kind="quiet" icon="x" title="Remove header" onClick={() => setHeaders(headers.filter((_, j) => j !== i))} />
                    </div>
                  ))}
                  <Button kind="outline" icon="plus" onClick={() => setHeaders([...headers, ["", ""]])}>
                    Add header
                  </Button>
                </div>
              )}
              {issues.headers && <p className="field-error">{issues.headers}</p>}
            </div>
            <FieldShell label="Body" htmlFor="wh-body" help="Leave empty for the standard message. {{data}} is the event's data, {{event}} its name." error={issues.payloadTemplate}>
              <textarea id="wh-body" className="input textarea mono" rows={3} value={template} onChange={(e) => setTemplate(e.target.value)} placeholder='{"event": "{{event}}"}' spellCheck={false} />
            </FieldShell>
          </>
        )}
        {hook && (
          <label className="opt">
            <input type="checkbox" checked={rotate} onChange={(e) => setRotate(e.target.checked)} data-webhook-rotate />
            <span>Replace the signing secret</span>
          </label>
        )}
        {issues.form && <p className="field-error">{issues.form}</p>}
      </div>
    </Modal>
  );
}

function Deliveries({ hook, version, onReplayed, onLoaded }: { hook: Webhook; version: number; onReplayed: () => void; onLoaded: (items: WebhookDelivery[]) => void }) {
  const { value, error, reload } = useLoad(() => api.deliveries(hook.id, { limit: 20 }), [hook.id, version]);
  useEffect(() => {
    if (value) onLoaded(value.items);
  }, [value, onLoaded]);
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  // Core retries a failed delivery by itself: while one is under way or due within a minute,
  // the list keeps itself current.
  const live = value?.items.some((d) => d.status === "pending" || d.status === "delivering" || retryDue(d));
  useEffect(() => {
    if (!live) return;
    const t = setTimeout(reload, 1500);
    return () => clearTimeout(t);
  }, [live, value, reload]);
  if (error) return <p className="field-error">{error}</p>;
  if (!value) return <Loading />;
  if (value.items.length === 0)
    return (
      <p className="hook-empty" data-deliveries-empty="">
        No deliveries yet. {hook.enabled ? "Send a test to check the address." : "Turn the webhook on to send one."}
      </p>
    );
  const replay = async (d: WebhookDelivery) => {
    setBusy(d.id);
    try {
      await api.replay(hook.id, d.id);
      store.toast("Sending again.", "success");
      reload();
      onReplayed();
    } catch (err) {
      if (cancelled(err)) return;
      // A 409: Core's own retry took it first. Either way the row is out of date.
      if (err instanceof ApiError && err.status === 409) store.toast("It is already being sent again.");
      else store.toast(errorText(err), "error");
      reload();
    } finally {
      setBusy(null);
    }
  };
  const took = (d: WebhookDelivery) => (d.deliveredAt ? new Date(d.deliveredAt).getTime() - new Date(d.updatedAt && !d.deliveredAt ? d.updatedAt : d.createdAt).getTime() : undefined);
  const shown = value.items.find((d) => d.id === open);
  return (
    <>
      <table className="htable deliveries" data-deliveries>
        <thead>
          <tr>
            <th scope="col">Status</th>
            <th scope="col">Event</th>
            <th scope="col" className="num-col">
              Response
            </th>
            <th scope="col">Sent</th>
            <th scope="col">
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {value.items.map((d) => (
            <DeliveryRow key={d.id} d={d} onOpen={() => setOpen(d.id)} busy={busy === d.id} onReplay={() => void replay(d)} />
          ))}
        </tbody>
      </table>
      {shown && <DeliveryDialog d={shown} took={took(shown)} onClose={() => setOpen(null)} />}
    </>
  );
}

/** A failed delivery that Core will try again by itself within the next minute. */
function retryDue(d: WebhookDelivery): boolean {
  return d.status === "failed" && d.attempts < d.maxAttempts && Date.parse(d.nextAttemptAt) - Date.now() < 60_000;
}

function DeliveryRow({ d, onOpen, busy, onReplay }: { d: WebhookDelivery; onOpen: () => void; busy: boolean; onReplay: () => void }) {
  const canReplay = d.status === "failed" || d.status === "dead_letter";
  return (
    <tr className="clickable" onClick={onOpen} data-delivery={d.status}>
      <td>
        <Badge tone={statusTone(d.status)}>{statusLabel(d.status)}</Badge>
      </td>
      <td className="ellipsis">
        <button type="button" className="row-open" aria-haspopup="dialog">
          {actionLabel(d.eventType)}
        </button>
      </td>
      <td className="num-col num">{d.httpStatus || "—"}</td>
      <td className="nowrap">
        <Time iso={d.createdAt} />
      </td>
      <td className="cell-end">
        {canReplay && (
          <Button
            size="sm"
            kind="quiet"
            icon="refresh"
            title="Send again"
            disabled={busy}
            onClick={(e) => {
              e.stopPropagation();
              onReplay();
            }}
            data-delivery-replay=""
          />
        )}
      </td>
    </tr>
  );
}

/** One delivery: how it went, and what was sent. */
function DeliveryDialog({ d, took, onClose }: { d: WebhookDelivery; took: number | undefined; onClose: () => void }) {
  return (
    <Modal title={actionLabel(d.eventType)} onClose={onClose} width={560}>
      <div className="set-detail" data-delivery-detail={d.id}>
        {d.lastError && (
          <p className="check-result bad">
            <Icon name="warning" size={14} />
            {d.lastError}
          </p>
        )}
        <Facts
          rows={[
            ["Status", statusLabel(d.status)],
            ["Response", <span className="num">{d.httpStatus || "—"}</span>],
            ["Sent", <Time iso={d.createdAt} />],
            ["Took", <span className="num">{duration(took)}</span>],
            ["Attempts", <span className="num">{`${d.attempts} of ${d.maxAttempts}`}</span>],
          ]}
        />
        <CodeViewer label="Message sent" text={JSON.stringify(d.payload, null, 2)} maxHeight={260} />
      </div>
    </Modal>
  );
}

/** One webhook: the events it sends on and its deliveries; Send test, and Edit and Delete in the menu. */
function WebhookDetail({ hook, onEdit, onDelete, onClose }: { hook: Webhook; onEdit: () => void; onDelete: () => void; onClose: () => void }) {
  const s = useStore();
  const [version, setVersion] = useState(0);
  const [testing, setTesting] = useState(false);
  const [last, setLast] = useState<WebhookDelivery | null>(null);
  // The test's result follows its delivery: sent again (by hand or by Core), it says how that went.
  const follow = useCallback((items: WebhookDelivery[]) => setLast((l) => (l && items.find((d) => d.id === l.id && (d.status === "delivered" || d.status === "failed" || d.status === "dead_letter"))) || l), []);
  const can = s.allows("webhooks.change");
  const test = async () => {
    setTesting(true);
    try {
      const d = await api.test(hook.id);
      setLast(d);
      setVersion((v) => v + 1);
    } catch (err) {
      if (!cancelled(err)) store.toast(errorText(err), "error");
    } finally {
      setTesting(false);
    }
  };
  const events = hook.events.includes("*") ? ["*"] : hook.events;
  return (
    <Modal
      title={hook.name}
      onClose={onClose}
      width={640}
      footer={
        can ? (
          <>
            <MenuButton
              kind="outline"
              size="md"
              title={`More for ${hook.name}`}
              items={[
                { label: "Edit", icon: "pen", onSelect: onEdit, data: { "data-webhook-edit": "" } },
                { label: "Delete", icon: "trash", danger: true, onSelect: onDelete, data: { "data-webhook-delete": "" } },
              ]}
            />
            <Button kind="outline" icon="bolt" disabled={testing || !hook.enabled} onClick={() => void test()} data-webhook-test="">
              {testing ? "Sending…" : "Send test"}
            </Button>
          </>
        ) : undefined
      }
    >
      <div className="set-detail" data-webhook-detail={hook.name}>
        <div className="hook-events" data-webhook-events-list="">
          <span className="hook-label">Sends on</span>
          <span className="hook-chips">
            {events.map((ev) => (
              <span key={ev} className="hook-chip">
                {actionLabel(ev)}
              </span>
            ))}
          </span>
        </div>
        {last && (
          <p className={cx("check-result inline", last.status === "delivered" ? "ok" : "bad")} role="status" data-webhook-test-result={last.status}>
            <Icon name={last.status === "delivered" ? "check" : "warning"} size={14} />
            {last.status === "delivered" ? "The test was delivered." : "The test was not delivered."}
          </p>
        )}
        <Deliveries hook={hook} version={version} onReplayed={() => setVersion((v) => v + 1)} onLoaded={follow} />
      </div>
    </Modal>
  );
}

const WEBHOOKS_DESC = "Tell another service when content changes, for example to rebuild the site.";

export function WebhookSettings() {
  const s = useStore();
  const { value: hooks, error, reload } = useLoad(() => api.list(), [s.slug]);
  const [open, setOpen] = useState<string | null>(null);
  const [editing, setEditing] = useState<Webhook | "new" | null>(null);
  const [deleting, setDeleting] = useState<Webhook | null>(null);
  const [secret, setSecret] = useState<{ name: string; value: string; id?: string } | null>(null);
  const can = s.allows("webhooks.change");
  if (error || !hooks)
    return (
      <Section title="Webhooks" id="webhooks" desc={WEBHOOKS_DESC}>
        {error ? <p className="field-error">{error}</p> : <Loading />}
      </Section>
    );
  const detail = hooks.find((h) => h.id === open);
  // A new webhook opens by itself, once its secret is put away.
  const closeSecret = () => {
    if (secret?.id) setOpen(secret.id);
    setSecret(null);
  };
  const toggleEnabled = async (h: Webhook, on: boolean) => {
    try {
      await api.update(h.id, { enabled: on });
      reload();
    } catch (err) {
      if (!cancelled(err)) store.toast(errorText(err), "error");
    }
  };
  return (
    <>
      <Section
        title="Webhooks"
        id="webhooks"
        desc={WEBHOOKS_DESC}
        meta={hooks.length ? <span className="num">{hooks.length}</span> : undefined}
        actions={
          can && (
            <Button kind="outline" icon="plus" onClick={() => setEditing("new")} data-webhook-new="">
              Add webhook
            </Button>
          )
        }
      >
        {hooks.length === 0 ? (
          <p className="muted set-empty" data-webhooks-empty="">
            No webhooks yet
          </p>
        ) : (
          <ul className="hook-list" data-webhooks>
            {hooks.map((h) => (
              <li key={h.id} className="hook" data-webhook={h.name}>
                <div className="hook-row">
                  <button type="button" className="hook-main" aria-haspopup="dialog" onClick={() => setOpen(h.id)} data-webhook-open={h.name}>
                    <span className="cell-2">
                      <strong>{h.name}</strong>
                      <small className="mono ellipsis">{h.url}</small>
                    </span>
                  </button>
                  <span className="hook-count hide-narrow" data-tip={h.events.includes("*") ? undefined : h.events.map(actionLabel).join(", ")}>
                    {h.events.includes("*") ? "Every event" : `${h.events.length} ${h.events.length === 1 ? "event" : "events"}`}
                  </span>
                  <Switch checked={h.enabled} onChange={(v) => void toggleEnabled(h, v)} label={`${h.name} on`} disabled={!can} />
                </div>
              </li>
            ))}
          </ul>
        )}
      </Section>
      {detail && <WebhookDetail key={detail.id} hook={detail} onEdit={() => setEditing(detail)} onDelete={() => setDeleting(detail)} onClose={() => setOpen(null)} />}
      {editing && (
        <WebhookDialog
          hook={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={(sec, hook) => {
            const name = editing === "new" ? (hook?.name ?? "") : editing.name;
            setEditing(null);
            if (sec) setSecret({ name, value: sec, id: hook?.id });
            else store.toast("Webhook saved.", "success");
            reload();
          }}
        />
      )}
      {secret && (
        <Modal
          title="Signing secret"
          onClose={closeSecret}
          keep
          width={480}
          footer={
            <Button kind="primary" onClick={closeSecret} data-secret-done="">
              Done
            </Button>
          }
        >
          <div className="set-form" data-webhook-secret>
            <p>The receiving service uses it to check that a message came from this site, in the X-OvertCMS-Signature header.</p>
            <OneTimeSecret value={secret.value} label={`Signing secret for ${secret.name}`} />
          </div>
        </Modal>
      )}
      {deleting && (
        <Confirm
          title={`Delete ${deleting.name}?`}
          action="Delete webhook"
          onClose={() => setDeleting(null)}
          onConfirm={async () => {
            try {
              await api.remove(deleting.id);
              store.toast("Webhook deleted.", "success");
              setOpen(null);
              reload();
            } catch (err) {
              if (!cancelled(err)) store.toast(errorText(err), "error");
            } finally {
              setDeleting(null);
            }
          }}
        >
          Its address stops getting messages, and its delivery history is deleted.
        </Confirm>
      )}
    </>
  );
}
