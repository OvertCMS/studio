/**
 * Three-way content sync planner for OvertCMS Studio Desktop (local Core <-> OvertCMS Cloud Core).
 *
 * Mirrors `plan.ts` (code sync) for Core's portable NDJSON format:
 * - Parses local and Cloud NDJSON exports into canonical keyed records (`site:settings`,
 *   `component:<slug>`, `post_type:<slug>`, `entry:<id>`, `redirect:<fromPath>`, `form:<slug>`).
 * - Computes deterministic content hashes that ignore volatile per-instance fields (`siteId`,
 *   timestamps, version numbers, ETags, `baseUrl`, instance-specific media URLs/IDs when a
 *   matching media SHA-256 exists) so identical content across local and Cloud never false-diffs.
 * - Plans push (local -> Cloud), pull (Cloud -> local), and conflicts (both edited same item).
 * - Builds minimal surgical NDJSON patches containing ONLY the records that need to move,
 *   always stripping `baseUrl` so neither environment overwrites the other's domain, and leaving
 *   each side's agent kill switch (`agentWritesPaused`) as it is.
 *
 * Forms move as definitions only. What visitors sent (`form_submission`) belongs to the Core that
 * received it: it is never read from an export, planned or written to a patch, so test submissions
 * on this computer cannot reach Cloud's inbox and Cloud's cannot be replaced. Core's import upserts a
 * form by its slug and leaves its submissions and CAPTCHA secret alone, and a form deleted on one
 * side is never deleted on the other, because its submissions would go with it. The review says so
 * (`deletedHere`).
 *
 * Pure: zero I/O. `engine.ts` fetches exports, syncs media first, and executes the plan.
 */
import { DEFAULT_HONEYPOT, DEFAULT_RATE, DEFAULT_SUCCESS } from "../forms";
import type { Change, Side } from "./plan";

export type ContentKind = "site" | "component" | "post_type" | "entry" | "redirect" | "form";

export interface PortableRecord {
  type: string;
  data: Record<string, unknown>;
}

export interface PortableMediaRecord {
  id: string;
  sha256: string;
  filename: string;
  byteSize: number;
  mimeType: string;
  url: string;
  /** This Core has the record but not the file (see `markMissing`). */
  missing?: boolean;
  raw: PortableRecord;
}

export interface ContentRecordMeta {
  key: string;
  kind: ContentKind;
  label: string;
  detail?: string;
  hash: string;
  raw: PortableRecord;
  /** Media asset IDs referenced directly by this record (used to bundle media records in patches). */
  mediaIds: string[];
}

export interface ContentSnapshot {
  header: PortableRecord | null;
  records: Record<string, ContentRecordMeta>;
  hashes: Record<string, string>;
  mediaById: Record<string, PortableMediaRecord>;
  mediaBySha256: Record<string, PortableMediaRecord>;
}

/** Key -> canonical hash of what both Cores agreed on at the last sync. */
export type ContentBase = Record<string, string>;

export interface ContentSyncItem {
  key: string;
  kind: ContentKind;
  label: string;
  detail?: string;
  change: Change;
}

export interface ContentConflict {
  key: string;
  kind: ContentKind;
  label: string;
  detail?: string;
  here: Change;
  cloud: Change;
}

export interface ContentSyncPlan {
  push: ContentSyncItem[];
  pull: ContentSyncItem[];
  conflicts: ContentConflict[];
  /** Deleted here, unchanged and still there on Cloud. An import never deletes: only what the person confirms goes (see `canDeleteLive`). */
  deletedHere: ContentSyncItem[];
  unchanged: number;
  firstSync: boolean;
}

// Pure deterministic SHA-256 (synchronous, zero Node/WebCrypto dependency so planning stays pure) ---------

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const padLen = ((bytes.length + 9 + 63) >> 6) << 6;
  const buf = new Uint8Array(padLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(padLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(padLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let off = 0; off < padLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15]! >>> 7) | (w[i - 15]! << 25)) ^ ((w[i - 15]! >>> 18) | (w[i - 15]! << 14)) ^ (w[i - 15]! >>> 3);
      const s1 = ((w[i - 2]! >>> 17) | (w[i - 2]! << 15)) ^ ((w[i - 2]! >>> 19) | (w[i - 2]! << 13)) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + K[i]! + w[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((x) => x.toString(16).padStart(8, "0")).join("");
}

