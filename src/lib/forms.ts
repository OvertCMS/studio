/**
 * Headless forms, without any screen: the form editor's draft (what Core will refuse, and only what
 * changed as the patch), the public address a site posts to, ready-made code for a form, and how a
 * submission reads in a table. Core keeps no layout: which steps a form has, and what shows when,
 * is the site's own code; Core takes, checks and stores what is sent.
 */
import { ApiError } from "./api";
import type { CreateFormInput, Form, FormField, FormFieldType, FormSettings, FormStatus, FormSubmission, SubmissionStatus, UpdateFormInput } from "./types";

export const FIELD_TYPES: { value: FormFieldType; label: string }[] = [
  { value: "text", label: "Text" },
  { value: "textarea", label: "Long text" },
  { value: "email", label: "Email" },
  { value: "tel", label: "Phone" },
  { value: "url", label: "Web address" },
  { value: "number", label: "Number" },
  { value: "boolean", label: "Yes or no" },
  { value: "date", label: "Date" },
  { value: "select", label: "One choice" },
  { value: "multi_select", label: "Several choices" },
  { value: "json", label: "JSON" },
];

export const FORM_STATUSES: { value: FormStatus; label: string }[] = [
  { value: "active", label: "Active" },
  { value: "paused", label: "Paused" },
  { value: "closed", label: "Closed" },
];

export const SUBMISSION_STATUSES: { value: SubmissionStatus; label: string }[] = [
  { value: "new", label: "New" },
  { value: "read", label: "Read" },
  { value: "spam", label: "Spam" },
  { value: "archived", label: "Archived" },
];

/** Core's defaults and limits (internal/domain/form.go, internal/core/forms.go). */
export const DEFAULT_HONEYPOT = "_gotcha";
export const DEFAULT_SUCCESS = "Thank you for your submission.";
export const DEFAULT_RATE = 10;
export const MAX_RATE = 600;
export const MAX_FIELDS = 100;
export const MAX_ORIGINS = 25;
export const MAX_NOTIFY = 10;
export const MAX_MIN_SUBMIT_MS = 60_000;
export const MAX_BULK = 200;
const SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const KEY = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;

/** A name as an address: "Demo request" → "demo-request". */
export function formSlug(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/, "");
}

/** The Core this site runs on has no forms yet (before 0.4): the route itself is missing, not one form. */
export function formsUnsupported(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 404 || err.status === 405) && err.code !== "form_not_found" && err.code !== "site_not_found";
}

// The editor's draft ------------------------------------------------------------------------------

export interface FormDraft {
  name: string;
  slug: string;
  description: string;
  status: FormStatus;
  fields: FormField[];
  honeypotField: string;
  /** Seconds, as typed. */
  minSubmitSeconds: string;
  strictFields: boolean;
  allowedOrigins: string[];
  redirectUrl: string;
  successMessage: string;
  rateLimitPerMinute: string;
  maxSubmissions: string;
  storeRawIp: boolean;
  requireApiKey: boolean;
  notifyEmails: string[];
  captchaProvider: "" | "turnstile" | "hcaptcha";
  captchaSiteKey: string;
  /** Only ever what was just typed: Core never sends the stored one back. */
  captchaSecret: string;
}

export function draftOf(form: Form | null): FormDraft {
  const s = form?.settings ?? {};
  return {
    name: form?.name ?? "",
    slug: form?.slug ?? "",
    description: form?.description ?? "",
    status: form?.status ?? "active",
    fields: (form?.fields ?? []).map((f) => ({ ...f, options: f.options ? [...f.options] : undefined })),
    honeypotField: s.honeypotField ?? DEFAULT_HONEYPOT,
    minSubmitSeconds: s.minSubmitMs ? String(s.minSubmitMs / 1000) : "",
    strictFields: s.strictFields ?? false,
    allowedOrigins: [...(s.allowedOrigins ?? [])],
    redirectUrl: s.redirectUrl ?? "",
    successMessage: s.successMessage ?? DEFAULT_SUCCESS,
    rateLimitPerMinute: String(s.rateLimitPerMinute || DEFAULT_RATE),
    maxSubmissions: s.maxSubmissions ? String(s.maxSubmissions) : "",
    storeRawIp: s.storeRawIp ?? false,
    requireApiKey: s.requireApiKey ?? false,
    notifyEmails: [...(s.notifyEmails ?? [])],
    captchaProvider: s.captchaProvider ?? "",
    captchaSiteKey: s.captchaSiteKey ?? "",
    captchaSecret: "",
  };
}

