/**
 * User-defined build-time environment variables for the active site.
 *
 * - On Desktop (local Core): stored AES-256-GCM encrypted in Studio's local secrets store
 *   (`/desktop-api/v1/site-env`), injected into `astro dev` and `astro build`, and synced to
 *   Managed Cloud's encrypted store on publish.
 * - On OvertCMS Cloud: stored encrypted in Managed Cloud (`/v1/studio/projects/{id}/workspace/env`).
 * - Platform-owned variables (`OVERTCMS_*`, `SITE_URL`, `NODE_*`, etc.) are reserved and never
 *   shown here.
 */
import { call as desktopCall, isDesktop } from "../desktop/desktop";
import { activeCloudProject, cloudAccessToken, cloudState, isCloudMode, parseError } from "./cloud";
import { store } from "./store";

export interface SiteEnvSummary {
  key: string;
  isPublic: boolean;
  masked: string;
  updatedAt: string;
}

export interface SiteEnvPair {
  key: string;
  value: string;
}

/** A variable for a sync: `digest` stands for the value (keyed by the app, so it tells nothing about it). */
export interface SyncEnvVar extends SiteEnvPair {
  digest?: string;
}

export const ENV_KEY_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
export const MAX_ENV_VARS = 50;
export const MAX_ENV_VALUE_BYTES = 8 * 1024;

const RESERVED_KEYS = new Set([
  "SITE_URL",
  "NODE_ENV",
  "NODE_PATH",
  "NODE_OPTIONS",
  "HOME",
  "PATH",
  "PORT",
  "HOST",
  "ASTRO_TELEMETRY_DISABLED",
  "ASTRO_DISABLE_UPDATE_CHECK",
  "STUDIO_CACHE_DIR",
  "STUDIO_ORIGINS",
  "STUDIO_DEV_PORT",
  "NO_COLOR",
  "FORCE_COLOR",
  "BROWSER",
  "BASH_ENV",
  "ENV",
  "SHELLOPTS",
  "PS4",
  "PROMPT_COMMAND",
  "IFS",
  "CDPATH",
  "GLOBIGNORE",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
]);

export function isReservedEnvKey(raw: string): boolean {
  const key = raw.trim().toUpperCase();
  if (!key) return true;
  if (key.startsWith("OVERTCMS_") || key.startsWith("LD_") || key.startsWith("DYLD_")) return true;
  return RESERVED_KEYS.has(key);
}

export function validateEnvKey(raw: string): { ok: true; key: string } | { ok: false; error: string } {
  const key = raw.trim();
  if (!ENV_KEY_RE.test(key)) {
    return { ok: false, error: "Use uppercase letters, digits, and underscores (e.g. PUBLIC_POSTHOG_KEY)." };
  }
  if (isReservedEnvKey(key)) {
    return { ok: false, error: `${key} is managed automatically by OvertCMS and cannot be overridden.` };
  }
  return { ok: true, key };
}

/** Parses pasted `.env` lines (`KEY=value`, ignores comments/blanks, unquotes matching quotes). */
export function parseDotEnvText(raw: string): { pairs: SiteEnvPair[]; errors: string[] } {
  const pairs: SiteEnvPair[] = [];
  const errors: string[] = [];
  const seen = new Map<string, number>();
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("export ")) line = line.slice(7).trim();
    const eq = line.indexOf("=");
    if (eq <= 0) {
      errors.push(`Line ${i + 1}: expected KEY=VALUE.`);
      continue;
    }
    const rawKey = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"') && val.length >= 2) || (val.startsWith("'") && val.endsWith("'") && val.length >= 2)) {
      val = val.slice(1, -1);
    }
    const check = validateEnvKey(rawKey);
    if (!check.ok) {
      errors.push(`Line ${i + 1} (${rawKey}): ${check.error}`);
      continue;
    }
    if (new TextEncoder().encode(val).length > MAX_ENV_VALUE_BYTES) {
      errors.push(`Line ${i + 1} (${check.key}): value exceeds 8 KiB limit.`);
      continue;
    }
    const idx = seen.get(check.key);
    if (idx !== undefined) pairs[idx] = { key: check.key, value: val };
    else {
      seen.set(check.key, pairs.length);
      pairs.push({ key: check.key, value: val });
    }
  }
  return { pairs, errors };
}