function stableStringify(v: unknown): string {
  if (v === null || v === undefined) return "null";
  if (typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  const entries = Object.entries(v as Record<string, unknown>)
    .filter(([, val]) => val !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, val]) => `${JSON.stringify(k)}:${stableStringify(val)}`).join(",")}}`;
}

// Canonicalization & media reference tracking ------------------------------------------------------------

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

const MISSING = "missing:";
/** A media record that says its file is not there. Its hash is free then: Core takes the file as a new one instead of answering with this record. */
const markMissing = (rec: PortableRecord): PortableRecord => ({ ...rec, data: { ...rec.data, sha256: `${MISSING}${str(rec.data.sha256)}` } });

const mediaToken = (m: PortableMediaRecord) => (m.sha256 ? `media:sha256:${m.sha256}` : `media:id:${m.id}`);

/** Addresses in text and HTML: absolute, or from the site's root. Stops at quotes, also escaped ones (`&#34;`, `\"`). */
const URL_IN_TEXT = /(?:https?:\/\/|\/)[^\s"'<>()\\&]+/g;
/** Core's own media routes: `/delivery/v1/media/<id>`, and the short `/media/<id>`. */
const MEDIA_ROUTE = /^(?:https?:\/\/[^/]+)?\/(?:delivery\/v1\/)?media\/([A-Za-z0-9_-]+)/;
/**
 * An asset named by its id inside a string: `<img data-asset-id="…">` in rich text, and `assetId` or
 * `posterAssetId` in the JSON of a `<cms-block data-props="…">`, where the quotes are escaped.
 */
const ASSET_ID_IN_TEXT = /((?:data-asset-id|assetId|posterAssetId)(?:\\|&quot;|&#34;|&#39;|["'=:\s])+)([A-Za-z0-9_-]+)/g;

/** Replaces the media addresses in a string; `to` gives the new address, or undefined to leave one alone. */
function replaceMediaUrls(text: string, mediaById: Record<string, PortableMediaRecord>, mediaByUrl: Map<string, PortableMediaRecord>, to: (m: PortableMediaRecord) => string | undefined): string {
  if (!text.includes("/")) return text;
  return text.replace(URL_IN_TEXT, (url) => {
    const exact = mediaByUrl.get(url);
    if (exact) return to(exact) ?? url;
    const route = MEDIA_ROUTE.exec(url);
    const m = route ? mediaById[route[1]!] : undefined;
    const next = m && to(m);
    return next === undefined ? url : next + url.slice(route![0].length);
  });
}

function collectAndNormalizeMedia(
  value: unknown,
  mediaById: Record<string, PortableMediaRecord>,
  mediaByUrl: Map<string, PortableMediaRecord>,
  found: Set<string>,
): unknown {
  if (typeof value === "string") {
    const token = (m: PortableMediaRecord) => {
      found.add(m.id);
      return mediaToken(m);
    };
    return replaceMediaUrls(value, mediaById, mediaByUrl, token).replace(ASSET_ID_IN_TEXT, (all, before: string, id: string) => {
      const m = mediaById[id];
      return m ? before + token(m) : all;
    });
  }
  if (value === null || value === undefined || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => collectAndNormalizeMedia(item, mediaById, mediaByUrl, found));
  }
  const obj = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const mediaMatch = mediaById[str(obj.assetId)];
  for (const [k, v] of Object.entries(obj)) {
    const named = k === "assetId" || k === "posterAssetId" ? mediaById[str(v)] : undefined;
    if (named) {
      found.add(named.id);
      out[k] = named.sha256 ? mediaToken(named) : named.id;
    } else if (k === "url" && mediaMatch && typeof v === "string") {
      // Media URL differs between local Core and Cloud R2; normalize to SHA-256/ID so synced entries match.
      out[k] = mediaMatch.sha256 ? mediaToken(mediaMatch) : mediaMatch.id;
    } else {
      out[k] = collectAndNormalizeMedia(v, mediaById, mediaByUrl, found);
    }
  }
  return out;
}

function normalizeFields(fields: unknown): unknown {
  if (!Array.isArray(fields)) return fields ?? [];
  return fields.map((f) => {
    if (!f || typeof f !== "object") return f;
    const copy = { ...(f as Record<string, unknown>) };
    // Core assigns per-instance field IDs on import; exclude volatile `id`.
    delete copy.id;
    if (copy.constraints && typeof copy.constraints === "object") {
      const c = { ...(copy.constraints as Record<string, unknown>) };
      if (c.of && typeof c.of === "object") {
        const ofObj = { ...(c.of as Record<string, unknown>) };
        if (Array.isArray(ofObj.fields)) ofObj.fields = normalizeFields(ofObj.fields);
        if (Array.isArray(ofObj.variants)) {
          ofObj.variants = ofObj.variants.map((vr) => {
            if (!vr || typeof vr !== "object") return vr;
            const vc = { ...(vr as Record<string, unknown>) };
            if (Array.isArray(vc.fields)) vc.fields = normalizeFields(vc.fields);
            return vc;
          });
        }
        c.of = ofObj;
      }
      copy.constraints = c;
    }
    return copy;
  });
}

function canonicalComponent(d: Record<string, unknown>) {
  return {
    slug: str(d.slug),
    label: str(d.label),
    description: str(d.description),
    fields: normalizeFields(d.fields),
  };
}

function canonicalPostType(d: Record<string, unknown>) {
  return {
    slug: str(d.slug),
    name: str(d.name),
    singularName: str(d.singularName),
    pluralName: str(d.pluralName),
    description: str(d.description),
    kind: str(d.kind) || "collection",
    urlTemplate: str(d.urlTemplate),
    icon: str(d.icon),
    fields: normalizeFields(d.fields),
  };
}

function canonicalRedirect(d: Record<string, unknown>) {
  return {
    fromPath: str(d.fromPath),
    toPath: str(d.toPath),
    statusCode: typeof d.statusCode === "number" ? d.statusCode : 301,
    enabled: d.enabled !== false,
  };
}

/** What a form is on one Core only: its identity, history, secret and what was sent to it. */
const FORM_LOCAL_KEYS = ["id", "siteId", "version", "createdBy", "createdAt", "updatedAt", "submissionCounts", "lastSubmissionAt", "hasCaptchaSecret", "captchaSecret", "captchaSecretEncrypted"];

/** A form record as it may leave a Core: its definition, never a secret, a count or a submission. */
function portableForm(d: Record<string, unknown>): Record<string, unknown> {
  const out = Object.fromEntries(Object.entries(d).filter(([k]) => k !== "submissions" && !FORM_LOCAL_KEYS.includes(k)));
  if (out.settings && typeof out.settings === "object") {
    out.settings = Object.fromEntries(Object.entries(out.settings as Record<string, unknown>).filter(([k]) => !/secret/i.test(k)));
  }
  return out;
}

/** Core leaves out empty, zero and off values, and writes its defaults in: all of them read alike. */
const FORM_DEFAULTS: Record<string, unknown> = { honeypotField: DEFAULT_HONEYPOT, successMessage: DEFAULT_SUCCESS, rateLimitPerMinute: DEFAULT_RATE };
const isEmpty = (v: unknown) => v === undefined || v === null || v === "" || v === 0 || v === false || (Array.isArray(v) && v.length === 0);

function canonicalForm(raw: Record<string, unknown>) {
  const d = portableForm(raw);
  const settings = d.settings && typeof d.settings === "object" ? (d.settings as Record<string, unknown>) : {};
  const fields = Array.isArray(d.fields) ? d.fields : [];
  return {
    slug: str(d.slug).toLowerCase(),
    name: str(d.name) || str(d.slug).toLowerCase(),
    description: str(d.description),
    status: str(d.status) || "active",
    fields: fields.map((f) => (f && typeof f === "object" ? Object.fromEntries(Object.entries(f as Record<string, unknown>).filter(([k, v]) => k !== "id" && !isEmpty(v))) : f)),
    settings: Object.fromEntries(Object.entries(settings).filter(([k, v]) => !isEmpty(v) && v !== FORM_DEFAULTS[k])),
  };
}

function canonicalSite(d: Record<string, unknown>, mediaById: Record<string, PortableMediaRecord>, found: Set<string>) {
  const vis = d.visibility && typeof d.visibility === "object" ? JSON.parse(JSON.stringify(d.visibility)) as Record<string, unknown> : null;
  if (vis) {
    const seo = vis.seo as Record<string, unknown> | undefined;
    const ogId = str(seo?.defaultOgImageAssetId);
    if (ogId && mediaById[ogId]) {
      found.add(ogId);
      seo!.defaultOgImageAssetId = mediaById[ogId]!.sha256 ? `media:sha256:${mediaById[ogId]!.sha256}` : ogId;
    }
    const aeo = vis.aeo as Record<string, unknown> | undefined;
    const entity = aeo?.entity as Record<string, unknown> | undefined;
    const logoId = str(entity?.logoAssetId);
    if (logoId && mediaById[logoId]) {
      found.add(logoId);
      entity!.logoAssetId = mediaById[logoId]!.sha256 ? `media:sha256:${mediaById[logoId]!.sha256}` : logoId;
    }
  }
  const locales = Array.isArray(d.locales) ? d.locales.map((x) => str(x)).filter(Boolean) : [];
  // Deliberately exclude `baseUrl`, `slug`, `id`, timestamps, and `metadataVersion`.
  return {
    name: str(d.name),
    defaultLocale: str(d.defaultLocale) || "en",
    locales,
    timezone: str(d.timezone),
    instruction: str(d.instruction),
    visibility: vis,
  };
}

function entryLabel(d: Record<string, unknown>): { label: string; detail: string } {
  const pt = str(d.postTypeSlug) || "entry";
  const slug = str(d.slug);
  const locale = str(d.locale);
  const display = str(d.displayLabel);
  const draft = d.draftData && typeof d.draftData === "object" ? (d.draftData as Record<string, unknown>) : {};
  const title = display || str(draft.title) || str(draft.name) || str(draft.heading) || slug || str(d.id);
  const detail = [pt, slug ? `/${slug}` : "", locale && locale !== "en" ? locale : ""].filter(Boolean).join(" · ");
  return { label: title, detail };
}

/** Parses an OvertCMS Core NDJSON export into a canonical ContentSnapshot. */
export function parsePortableNDJSON(text: string): ContentSnapshot {
  let header: PortableRecord | null = null;
  const rawRecords: PortableRecord[] = [];
  // No prototype: ids found in text are looked up here ("constructor" is not an asset).
  const mediaById: Record<string, PortableMediaRecord> = Object.create(null) as Record<string, PortableMediaRecord>;
  const mediaBySha256: Record<string, PortableMediaRecord> = {};
  const mediaByUrl = new Map<string, PortableMediaRecord>();

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object") continue;
    const rec = parsed as PortableRecord;
    if (typeof rec.type !== "string" || !rec.data || typeof rec.data !== "object") continue;
    if (rec.type === "header") {
      header = rec;
      continue;
    }
    if (rec.type === "media") {
      const id = str(rec.data.id);
      if (!id) continue;
      const written = str(rec.data.sha256);
      const missing = written.startsWith(MISSING);
      const sha256 = missing ? written.slice(MISSING.length) : written;
      const m: PortableMediaRecord = {
        id,
        sha256,
        filename: str(rec.data.filename),
        byteSize: typeof rec.data.byteSize === "number" ? rec.data.byteSize : 0,
        mimeType: str(rec.data.mimeType),
        url: str(rec.data.url),
        ...(missing ? { missing } : {}),
        raw: missing ? { ...rec, data: { ...rec.data, sha256 } } : rec,
      };
      mediaById[id] = m;
      if (sha256 && (!missing || !mediaBySha256[sha256])) mediaBySha256[sha256] = m;
      if (m.url) mediaByUrl.set(m.url, m);
      continue;
    }
    rawRecords.push(rec);
  }

  const records: Record<string, ContentRecordMeta> = {};
  const hashes: Record<string, string> = {};

  for (const rec of rawRecords) {
    const d = rec.data;
    if (rec.type === "site") {
      const found = new Set<string>();
      const canon = canonicalSite(d, mediaById, found);
      const hash = sha256Hex(stableStringify(canon));
      const key = "site:settings";
      records[key] = { key, kind: "site", label: "Site settings", detail: str(d.name) || undefined, hash, raw: rec, mediaIds: [...found] };
      hashes[key] = hash;
    } else if (rec.type === "component") {
      const slug = str(d.slug);
      if (!slug) continue;
      const hash = sha256Hex(stableStringify(canonicalComponent(d)));
      const key = `component:${slug}`;
      records[key] = { key, kind: "component", label: str(d.label) || slug, detail: `Component · ${slug}`, hash, raw: rec, mediaIds: [] };
      hashes[key] = hash;
    } else if (rec.type === "post_type") {
      const slug = str(d.slug);
      if (!slug) continue;
      const hash = sha256Hex(stableStringify(canonicalPostType(d)));
      const key = `post_type:${slug}`;
      records[key] = { key, kind: "post_type", label: str(d.pluralName) || str(d.name) || slug, detail: `Collection · ${slug}`, hash, raw: rec, mediaIds: [] };
      hashes[key] = hash;
    } else if (rec.type === "entry") {
      const id = str(d.id);
      if (!id) continue;
      const found = new Set<string>();
      const canon = {
        id,
        postTypeSlug: str(d.postTypeSlug),
        slug: str(d.slug),
        locale: str(d.locale) || "en",
        status: str(d.status) || "draft",
        translationGroupId: str(d.translationGroupId),
        scheduledAt: d.scheduledAt ?? null,
        unpublishAt: d.unpublishAt ?? null,
        draftData: collectAndNormalizeMedia(d.draftData ?? {}, mediaById, mediaByUrl, found),
        publishedData: d.status === "published" && d.publishedData ? collectAndNormalizeMedia(d.publishedData, mediaById, mediaByUrl, found) : null,
      };
      const hash = sha256Hex(stableStringify(canon));
      const key = `entry:${id}`;
      const { label, detail } = entryLabel(d);
      records[key] = { key, kind: "entry", label, detail, hash, raw: rec, mediaIds: [...found] };
      hashes[key] = hash;
    } else if (rec.type === "redirect") {
      const fromPath = str(d.fromPath);
      if (!fromPath) continue;
      const hash = sha256Hex(stableStringify(canonicalRedirect(d)));
      const key = `redirect:${fromPath}`;
      records[key] = { key, kind: "redirect", label: `${fromPath} → ${str(d.toPath)}`, detail: "Redirect", hash, raw: rec, mediaIds: [] };
      hashes[key] = hash;
    } else if (rec.type === "form") {
      const slug = str(d.slug).toLowerCase();
      if (!slug) continue;
      const hash = sha256Hex(stableStringify(canonicalForm(d)));
      const key = `form:${slug}`;
      records[key] = { key, kind: "form", label: str(d.name) || slug, detail: `Form · ${slug}`, hash, raw: { type: "form", data: portableForm(d) }, mediaIds: [] };
      hashes[key] = hash;
    }
    // Any other type is not Studio's to move; `form_submission` above all (see the top of the file).
  }

  return { header, records, hashes, mediaById, mediaBySha256 };
}

// 3-way planning -----------------------------------------------------------------------------------------

const KIND_ORDER: Record<ContentKind, number> = { site: 0, component: 1, post_type: 2, entry: 3, redirect: 4, form: 5 };
const changeOf = (now: string | undefined, base: string | undefined): Change => (now === undefined ? "removed" : base === undefined ? "added" : "changed");

function sortItems<T extends { kind: ContentKind; label: string; key: string }>(items: T[]): T[] {
  return items.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.label.localeCompare(b.label) || a.key.localeCompare(b.key));
}

