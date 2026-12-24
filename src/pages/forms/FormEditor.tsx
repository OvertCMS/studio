/**
 * A form's settings, new or existing, in three parts: the form itself and what happens after it is
 * sent, the fields it expects (optional: a form takes any field unless it is strict), and what keeps
 * spam out. Saving sends only what changed, against the version the dialog opened on, so nobody's
 * change is lost: when someone else saved in between, it says so and offers their version.
 */
import { useState } from "react";
import { ApiError, forms as api } from "../../lib/api";
import { DEFAULT_SUCCESS, FIELD_TYPES, FORM_STATUSES, MAX_FIELDS, MAX_NOTIFY, MAX_ORIGINS, createInput, draftIssues, draftOf, formSlug, updateInput, type FormDraft } from "../../lib/forms";
import type { Form, FormField, FormFieldType, FormStatus } from "../../lib/types";
import { Button, FieldShell, Modal, Segmented, Switch, TextInput } from "../../ui/controls";
import { Icon } from "../../ui/Icon";
import { Select } from "../../ui/Select";
import { TagInput } from "../../ui/TagInput";
import { cancelled, errorText } from "../settings/kit";

type Part = "form" | "fields" | "protection";

/** Which part of the dialog a problem is in. */
function partOf(issue: string): Part {
  if (issue.startsWith("fields")) return "fields";
  return ["name", "slug", "description", "successMessage", "redirectUrl", "notifyEmails"].includes(issue) ? "form" : "protection";
}

/** Core names a setting "settings.redirectUrl"; the draft calls it "redirectUrl". */
const draftName = (field: string | undefined) => {
  const name = (field ?? "").replace(/^settings\./, "");
  return name === "minSubmitMs" ? "minSubmitSeconds" : name;
};

function FieldsPart({ fields, issues, onChange }: { fields: FormField[]; issues: Record<string, string>; onChange: (fields: FormField[]) => void }) {
  const set = (i: number, change: Partial<FormField>) => onChange(fields.map((f, j) => (j === i ? { ...f, ...change } : f)));
  const move = (i: number, by: number) => {
    const next = [...fields];
    const [f] = next.splice(i, 1);
    next.splice(i + by, 0, f!);
    onChange(next);
  };
  return (
    <>
      <p className="fm-note">Optional. They name the submissions’ columns, and required ones must be filled in. Steps and conditions stay in the site’s own form.</p>
      <ul className="fm-fields" data-form-fields={fields.length}>
        {fields.map((f, i) => {
          const type = f.type ?? "text";
          const choices = type === "select" || type === "multi_select";
          return (
            <li key={i} className="fm-field" data-form-field={f.key}>
              <div className="fm-field-row">
                <TextInput className="mono" value={f.key} onChange={(v) => set(i, { key: v ?? "" })} placeholder="key" maxLength={64} id={`form-field-${i}`} />
                <TextInput value={f.label} onChange={(v) => set(i, { label: v ?? "" })} placeholder="Label" maxLength={120} />
                <Select<FormFieldType> value={type} options={FIELD_TYPES} onChange={(v) => set(i, { type: v })} label={`Type of ${f.key || "field"}`} search={false} />
              </div>
              {choices && <TagInput value={f.options ?? []} onChange={(options) => set(i, { options })} label={`Choices of ${f.key || "field"}`} />}
              <div className="fm-field-foot">
                <label className="opt">
                  <input type="checkbox" checked={Boolean(f.required)} onChange={(e) => set(i, { required: e.target.checked })} />
                  <span>Required</span>
                </label>
                <label className="opt">
                  <input type="checkbox" checked={Boolean(f.hidden)} onChange={(e) => set(i, { hidden: e.target.checked })} />
                  <span>Hidden</span>
                </label>
                <span className="modal-foot-fill" />
                <Button kind="quiet" size="sm" icon="chevron-up" title="Move up" disabled={i === 0} onClick={() => move(i, -1)} />
                <Button kind="quiet" size="sm" icon="chevron-down" title="Move down" disabled={i === fields.length - 1} onClick={() => move(i, 1)} />
                <Button kind="quiet" size="sm" icon="trash" title="Remove field" onClick={() => onChange(fields.filter((_, j) => j !== i))} />
              </div>
              {issues[`fields.${i}`] && <p className="field-error">{issues[`fields.${i}`]}</p>}
            </li>
          );
        })}
      </ul>
      {issues.fields && <p className="field-error">{issues.fields}</p>}
      <Button kind="outline" size="sm" icon="plus" disabled={fields.length >= MAX_FIELDS} onClick={() => onChange([...fields, { key: "", type: "text" }])} data-form-field-add="">
        Add field
      </Button>
    </>
  );
}

function SwitchField({ id, label, help, checked, onChange }: { id: string; label: string; help: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <div className="fm-switch">
      <div className="fm-switch-text">
        <label htmlFor={id}>{label}</label>
        <span>{help}</span>
      </div>
      <Switch id={id} checked={checked} onChange={onChange} label={label} />
    </div>
  );
}