const whole = (text: string) => (/^\d+$/.test(text.trim()) ? Number(text.trim()) : text.trim() === "" ? 0 : NaN);
const isOrigin = (o: string) => o === "*" || /^https?:\/\/[^\s/?#]+\/?$/i.test(o);
const isEmail = (e: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);

/** What Core would refuse, by the draft's own names ("fields.2" for the third field); empty when it is fine. */
export function draftIssues(d: FormDraft, form: Form | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!d.name.trim()) out.name = "Give the form a name.";
  else if ([...d.name.trim()].length > 160) out.name = "Use at most 160 characters.";
  if (!SLUG.test(d.slug.trim())) out.slug = "Use lowercase letters, numbers, - and _, up to 64.";
  if ([...d.description.trim()].length > 2000) out.description = "Use at most 2,000 characters.";
  const seen = new Set<string>();
  d.fields.forEach((f, i) => {
    const key = f.key.trim();
    if (!key) out[`fields.${i}`] = "Give the field a key.";
    else if (!KEY.test(key)) out[`fields.${i}`] = "Use letters, numbers, _, - and dots, starting with a letter or number.";
    else if (seen.has(key)) out[`fields.${i}`] = `“${key}” is used twice.`;
    else if (key === (d.honeypotField.trim() || DEFAULT_HONEYPOT)) out[`fields.${i}`] = "This is the spam trap's name. Use another key.";
    seen.add(key);
  });
  if (d.fields.length > MAX_FIELDS) out.fields = `Use at most ${MAX_FIELDS} fields.`;
  if (d.honeypotField.trim().length > 64) out.honeypotField = "Use at most 64 characters.";
  const seconds = d.minSubmitSeconds.trim() === "" ? 0 : Number(d.minSubmitSeconds);
  if (!Number.isFinite(seconds) || seconds < 0 || seconds > MAX_MIN_SUBMIT_MS / 1000) out.minSubmitSeconds = "Between 0 and 60 seconds.";
  const rate = whole(d.rateLimitPerMinute);
  if (!Number.isFinite(rate) || rate > MAX_RATE) out.rateLimitPerMinute = `Between 1 and ${MAX_RATE}.`;
  if (!Number.isFinite(whole(d.maxSubmissions))) out.maxSubmissions = "A whole number, or empty for no limit.";
  const redirect = d.redirectUrl.trim();
  if (redirect && !/^https?:\/\/\S+$/i.test(redirect) && !/^\/(?!\/)\S*$/.test(redirect)) out.redirectUrl = "A full web address, or a path such as /thanks.";
  if ([...d.successMessage].length > 500) out.successMessage = "Use at most 500 characters.";
  if (d.allowedOrigins.length > MAX_ORIGINS) out.allowedOrigins = `Use at most ${MAX_ORIGINS} sites.`;
  const badOrigin = d.allowedOrigins.find((o) => !isOrigin(o));
  if (badOrigin) out.allowedOrigins = `“${badOrigin}” is not a site address. Use https://example.com.`;
  if (d.notifyEmails.length > MAX_NOTIFY) out.notifyEmails = `Use at most ${MAX_NOTIFY} addresses.`;
  const badEmail = d.notifyEmails.find((e) => !isEmail(e));
  if (badEmail) out.notifyEmails = `“${badEmail}” is not an email address.`;
  if (d.captchaProvider && !form?.hasCaptchaSecret && !d.captchaSecret.trim()) out.captchaSecret = "The check needs its secret key.";
  if (d.captchaProvider && !d.captchaSiteKey.trim()) out.captchaSiteKey = "The site's form shows the check with this key.";
  return out;
}