export function planContentSync(here: ContentSnapshot, cloud: ContentSnapshot, base: ContentBase | null | undefined, opts: { prefer?: Side } = {}): ContentSyncPlan {
  const firstSync = !base || Object.keys(base).length === 0;
  const b: ContentBase = base ?? {};
  const plan: ContentSyncPlan = { push: [], pull: [], conflicts: [], deletedHere: [], unchanged: 0, firstSync };
  const keys = [...new Set([...Object.keys(here.hashes), ...Object.keys(cloud.hashes), ...Object.keys(b)])].sort();

  for (const key of keys) {
    const h = here.hashes[key];
    const c = cloud.hashes[key];
    if (h === c) {
      if (h !== undefined) plan.unchanged++;
      continue;
    }
    const hm = here.records[key];
    const cm = cloud.records[key];

    // Also what a first sync that broke off had not reached yet.
    if (firstSync || (opts.prefer && b[key] === undefined)) {
      if (opts.prefer === "here") {
        if (hm) plan.push.push({ key, kind: hm.kind, label: hm.label, detail: hm.detail, change: c === undefined ? "added" : "changed" });
        continue;
      }
      if (opts.prefer === "cloud") {
        if (cm) plan.pull.push({ key, kind: cm.kind, label: cm.label, detail: cm.detail, change: h === undefined ? "added" : "changed" });
        continue;
      }
      if (hm && !cm) {
        plan.push.push({ key, kind: hm.kind, label: hm.label, detail: hm.detail, change: "added" });
      } else if (cm && !hm) {
        plan.pull.push({ key, kind: cm.kind, label: cm.label, detail: cm.detail, change: "added" });
      } else if (hm && cm) {
        plan.conflicts.push({ key, kind: hm.kind, label: hm.label, detail: hm.detail || cm.detail, here: "changed", cloud: "changed" });
      }
      continue;
    }

    const prev = b[key];
    const hereMoved = h !== prev;
    const cloudMoved = c !== prev;

    if (hereMoved && !cloudMoved) {
      // Core NDJSON import is additive (intentional deletes use `status: "trashed"` which is a "changed" push).
      // A record that is gone here is still live: it is reported, never dropped in silence.
      if (hm) plan.push.push({ key, kind: hm.kind, label: hm.label, detail: hm.detail, change: changeOf(h, prev) });
      else if (cm) plan.deletedHere.push({ key, kind: cm.kind, label: cm.label, detail: cm.detail, change: "removed" });
    } else if (cloudMoved && !hereMoved) {
      if (cm) plan.pull.push({ key, kind: cm.kind, label: cm.label, detail: cm.detail, change: changeOf(c, prev) });
    } else if (hereMoved && cloudMoved) {
      // If one side removed and the other still has it, keep the surviving side rather than silently dropping.
      if (hm && cm) {
        plan.conflicts.push({
          key,
          kind: hm.kind,
          label: hm.label,
          detail: hm.detail || cm.detail,
          here: changeOf(h, prev),
          cloud: changeOf(c, prev),
        });
      } else if (hm) {
        plan.push.push({ key, kind: hm.kind, label: hm.label, detail: hm.detail, change: changeOf(h, prev) });
      } else if (cm) {
        plan.pull.push({ key, kind: cm.kind, label: cm.label, detail: cm.detail, change: changeOf(c, prev) });
      }
    }
  }

  sortItems(plan.push);
  sortItems(plan.pull);
  sortItems(plan.conflicts);
  sortItems(plan.deletedHere);
  return plan;
}