export function siteEnvAvailable(): boolean {
  if (isDesktop()) return true;
  if (isCloudMode() && activeCloudProject()) return true;
  return false;
}

function siteSlugOf(explicit?: string): string {
  return (explicit ?? store.slug ?? "default").trim() || "default";
}

async function cloudFetch<T>(suffix: string, init: RequestInit = {}): Promise<T> {
  const proj = activeCloudProject();
  const base = cloudState().apiUrl.replace(/\/+$/, "");
  const tok = cloudAccessToken();
  if (!proj || !base || !tok) throw new Error("Not connected to OvertCMS Cloud.");
  const res = await fetch(`${base}/v1/studio/projects/${encodeURIComponent(proj.id)}/workspace${suffix}`, {
    credentials: "include",
    ...init,
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${tok}`,
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...init.headers,
    },
  });
  if (!res.ok) throw await parseError(res);
  return (await res.json()) as T;
}

export async function listSiteEnvVars(site?: string): Promise<SiteEnvSummary[]> {
  const slug = siteSlugOf(site);
  const q = `?site=${encodeURIComponent(slug)}`;
  if (isDesktop() && !isCloudMode()) {
    const res = await desktopCall<{ vars?: SiteEnvSummary[] }>(`/site-env${q}`);
    return res.vars ?? [];
  }
  const res = await cloudFetch<{ vars?: SiteEnvSummary[] }>(`/env${q}`);
  return res.vars ?? [];
}

export async function revealSiteEnvVar(key: string, site?: string): Promise<string> {
  const slug = siteSlugOf(site);
  const q = `?site=${encodeURIComponent(slug)}`;
  if (isDesktop() && !isCloudMode()) {
    const res = await desktopCall<{ value: string }>(`/site-env/${encodeURIComponent(key)}/reveal${q}`);
    return res.value ?? "";
  }
  const res = await cloudFetch<{ value: string }>(`/env/${encodeURIComponent(key)}/reveal${q}`);
  return res.value ?? "";
}

export async function setSiteEnvVars(vars: SiteEnvPair[], site?: string): Promise<SiteEnvSummary[]> {
  const slug = siteSlugOf(site);
  const q = `?site=${encodeURIComponent(slug)}`;
  if (isDesktop() && !isCloudMode()) {
    const res = await desktopCall<{ vars?: SiteEnvSummary[] }>(`/site-env${q}`, {
      method: "PUT",
      body: JSON.stringify({ site: slug, vars }),
    });
    return res.vars ?? [];
  }
  const res = await cloudFetch<{ vars?: SiteEnvSummary[] }>(`/env${q}`, {
    method: "PUT",
    body: JSON.stringify({ site: slug, vars }),
  });
  return res.vars ?? [];
}

export async function setSiteEnvVar(key: string, value: string, site?: string): Promise<SiteEnvSummary[]> {
  return setSiteEnvVars([{ key, value }], site);
}

export async function deleteSiteEnvVar(key: string, site?: string): Promise<void> {
  const slug = siteSlugOf(site);
  const q = `?site=${encodeURIComponent(slug)}`;
  if (isDesktop() && !isCloudMode()) {
    await desktopCall<{ ok: boolean }>(`/site-env/${encodeURIComponent(key)}${q}`, { method: "DELETE" });
    return;
  }
  await cloudFetch<{ ok: boolean }>(`/env/${encodeURIComponent(key)}${q}`, { method: "DELETE" });
}

/** Local desktop only: loads decrypted user env vars strictly for syncing to Cloud during Publish. */
export async function getLocalSyncEnvVars(site?: string): Promise<SyncEnvVar[]> {
  if (!isDesktop() || isCloudMode()) return [];
  const slug = siteSlugOf(site);
  const res = await desktopCall<{ vars?: SyncEnvVar[] }>(`/site-env/sync-payload?site=${encodeURIComponent(slug)}`);
  return res.vars ?? [];
}