function cleanFields(fields: FormField[]): FormField[] {
  return fields.map((f) => {
    const type = f.type ?? "text";
    const options = type === "select" || type === "multi_select" ? (f.options ?? []).map((o) => o.trim()).filter(Boolean) : [];
    return {
      key: f.key.trim(),
      ...(f.label?.trim() ? { label: f.label.trim() } : {}),
      type,
      ...(f.required ? { required: true } : {}),
      ...(f.hidden ? { hidden: true } : {}),
      ...(options.length ? { options } : {}),
    };
  });
}

function settingsOf(d: FormDraft): Required<FormSettings> {
  return {
    honeypotField: d.honeypotField.trim() || DEFAULT_HONEYPOT,
    minSubmitMs: Math.round(Number(d.minSubmitSeconds || 0) * 1000),
    strictFields: d.strictFields,
    allowedOrigins: d.allowedOrigins.map((o) => o.replace(/\/$/, "")),
    redirectUrl: d.redirectUrl.trim(),
    successMessage: d.successMessage.trim() || DEFAULT_SUCCESS,
    rateLimitPerMinute: whole(d.rateLimitPerMinute) || DEFAULT_RATE,
    maxSubmissions: whole(d.maxSubmissions),
    storeRawIp: d.storeRawIp,
    requireApiKey: d.requireApiKey,
    notifyEmails: d.notifyEmails.map((e) => e.trim()),
    captchaProvider: d.captchaProvider,
    captchaSiteKey: d.captchaSiteKey.trim(),
  };
}

/** A form's settings with the ones Core leaves out (empty, zero, off) written out. */
export const fullSettings = (form: Form): Required<FormSettings> => settingsOf(draftOf(form));

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export function createInput(d: FormDraft): CreateFormInput {
  return {
    slug: d.slug.trim(),
    name: d.name.trim(),
    ...(d.description.trim() ? { description: d.description.trim() } : {}),
    status: d.status,
    fields: cleanFields(d.fields),
    settings: settingsOf(d),
    ...(d.captchaProvider && d.captchaSecret.trim() ? { captchaSecret: d.captchaSecret.trim() } : {}),
  };
}

/** Only what changed, against the version the draft was opened on; null when nothing did. */
export function updateInput(d: FormDraft, form: Form): UpdateFormInput | null {
  const before = draftOf(form);
  const out: UpdateFormInput = {};
  if (d.name.trim() !== form.name) out.name = d.name.trim();
  if (d.slug.trim() !== form.slug) out.slug = d.slug.trim();
  if (d.description.trim() !== (form.description ?? "")) out.description = d.description.trim();
  if (d.status !== form.status) out.status = d.status;
  const fields = cleanFields(d.fields);
  if (!same(fields, cleanFields(before.fields))) out.fields = fields;
  const now = settingsOf(d);
  const was = settingsOf(before);
  const settings = Object.fromEntries(Object.entries(now).filter(([k, v]) => !same(v, was[k as keyof FormSettings]))) as FormSettings;
  if (Object.keys(settings).length) out.settings = settings;
  if (d.captchaProvider && d.captchaSecret.trim()) out.captchaSecret = d.captchaSecret.trim();
  // Turned off: Core forgets the secret too.
  else if (!d.captchaProvider && form.hasCaptchaSecret) out.clearCaptchaSecret = true;
  return Object.keys(out).length ? { ...out, expectedVersion: form.version } : null;
}

// The public side -----------------------------------------------------------------------------------

/**
 * A form's public address. `base` is an origin or a Delivery address (`https://…/delivery/v1`,
 * with or without Cloud's `?site=`); `site` is named unless it is that Core's own default.
 */