/**
 * What Studio may delete on the live site when the person says so. A redirect is only a rule. A form
 * takes its submissions with it, and a collection, a component or a purged entry cannot be brought
 * back from here: those are deleted in the live site's own admin.
 */
export const canDeleteLive = (item: { kind: ContentKind }) => item.kind === "redirect";

export function resolveContent(plan: ContentSyncPlan, choices: Record<string, Side>, here: ContentSnapshot, cloud: ContentSnapshot): ContentSyncPlan {
  const next: ContentSyncPlan = { ...plan, push: [...plan.push], pull: [...plan.pull], conflicts: [] };
  for (const x of plan.conflicts) {
    const side = choices[x.key];
    if (!side) {
      next.conflicts.push(x);
      continue;
    }
    if (side === "here") {
      const hm = here.records[x.key];
      if (hm) next.push.push({ key: x.key, kind: hm.kind, label: hm.label, detail: hm.detail, change: x.here });
    } else {
      const cm = cloud.records[x.key];
      if (cm) next.pull.push({ key: x.key, kind: cm.kind, label: cm.label, detail: cm.detail, change: x.cloud });
    }
  }
  sortItems(next.push);
  sortItems(next.pull);
  return next;
}

/**
 * Builds a minimal valid OvertCMS NDJSON archive containing ONLY the records named in `keys`,
 * plus the header, any referenced media records, and stripping `baseUrl` from `site` so neither
 * local nor Cloud overwrites the other's domain.
 *
 * Collections, components and redirects go without their ids: Core matches them by slug or path, and
 * ids are unique across all sites of a Core, so another site's would refuse the import.
 * `mediaUrls` (asset id here → its address there) moves the addresses Core's import leaves alone
 * (`<video poster>`, `<source src>`, links to a file) along with the images it does remap.
 * `target` is the site it goes to, as it is now: it keeps its own agent kill switch, which Core would
 * otherwise set from the record (and switch off without one), and its record that an entry was live
 * once (see `wasPublished`). A file it has under another id, next to a record of its own with the id
 * here, goes under that other id: Core refuses two records of one file. `media` adds media records by
 * id, and `missing` names those whose file does not come along.
 */