export function FormEditor({ form, onClose, onSaved }: { form: Form | null; onClose: () => void; onSaved: (form: Form) => void }) {
  const [base, setBase] = useState(form);
  const [d, setD] = useState<FormDraft>(() => draftOf(form));
  const [part, setPart] = useState<Part>("form");
  /** The address follows the name until it is typed. */
  const [ownSlug, setOwnSlug] = useState(Boolean(form));
  const [busy, setBusy] = useState(false);
  const [tried, setTried] = useState(false);
  const [refused, setRefused] = useState<Record<string, string>>({});
  const [conflict, setConflict] = useState(false);
  const set = (change: Partial<FormDraft>) => {
    setD((cur) => ({ ...cur, ...change }));
    setRefused({});
  };
  const issues = { ...(tried ? draftIssues(d, base) : {}), ...refused };
  const patch = base ? updateInput(d, base) : null;
  const go = (found: Record<string, string>) => {
    const parts = Object.keys(found).filter((k) => k !== "form").map(partOf);
    if (parts.length && !parts.includes(part)) setPart(parts[0]!);
  };

  const save = async () => {
    setTried(true);
    const found = draftIssues(d, base);
    if (Object.keys(found).length) return go(found);
    if (base && !patch) return onClose();
    setBusy(true);
    setConflict(false);
    try {
      onSaved(base ? await api.update(base.id, patch!) : await api.create(createInput(d)));
    } catch (err) {
      if (cancelled(err)) return;
      const code = err instanceof ApiError ? err.code : "";
      if (code === "version_conflict") setConflict(true);
      else {
        const field = draftName(err instanceof ApiError ? err.issues?.[0]?.field : undefined);
        const next = code === "form_slug_exists" ? { slug: "Another form has this address." } : { [field && field !== "fields" && field in d ? field : field === "fields" ? "fields" : "form"]: errorText(err) };
        setRefused(next);
        go(next);
      }
    } finally {
      setBusy(false);
    }
  };
  const latest = async () => {
    if (!base) return;
    setBusy(true);
    try {
      const now = await api.get(base.id);
      setBase(now);
      setD(draftOf(now));
      setConflict(false);
      setTried(false);
    } catch (err) {
      setRefused({ form: errorText(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={base ? "Edit form" : "New form"}
      onClose={onClose}
      width={580}
      footer={
        <>
          {(conflict || issues.form) && (
            <p className="fm-foot-error" role="alert">
              {conflict ? (
                <>
                  Someone else changed this form.{" "}
                  <button type="button" className="link-btn" onClick={() => void latest()} data-form-latest="">
                    Load their version
                  </button>
                </>
              ) : (
                issues.form
              )}
            </p>
          )}
          <span className="modal-foot-fill" />
          <Button kind="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button kind="primary" type="submit" form="form-editor" disabled={busy || !d.name.trim() || (Boolean(base) && !patch)} data-form-save="">
            {busy ? "Saving…" : base ? "Save" : "Create"}
          </Button>
        </>
      }
    >
      <form
        id="form-editor"
        className="fm-editor"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy) void save();
        }}
        data-form-editor={base ? "edit" : "create"}
      >
        <Segmented<Part>
          label="Part"
          value={part}
          onChange={setPart}
          options={[
            { value: "form", label: "Form" },
            { value: "fields", label: "Fields" },
            { value: "protection", label: "Protection" },
          ]}
        />
        {part === "form" && (
          <div className="fields">
            <FieldShell label="Name" htmlFor="form-name" error={issues.name} className="w-half">
              <TextInput id="form-name" value={d.name} autoFocus={!base} maxLength={160} placeholder="Contact" onChange={(v) => set({ name: v ?? "", ...(ownSlug ? {} : { slug: formSlug(v ?? "") }) })} />
            </FieldShell>
            <FieldShell label="Address" htmlFor="form-slug" error={issues.slug} className="w-half" help={base ? "Sites that post to the old address stop working until they use the new one." : "Part of the web address the site’s form posts to."}>
              <TextInput
                id="form-slug"
                className="mono"
                value={d.slug}
                maxLength={64}
                placeholder="contact"
                onChange={(v) => {
                  setOwnSlug(Boolean(v));
                  set({ slug: (v ?? "").toLowerCase() });
                }}
              />
            </FieldShell>
            <FieldShell label="Description" htmlFor="form-description" error={issues.description}>
              <textarea id="form-description" className="input textarea" rows={2} maxLength={2000} value={d.description} placeholder="What it is for, for your team" onChange={(e) => set({ description: e.target.value })} />
            </FieldShell>
            <FieldShell label="Status" htmlFor="form-status" help="Paused and closed forms refuse new submissions. What was sent stays.">
              <Segmented<FormStatus> id="form-status" label="Status" value={d.status} options={FORM_STATUSES} onChange={(status) => set({ status })} />
            </FieldShell>
            <FieldShell label="Message after sending" htmlFor="form-success" error={issues.successMessage}>
              <TextInput id="form-success" value={d.successMessage} maxLength={500} placeholder={DEFAULT_SUCCESS} onChange={(v) => set({ successMessage: v ?? "" })} />
            </FieldShell>
            <FieldShell label="Then go to" htmlFor="form-redirect" error={issues.redirectUrl} help="A page to open after sending. Empty: stay on the page.">
              <TextInput id="form-redirect" value={d.redirectUrl} placeholder="/thanks" onChange={(v) => set({ redirectUrl: v ?? "" })} />
            </FieldShell>
            <FieldShell label="Email new submissions to" error={issues.notifyEmails} help="Needs email sending set up on this Core.">
              <TagInput value={d.notifyEmails} max={MAX_NOTIFY} label="Add an email address" onChange={(notifyEmails) => set({ notifyEmails })} />
            </FieldShell>
          </div>
        )}
        {part === "fields" && <FieldsPart fields={d.fields} issues={issues} onChange={(fields) => set({ fields })} />}
        {part === "protection" && (
          <div className="fields">
            <FieldShell label="Spam trap field" htmlFor="form-honeypot" error={issues.honeypotField} className="w-half" help="An input people never see. A submission that fills it in goes to Spam.">
              <TextInput id="form-honeypot" className="mono" value={d.honeypotField} maxLength={64} placeholder="_gotcha" onChange={(v) => set({ honeypotField: v ?? "" })} />
            </FieldShell>
            <FieldShell label="Least time to fill in" htmlFor="form-min" error={issues.minSubmitSeconds} aside="seconds" className="w-half" help="Sent faster than this goes to Spam. The site’s form must send the token Core gives it when the page loads.">
              <TextInput id="form-min" value={d.minSubmitSeconds} placeholder="0" onChange={(v) => set({ minSubmitSeconds: v ?? "" })} />
            </FieldShell>
            <FieldShell label="From one visitor" htmlFor="form-rate" error={issues.rateLimitPerMinute} aside="a minute" className="w-half">
              <TextInput id="form-rate" value={d.rateLimitPerMinute} placeholder="10" onChange={(v) => set({ rateLimitPerMinute: v ?? "" })} />
            </FieldShell>
            <FieldShell label="Most submissions" htmlFor="form-max" error={issues.maxSubmissions} className="w-half" help="The form stops taking more at this number.">
              <TextInput id="form-max" value={d.maxSubmissions} placeholder="No limit" onChange={(v) => set({ maxSubmissions: v ?? "" })} />
            </FieldShell>
            <FieldShell label="Sites that may post" error={issues.allowedOrigins} help="Site addresses such as https://example.com. Empty: any site.">
              <TagInput value={d.allowedOrigins} max={MAX_ORIGINS} label="Add a site address" onChange={(allowedOrigins) => set({ allowedOrigins })} />
            </FieldShell>
            <FieldShell label="CAPTCHA" htmlFor="form-captcha">
              <Select<FormDraft["captchaProvider"] | "none">
                id="form-captcha"
                value={d.captchaProvider || "none"}
                options={[
                  { value: "none", label: "Off" },
                  { value: "turnstile", label: "Cloudflare Turnstile" },
                  { value: "hcaptcha", label: "hCaptcha" },
                ]}
                onChange={(v) => set({ captchaProvider: v === "none" ? "" : v, captchaSecret: "" })}
                data-form-captcha=""
              />
            </FieldShell>
            {d.captchaProvider && (
              <>
                <FieldShell label="Site key" htmlFor="form-site-key" error={issues.captchaSiteKey} className="w-half">
                  <TextInput id="form-site-key" className="mono" value={d.captchaSiteKey} maxLength={256} onChange={(v) => set({ captchaSiteKey: v ?? "" })} />
                </FieldShell>
                <FieldShell label="Secret key" htmlFor="form-secret" error={issues.captchaSecret} className="w-half" help="Kept encrypted, and never shown again.">
                  <input id="form-secret" className="input mono" type="password" autoComplete="off" value={d.captchaSecret} placeholder={base?.hasCaptchaSecret ? "Saved. Type to replace" : ""} onChange={(e) => set({ captchaSecret: e.target.value })} />
                </FieldShell>
              </>
            )}
            <div className="fm-switches">
              <SwitchField id="form-strict" label="Only the listed fields" help="Refuse a submission with any other field." checked={d.strictFields} onChange={(strictFields) => set({ strictFields })} />
              <SwitchField id="form-key" label="Need an API key" help="For a server that posts for the site. A browser cannot send one safely." checked={d.requireApiKey} onChange={(requireApiKey) => set({ requireApiKey })} />
              <SwitchField id="form-ip" label="Keep IP addresses" help="Off: only a fingerprint that cannot be read back." checked={d.storeRawIp} onChange={(storeRawIp) => set({ storeRawIp })} />
            </div>
          </div>
        )}
      </form>
    </Modal>
  );
}

/** The form's status, as a dot and a word. */
export function StatusMark({ status }: { status: FormStatus }) {
  return (
    <span className={`fm-status fm-status-${status}`} data-form-status={status}>
      <Icon name={status === "active" ? "check" : status === "paused" ? "clock" : "lock"} size={13} />
      {FORM_STATUSES.find((x) => x.value === status)?.label ?? status}
    </span>
  );
}