export function formAddress(base: string, slug: string, site?: string | null, submissions = true): string {
  const u = new URL(base);
  const out = new URL(u.origin);
  const at = u.pathname.indexOf("/delivery/v1");
  out.pathname = `${at > 0 ? u.pathname.slice(0, at) : ""}/delivery/v1/forms/${encodeURIComponent(slug)}${submissions ? "/submissions" : ""}`;
  const which = site || u.searchParams.get("site");
  if (which) out.searchParams.set("site", which);
  return out.href;
}

export const isLoopback = (url: string) => {
  try {
    return /^(localhost|127(\.\d+){3}|\[::1\]|.+\.localhost)$/i.test(new URL(url).hostname);
  } catch {
    return false;
  }
};

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
type Attrs = Record<string, string | boolean | undefined>;
const open = (tag: string, attrs: Attrs = {}) =>
  `<${tag}${Object.entries(attrs)
    .filter(([, v]) => v !== undefined && v !== false)
    .map(([k, v]) => (v === true ? ` ${k}` : ` ${k}="${esc(String(v))}"`))
    .join("")}>`;
const el = (tag: string, attrs: Attrs, inner = "") => `${open(tag, attrs)}${inner}</${tag}>`;

const CAPTCHA = {
  turnstile: { className: "cf-turnstile", src: "https://challenges.cloudflare.com/turnstile/v0/api.js" },
  hcaptcha: { className: "h-captcha", src: "https://js.hcaptcha.com/1/api.js" },
} as const;

const EXAMPLE: FormField[] = [
  { key: "name", label: "Name", type: "text", required: true },
  { key: "email", label: "Email", type: "email", required: true },
  { key: "message", label: "Message", type: "textarea" },
];

type SnippetForm = Pick<Form, "slug" | "name" | "fields" | "settings">;

function control(f: FormField): string[] {
  const name = f.key;
  const required = f.required;
  const label = esc(f.label || f.key);
  const type = f.type ?? "text";
  if (f.hidden) return [open("input", { type: "hidden", name, value: "" })];
  if (type === "textarea" || type === "json") return [el("label", {}, `${label} ${el("textarea", { name, required, rows: "4" })}`)];
  if (type === "boolean") return [el("label", {}, `${open("input", { type: "checkbox", name, value: "true", required })} ${label}`)];
  if (type === "select") {
    return [`${open("label")}${label}`, `  ${open("select", { name, required })}`, ...(f.options ?? []).map((o) => `    ${el("option", {}, esc(o))}`), "  </select>", "</label>"];
  }
  if (type === "multi_select") return [open("fieldset"), `  ${el("legend", {}, label)}`, ...(f.options ?? []).map((o) => `  ${el("label", {}, `${open("input", { type: "checkbox", name, value: o })} ${esc(o)}`)}`), "</fieldset>"];
  return [el("label", {}, `${label} ${open("input", { type, name, required })}`)];
}

/** A plain HTML form that works without a framework. */
export function htmlSnippet(form: SnippetForm, base: string, site?: string | null): string {
  const s = form.settings ?? {};
  const fields = form.fields?.length ? form.fields : EXAMPLE;
  const lines = [open("form", { action: formAddress(base, form.slug, site), method: "post", "data-form": form.slug })];
  for (const f of fields) lines.push(...control(f).map((l) => `  ${l}`));
  lines.push("  <!-- Spam trap: people never see it, so it must stay empty. -->");
  lines.push(`  ${el("div", { "aria-hidden": "true", style: "position:absolute;left:-9999px" }, open("input", { name: s.honeypotField || DEFAULT_HONEYPOT, tabindex: "-1", autocomplete: "off" }))}`);
  if (s.minSubmitMs) lines.push(`  ${open("input", { type: "hidden", name: "_submitToken" })}`);
  if (s.captchaProvider) lines.push(`  ${el("div", { class: CAPTCHA[s.captchaProvider].className, "data-sitekey": s.captchaSiteKey ?? "" })}`);
  lines.push(`  ${el("button", { type: "submit" }, "Send")}`, "</form>");
  if (s.captchaProvider) lines.push(el("script", { src: CAPTCHA[s.captchaProvider].src, async: true, defer: true }));
  if (s.minSubmitMs) {
    lines.push(
      open("script"),
      "  // Proves how long the form was open: fetched when the page loads.",
      `  fetch(${JSON.stringify(formAddress(base, form.slug, site, false))})`,
      "    .then((r) => r.json())",
      `    .then(({ form }) => { document.querySelector('[data-form="${form.slug}"] [name="_submitToken"]').value = form.submitToken; });`,
      "</script>",
    );
  }
  return lines.join("\n");
}