export function buildPortablePatch(source: ContentSnapshot, keys: readonly string[], opts: { mediaUrls?: Record<string, string>; target?: ContentSnapshot; media?: readonly string[]; missing?: ReadonlySet<string> } = {}): { ndjson: string; mediaNeeded: PortableMediaRecord[]; counts: { components: number; postTypes: number; entries: number; redirects: number; forms: number; site: boolean } } {
  const keySet = new Set(keys);
  const lines: string[] = [];
  const header = source.header ?? { type: "header", data: { format: "overtcms-portable", formatVersion: 1 } };
  lines.push(JSON.stringify(header));

  const mediaIds = new Set<string>(opts.media);
  const siteRec = keySet.has("site:settings") ? source.records["site:settings"] : undefined;
  const components: ContentRecordMeta[] = [];
  const postTypes: ContentRecordMeta[] = [];
  const entries: ContentRecordMeta[] = [];
  const redirects: ContentRecordMeta[] = [];
  const forms: ContentRecordMeta[] = [];

  for (const key of keySet) {
    const meta = source.records[key];
    if (!meta) continue;
    for (const mid of meta.mediaIds) mediaIds.add(mid);
    if (meta.kind === "component") components.push(meta);
    else if (meta.kind === "post_type") postTypes.push(meta);
    else if (meta.kind === "entry") entries.push(meta);
    else if (meta.kind === "redirect") redirects.push(meta);
    else if (meta.kind === "form") forms.push(meta);
  }

  if (siteRec) {
    const cleanData = { ...siteRec.raw.data };
    // Never overwrite target Core's production/local baseUrl.
    delete cleanData.baseUrl;
    cleanData.agentWritesPaused = opts.target?.records["site:settings"]?.raw.data.agentWritesPaused === true;
    lines.push(JSON.stringify({ type: "site", data: cleanData }));
  }
  const withoutId = (rec: PortableRecord) => {
    const data = { ...rec.data };
    delete data.id;
    return JSON.stringify({ ...rec, data });
  };
  for (const c of components) lines.push(withoutId(c.raw));
  for (const p of postTypes) lines.push(withoutId(p.raw));

  const mediaNeeded: PortableMediaRecord[] = [];
  const urls = { ...opts.mediaUrls };
  const sameFile: EntryIds = {};
  for (const mid of mediaIds) {
    const m = source.mediaById[mid];
    if (!m) continue;
    const twin = opts.target?.mediaById[mid] && !opts.missing?.has(mid) ? opts.target.mediaBySha256[m.sha256] : undefined;
    if (twin && !twin.missing && twin.id !== mid) {
      sameFile[mid] = twin.id;
      if (twin.url) urls[mid] = twin.url;
    }
    mediaNeeded.push(m);
    lines.push(JSON.stringify(opts.missing?.has(mid) ? markMissing(m.raw) : m.raw));
  }

  const mediaByUrl = new Map(Object.values(source.mediaById).filter((m) => m.url).map((m) => [m.url, m]));
  const moveUrls = (_key: string, v: unknown) => (typeof v === "string" ? replaceMediaUrls(v, source.mediaById, mediaByUrl, (m) => urls[m.id]) : v);
  for (const e of entries) {
    const there = opts.target?.records[e.key]?.raw.data;
    const rec = there && wasPublished(there) && !wasPublished(e.raw.data) ? { ...e.raw, data: { ...e.raw.data, publishedAt: there.publishedAt, lastPublishedSlug: there.lastPublishedSlug } } : e.raw;
    lines.push(JSON.stringify(rec, Object.keys(urls).length ? moveUrls : undefined));
  }
  for (const r of redirects) lines.push(withoutId(r.raw));
  for (const f of forms) lines.push(JSON.stringify(f.raw));

  return {
    ndjson: translateIds(`${lines.join("\n")}\n`, sameFile),
    mediaNeeded,
    counts: {
      site: Boolean(siteRec),
      components: components.length,
      postTypes: postTypes.length,
      entries: entries.length,
      redirects: redirects.length,
      forms: forms.length,
    },
  };
}

/**
 * The keys an import really took. A Core older than 0.4 skips form records with a warning; those
 * forms must stay "to move", or they would never reach that Core once it is updated.
 */
export function importedKeys(keys: readonly string[], forms: number | undefined): string[] {
  return forms ? [...keys] : keys.filter((k) => !k.startsWith("form:"));
}

export function nextContentBase(prev: ContentBase | null | undefined, here: ContentSnapshot, cloud: ContentSnapshot, pushedKeys: readonly string[], pulledKeys: readonly string[], deletedKeys: readonly string[] = []): ContentBase {
  const out: ContentBase = {};
  const pushed = new Set(pushedKeys);
  const pulled = new Set(pulledKeys);
  const all = new Set([...Object.keys(here.hashes), ...Object.keys(cloud.hashes), ...Object.keys(prev ?? {})]);
  for (const key of deletedKeys) all.delete(key);
  for (const key of all) {
    const h = here.hashes[key];
    const c = cloud.hashes[key];
    let agreed: string | undefined;
    if (pushed.has(key)) agreed = h;
    else if (pulled.has(key)) agreed = c;
    else if (h === c) agreed = h;
    else agreed = prev?.[key];
    if (agreed !== undefined) out[key] = agreed;
  }
  return out;
}

// Entry ids ------------------------------------------------------------------------------------------