/** The same with fetch: no page change, one entry however often the button is pressed. */
export function fetchSnippet(form: SnippetForm, base: string, site?: string | null): string {
  const s = form.settings ?? {};
  const several = (form.fields ?? []).filter((f) => f.type === "multi_select").map((f) => f.key);
  return [
    '// In a <script type="module">.',
    `const el = document.querySelector('[data-form="${form.slug}"]');`,
    `const url = ${JSON.stringify(formAddress(base, form.slug, site))};`,
    ...(s.minSubmitMs ? [`const { form } = await fetch(${JSON.stringify(formAddress(base, form.slug, site, false))}).then((r) => r.json());`] : []),
    "let key = crypto.randomUUID(); // the same for every retry of one submission",
    "",
    'el.addEventListener("submit", async (event) => {',
    "  event.preventDefault();",
    "  const values = new FormData(el);",
    "  const data = Object.fromEntries(values);",
    ...several.map((k) => `  data[${JSON.stringify(k)}] = values.getAll(${JSON.stringify(k)});`),
    ...(s.minSubmitMs ? ["  data._submitToken = form.submitToken;"] : []),
    "  const res = await fetch(url, {",
    '    method: "POST",',
    '    headers: { "Content-Type": "application/json", "Idempotency-Key": key },',
    "    body: JSON.stringify(data),",
    "  });",
    "  const body = await res.json();",
    '  if (!res.ok) throw new Error(body.error?.message ?? "Could not send.");',
    "  if (body.redirectUrl) location.assign(body.redirectUrl);",
    "  else el.replaceWith(body.message);",
    "  key = crypto.randomUUID();",
    "});",
  ].join("\n");
}

// Submissions ----------------------------------------------------------------------------------------

/** A value in words, on one line: lists joined, yes and no, objects as JSON. */
export function valueText(v: unknown): string {
  if (v === null || v === undefined || v === "") return "";
  if (typeof v === "boolean") return v ? "Yes" : "No";
  if (Array.isArray(v)) return v.map(valueText).filter(Boolean).join(", ");
  if (typeof v === "object") return JSON.stringify(v);
  return String(v).replace(/\s+/g, " ").trim();
}

export interface Column {
  key: string;
  label: string;
}

/** "company_size" → "Company size". */
export const keyLabel = (key: string) => key.replace(/[._-]+/g, " ").replace(/([a-z0-9])([A-Z])/g, "$1 $2").trim().toLowerCase().replace(/^./, (c) => c.toUpperCase());

/** The form's own fields in their order, then every other key submissions carry. */
export function columnsOf(form: Pick<Form, "fields">, discovered: readonly string[]): Column[] {
  const out: Column[] = (form.fields ?? []).map((f) => ({ key: f.key, label: f.label || keyLabel(f.key) }));
  const known = new Set(out.map((c) => c.key));
  for (const key of discovered) if (!known.has(key)) out.push({ key, label: keyLabel(key) });
  return out;
}

/** Who or what a submission is about: a name, else an email, else its first value. */
export function submissionTitle(s: Pick<FormSubmission, "data">, columns: readonly Column[]): string {
  const at = (re: RegExp) => Object.keys(s.data).find((k) => re.test(k) && typeof s.data[k] === "string" && valueText(s.data[k]));
  const key = at(/^(full[_-]?)?name$/i) ?? at(/name$/i) ?? at(/e-?mail/i) ?? columns.map((c) => c.key).find((k) => valueText(s.data[k])) ?? Object.keys(s.data)[0];
  return (key && valueText(s.data[key])) || "Submission";
}