/**
 * Entry ids are unique across every site of a Core, and a sync knows an entry by its id. So a site
 * next to others (a second Cloud site made from the same local site, a Cloud site imported beside the
 * one it was published from) has ids of its own: this maps an entry's id here to its id on Cloud.
 * Everything Studio compares is in Cloud's ids; what comes here is translated back.
 */
export type EntryIds = Record<string, string>;

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const isUuid = (id: string) => id.length === 36 && id.replace(UUID, "") === "";

/** The ids of an NDJSON export replaced, wherever they stand (an entry, a reference to it, a translation group). */
export function translateIds(ndjson: string, ids: EntryIds): string {
  return Object.keys(ids).length ? ndjson.replace(UUID, (id) => ids[id] ?? id) : ndjson;
}

export const invertIds = (ids: EntryIds): EntryIds => Object.fromEntries(Object.entries(ids).map(([a, b]) => [b, a]));

/** An id for the same entry in another site: always the same one, so a sync that broke off is taken up again. */
export function idForSite(id: string, site: string): string {
  const h = sha256Hex(`${site}\n${id}`);
  // Keeps the time and the last digits of a UUIDv7, so entries stay in order.
  return `${id.slice(0, 13)}-7${h.slice(0, 3)}-8${h.slice(3, 6)}-${h.slice(6, 14)}${id.slice(-4)}`.toLowerCase();
}

/** What an entry occupies in its site: one live entry per slug, or per singleton, and language. */
function entrySlot(rec: ContentRecordMeta, snap: ContentSnapshot): string | null {
  const d = rec.raw.data;
  if (rec.kind !== "entry" || d.status === "trashed") return null;
  const type = str(d.postTypeSlug);
  const locale = str(d.locale) || "en";
  if (str(snap.records[`post_type:${type}`]?.raw.data.kind) === "singleton") return `${type}\n${locale}`;
  return str(d.slug) ? `${type}\n${locale}\n${str(d.slug)}` : null;
}

/**
 * The plan without what would take a live page offline: one that is unpublished, scheduled, archived
 * or in Trash here. What takes such a page's address waits with it: Core refuses two entries at one.
 */
export function withoutTakedowns(plan: ContentSyncPlan, here: ContentSnapshot, cloud: ContentSnapshot): ContentSyncPlan {
  const isLive = (side: ContentSnapshot, key: string) => side.records[key]?.raw.data.status === "published";
  const held = new Set(plan.push.map((i) => i.key).filter((key) => isLive(cloud, key) && !isLive(here, key)));
  const taken = new Set([...held].flatMap((key) => entrySlot(cloud.records[key]!, cloud) ?? []));
  const waits = (key: string) => held.has(key) || taken.has((here.records[key] && entrySlot(here.records[key], here)) ?? "");
  return { ...plan, push: plan.push.filter((i) => !waits(i.key)) };
}

/**
 * The ids to compare with. `here` is this computer's export, already in Cloud's ids as far as `known`
 * goes. An entry that is only here takes the id of the one that is only on Cloud in the same place
 * (the same page made on both sides is one entry to choose a version of, not a slug clash). With
 * `own`, entries without a counterpart get ids of their own on the side they are new to.
 */
export function matchEntryIds(here: ContentSnapshot, cloud: ContentSnapshot, known: EntryIds, own?: { toCloud?: string; toHere?: string }): EntryIds {
  const ids: EntryIds = { ...known };
  const original = invertIds(known);
  const entries = (a: ContentSnapshot, b: ContentSnapshot) => Object.values(a.records).filter((r) => r.kind === "entry" && !b.records[r.key] && isUuid(str(r.raw.data.id)));
  const onlyCloud = entries(cloud, here);
  const bySlot = new Map<string, ContentRecordMeta>();
  for (const r of onlyCloud) {
    const slot = entrySlot(r, cloud);
    if (slot) bySlot.set(slot, r);
  }
  const paired = new Set<string>();
  for (const r of entries(here, cloud)) {
    const id = str(r.raw.data.id);
    const slot = entrySlot(r, here);
    const twin = slot ? bySlot.get(slot) : undefined;
    if (twin) {
      const [group, twinGroup] = [str(r.raw.data.translationGroupId), str(twin.raw.data.translationGroupId)];
      if (group !== id && group !== twinGroup && isUuid(group) && isUuid(twinGroup) && !ids[group]) ids[group] = twinGroup;
      ids[original[id] ?? id] = str(twin.raw.data.id);
      paired.add(twin.key);
    } else if (own?.toCloud && !original[id]) ids[id] = idForSite(id, own.toCloud);
  }
  if (own?.toHere) {
    for (const r of onlyCloud) {
      const id = str(r.raw.data.id);
      if (!paired.has(r.key) && !original[id]) ids[idForSite(id, own.toHere)] = id;
    }
  }
  return ids;
}

export interface DraftEntryInfo {
  key: string;
  id: string;
  postType: string;
  slug: string;
  locale: string;
  label: string;
  detail?: string;
  /**
   * Taken down: "offline" is unpublished here and still live, so publishing the site takes it offline;
   * "down" was live once and is no more, so publishing the site leaves it that way.
   */
  kind: "draft" | "changed" | "offline" | "down";
}

/** Core keeps on an entry when it was first published, also once it is a draft again. */
export const wasPublished = (entry: { publishedAt?: unknown; lastPublishedSlug?: unknown }) => Boolean(str(entry.publishedAt) || str(entry.lastPublishedSlug));

/** Only published again when the person asks for it. */
export const isTakenDown = (d: DraftEntryInfo) => d.kind === "offline" || d.kind === "down";

/**
 * Returns all entries with unpublished content: new drafts, published entries with modified draftData,
 * and those that were taken down, here or on the live site (`isTakenDown`).
 */
export function draftEntries(snap: ContentSnapshot, cloud: ContentSnapshot): DraftEntryInfo[] {
  const out: DraftEntryInfo[] = [];
  for (const rec of Object.values(snap.records)) {
    if (rec.kind !== "entry") continue;
    const d = rec.raw.data;
    const status = str(d.status) || "draft";
    if (status === "trashed" || status === "archived" || status === "scheduled") continue;
    let kind: DraftEntryInfo["kind"] | null = null;
    if (status === "draft") {
      const there = cloud.records[rec.key]?.raw.data ?? {};
      kind = str(there.status) === "published" ? "offline" : wasPublished(d) || wasPublished(there) ? "down" : "draft";
    } else if (status === "published") {
      const hasPublished = d.publishedData !== undefined && d.publishedData !== null;
      if (!hasPublished || stableStringify(d.draftData ?? {}) !== stableStringify(d.publishedData)) {
        kind = "changed";
      }
    }
    if (!kind) continue;
    const id = str(d.id);
    const postType = str(d.postTypeSlug);
    if (!id || !postType) continue;
    out.push({
      key: rec.key,
      id,
      postType,
      slug: str(d.slug),
      locale: str(d.locale) || "en",
      label: rec.label,
      detail: rec.detail,
      kind,
    });
  }
  return out.sort((a, b) => a.label.localeCompare(b.label) || a.key.localeCompare(b.key));
}

/** Count of entries currently published in a ContentSnapshot. */
export function publishedEntryCount(snap: ContentSnapshot): number {
  let n = 0;
  for (const rec of Object.values(snap.records)) {
    if (rec.kind !== "entry") continue;
    if (str(rec.raw.data.status) === "published") n++;
  }
  return n;
}

/** Marked records whose file has a record of its own by now: a repair (`mediaRepair.ts`) that broke off, or the file was uploaded again. */
export const replacedMedia = (snap: ContentSnapshot): PortableMediaRecord[] =>
  Object.values(snap.mediaById).filter((m) => m.missing && m.sha256 && !snap.mediaBySha256[m.sha256]?.missing);

/** Marked records that content uses, and whose file can be had: from `other`, or because it is there again already. */
export function repairableMedia(snap: ContentSnapshot, other: ContentSnapshot): PortableMediaRecord[] {
  const used = new Set(Object.values(snap.records).flatMap((r) => r.mediaIds));
  const has = (s: ContentSnapshot, sha256: string) => Boolean(s.mediaBySha256[sha256] && !s.mediaBySha256[sha256]!.missing);
  return Object.values(snap.mediaById).filter((m) => m.missing && m.sha256 && used.has(m.id) && (has(snap, m.sha256) || has(other, m.sha256)));
}

export function summarizeContent(plan: ContentSyncPlan): { toCloud: number; toHere: number; conflicts: number; state: "in-sync" | "ahead" | "behind" | "diverged" } {
  const toCloud = plan.push.length;
  const toHere = plan.pull.length;
  const conflicts = plan.conflicts.length;
  const state = conflicts || (toCloud && toHere) ? "diverged" : toCloud ? "ahead" : toHere ? "behind" : "in-sync";
  return { toCloud, toHere, conflicts, state };
}
